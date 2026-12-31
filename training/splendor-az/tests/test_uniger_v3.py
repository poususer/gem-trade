"""Comprehensive M0 verification suite for UniGER-Net v3-Extreme (Python + Rust C-ABI)."""

from __future__ import annotations

import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

ROOT_AZ = Path(__file__).resolve().parent.parent
PYTHON_DIR = ROOT_AZ / "python"
if str(PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(PYTHON_DIR))

from bridge import (  # noqa: E402
    NUM_PERMS,
    SplendorBridge,
    V3_ABI_VERSION,
    V3_ACTIONS,
    V3_D_DIM,
    V3_ENTITIES,
    V3_FNL_DIM,
    V3_R_ANCHORS,
    V3_R_DIM,
    V3_X_DIM,
)
from export_int8 import (  # noqa: E402
    _build_v3_golden_cases,
    export_checkpoint_v3_int8,
    pack_state_dict_v3_int8,
    unpack_state_dict_int8,
)
from puzzles_eval import (  # noqa: E402
    DEFAULT_HOLDOUT_PUZZLES_PATH,
    DEFAULT_PUZZLES_PATH,
    evaluate_puzzles_v3,
    load_puzzles,
    validate_puzzles_with_bridge,
)

HAS_TORCH = importlib.util.find_spec("torch") is not None


class UniGERV3M0Tests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.bridge = SplendorBridge()

    def test_01_v3_constants_and_puzzle_suites_90_card_conservation(self) -> None:
        consts = self.bridge.get_v3_constants()
        self.assertEqual(consts.v3_abi_version, V3_ABI_VERSION)
        self.assertEqual(consts.entities, V3_ENTITIES)
        self.assertEqual(consts.x_dim, V3_X_DIM)
        self.assertEqual(consts.r_anchors, V3_R_ANCHORS)
        self.assertEqual(consts.r_dim, V3_R_DIM)
        self.assertEqual(consts.actions, V3_ACTIONS)
        self.assertEqual(consts.d_dim, V3_D_DIM)
        self.assertEqual(consts.fnl_dim, V3_FNL_DIM)

        # Validate puzzles_v1 (40) through v3 FFI
        p1 = load_puzzles(DEFAULT_PUZZLES_PATH)
        self.assertEqual(len(p1), 40)
        enc1, err1 = validate_puzzles_with_bridge(self.bridge, p1, encoder_version=3)
        self.assertEqual(err1, [], f"puzzles_v1 v3 errors: {err1}")
        self.assertEqual(len(enc1), 40)

        # Validate puzzles_v2_holdout (30) through v3 FFI + zero duplicate markets!
        p2 = load_puzzles(DEFAULT_HOLDOUT_PUZZLES_PATH)
        self.assertEqual(len(p2), 30)
        enc2, err2 = validate_puzzles_with_bridge(self.bridge, p2, encoder_version=3)
        self.assertEqual(err2, [], f"puzzles_v2_holdout v3 errors: {err2}")
        self.assertEqual(len(enc2), 30)

        markets = {tuple(pz["state"]["market_ids"]) for pz in p2}
        self.assertEqual(len(markets), 30, "puzzles_v2_holdout must have 30 unique markets!")
        cats: dict[str, int] = {}
        for pz in p2:
            cats[pz["category"]] = cats.get(pz["category"], 0) + 1
        self.assertEqual(
            cats,
            {
                "goal_double_noble": 6,
                "wash_9_to_12": 6,
                "rivalry_4p": 6,
                "supply_lock": 6,
                "tier2_pivot": 6,
            },
        )

    @unittest.skipUnless(HAS_TORCH, "PyTorch not installed")
    def test_02_exact_params_and_fnl_rust_torch_parity(self) -> None:
        import torch
        from model_v3 import UniGERV3Config, UniGERNetV3

        model = UniGERNetV3(UniGERV3Config())
        self.assertEqual(model.count_parameters(deploy_only=True), 974_610)
        self.assertEqual(model.count_parameters(deploy_only=False), 977_092)
        self.assertEqual(len(model.int8_weight_names()), 36)

        cases = _build_v3_golden_cases()
        for cs in cases:
            x, r, d, m, l = self.bridge.encode_custom_state_v3(cs["state"])
            fnl_rust = self.bridge.compute_fnl_v3(x, r, m)
            with torch.no_grad():
                fnl_pt = model.compute_fnl(
                    torch.from_numpy(x).unsqueeze(0),
                    torch.from_numpy(r).unsqueeze(0),
                    torch.from_numpy(m).unsqueeze(0),
                )[0].numpy()
            max_diff = float(np.max(np.abs(fnl_rust - fnl_pt)))
            self.assertLess(max_diff, 1e-6, f"F_nl parity mismatch on {cs['name']}: {max_diff}")

    @unittest.skipUnless(HAS_TORCH, "PyTorch not installed")
    def test_03_120_s5_equivariance_under_1e5_zero_top1_flip(self) -> None:
        import torch
        from model_v3 import UniGERV3Config, UniGERNetV3

        torch.manual_seed(1234)
        model = UniGERNetV3(UniGERV3Config()).eval()

        # Build color permutation index table from Rust `action_perm` (infer 5-color perm per id)
        color_perms = np.zeros((NUM_PERMS, 5), dtype=np.int64)
        for p in range(NUM_PERMS):
            for c in range(5):
                # take1(c) = 30 + c -> mapped to 30 + perm[c]
                color_perms[p, c] = int(self.bridge.action_perm[p, 30 + c]) - 30

        # Use a non-symmetric 4p state with blind reserve & non-zero starting_seat
        cs = _build_v3_golden_cases()[4]["state"]
        x0, r0, d0, m0, l0 = self.bridge.encode_custom_state_v3(cs)

        with torch.no_grad():
            pol0, val0 = model(
                torch.from_numpy(x0).unsqueeze(0),
                torch.from_numpy(r0).unsqueeze(0),
                torch.from_numpy(d0).unsqueeze(0),
                torch.from_numpy(m0).unsqueeze(0),
                torch.from_numpy(l0.astype(np.float32)).unsqueeze(0),
            )
            pol0_np = pol0[0].numpy()
            val0_np = val0[0].numpy()
            top1_0 = int(np.argmax(pol0_np))

        max_pol_err = 0.0
        max_val_err = 0.0
        flips = 0
        for p in range(NUM_PERMS):
            cp = color_perms[p]
            ap = self.bridge.action_perm[p]
            inv_ap = self.bridge.inv_action_perm[p]

            xp = x0.copy()
            for old_c in range(5):
                xp[5 + cp[old_c]] = x0[5 + old_c]

            rp = np.zeros_like(r0)
            for e in range(V3_ENTITIES):
                ne = 5 + cp[e - 5] if 5 <= e < 10 else e
                for a in range(V3_R_ANCHORS):
                    na = 4 + cp[a - 4] if 4 <= a < 9 else a
                    rp[ne, na] = r0[e, a]

            dp = d0[inv_ap]
            lp = l0[inv_ap]

            with torch.no_grad():
                polp, valp = model(
                    torch.from_numpy(xp).unsqueeze(0),
                    torch.from_numpy(rp).unsqueeze(0),
                    torch.from_numpy(dp).unsqueeze(0),
                    torch.from_numpy(m0).unsqueeze(0),
                    torch.from_numpy(lp.astype(np.float32)).unsqueeze(0),
                )
                polp_un = polp[0].numpy()[ap]
                valp_np = valp[0].numpy()

            legal_pos = l0 > 0
            p_err = float(np.max(np.abs(polp_un[legal_pos] - pol0_np[legal_pos])))
            v_err = float(np.max(np.abs(valp_np - val0_np)))
            max_pol_err = max(max_pol_err, p_err)
            max_val_err = max(max_val_err, v_err)
            if int(np.argmax(polp_un)) != top1_0:
                flips += 1

        self.assertLess(max_pol_err, 1e-5, f"max S_5 policy err={max_pol_err:.3e}")
        self.assertLess(max_val_err, 1e-5, f"max S_5 value err={max_val_err:.3e}")
        self.assertEqual(flips, 0, f"S_5 top-1 flips={flips}/120")

    @unittest.skipUnless(HAS_TORCH, "PyTorch not installed")
    def test_04_restart_batch_zeroes_value_head_gradients_exactly(self) -> None:
        import torch
        from model_v3 import UniGERV3Config, UniGERNetV3, compute_uniger_v3_losses

        torch.manual_seed(99)
        model = UniGERNetV3(UniGERV3Config()).train()
        bsz = 4
        x = torch.rand(bsz, V3_ENTITIES, V3_X_DIM)
        r = torch.rand(bsz, V3_ENTITIES, V3_R_ANCHORS, V3_R_DIM)
        d = torch.rand(bsz, V3_ACTIONS, V3_D_DIM)
        mask = torch.ones(bsz, V3_ENTITIES)
        legal = torch.ones(bsz, V3_ACTIONS)
        act = torch.zeros(bsz, dtype=torch.long)

        out = model.forward_train(x, r, d, mask, legal, action_taken=act)
        losses = compute_uniger_v3_losses(
            out=out,
            mask=mask,
            legal=legal,
            target_pol=torch.full((bsz, V3_ACTIONS), 1.0 / V3_ACTIONS),
            is_full=torch.ones(bsz),
            is_learner=torch.ones(bsz),
            is_restart=torch.ones(bsz),  # ALL RESTART!
            target_wd=torch.full((bsz, 4), 0.25),
            target_mcts_wd=torch.full((bsz, 4), 0.25),
            target_sd=torch.full((bsz, 4), -5.0),
            target_bd=torch.full((bsz, 4), 3.0),
            target_owner=torch.zeros(bsz, 17, dtype=torch.long),
            target_next_opp=torch.zeros(bsz, dtype=torch.long),
            target_future4=torch.zeros(bsz, 2),
        )
        self.assertEqual(float(losses["val"].item()), 0.0)
        self.assertEqual(float(losses["sd"].item()), 0.0)
        self.assertEqual(float(losses["bd"].item()), 0.0)

        model.zero_grad(set_to_none=True)
        losses["loss"].backward()

        for name, param in model.named_parameters():
            if name.startswith("val_fc1.") or name.startswith("val_fc2.") or name.startswith("aux_margin."):
                grad_norm = 0.0 if param.grad is None else float(param.grad.abs().max().item())
                self.assertEqual(grad_norm, 0.0, f"Value/Margin param {name} leaked gradient {grad_norm} on restart batch!")

    @unittest.skipUnless(HAS_TORCH, "PyTorch not installed")
    def test_05_smoke_train_export_golden_and_puzzles_eval(self) -> None:
        import torch
        from model_v3 import UniGERV3Config, UniGERNetV3
        from train import build_arg_parser, run_training

        with tempfile.TemporaryDirectory() as td:
            args = build_arg_parser().parse_args(
                ["--arch", "v3", "--smoke-test", "--save-dir", td, "--profile", "cpu", "--seed", "42"]
            )
            run_training(args)

            bin_p = Path(td) / "exports" / "splendor_az_v3.bin"
            json_p = Path(td) / "exports" / "splendor_az_v3.json"
            gold_p = Path(td) / "exports" / "splendor_az_v3_golden.json"
            tp_p = Path(td) / "throughput_report.json"
            self.assertTrue(bin_p.is_file())
            self.assertTrue(json_p.is_file())
            self.assertTrue(gold_p.is_file())
            self.assertTrue(tp_p.is_file())
            self.assertTrue((Path(td) / "checkpoints" / "latest.pt").is_file())
            self.assertTrue((Path(td) / "checkpoints" / "best.pt").is_file())
            from train_v3 import atomic_torch_save_dual_gen
            atomic_torch_save_dual_gen(
                {"generation": 2},
                Path(td) / "checkpoints" / "latest.pt",
                Path(td) / "checkpoints" / "latest_prev.pt",
            )
            self.assertTrue((Path(td) / "checkpoints" / "latest_prev.pt").is_file())

            payload = bin_p.read_bytes()
            meta = json.loads(json_p.read_text(encoding="utf-8"))
            self.assertEqual(meta["format"], "splendor-hybrid-int8-v3")
            self.assertEqual(meta["archVersion"], "v3")
            self.assertEqual(meta["encoderVersion"], "3")
            self.assertEqual(meta["quantized_int8_count"], 36)
            self.assertLessEqual(len(payload), int(1.05 * 1024 * 1024))
            self.assertIn("perPcTemperature", meta)
            self.assertFalse(any(t["name"].startswith("aux_") for t in meta["tensors"]))

            # SHA-256 & round-trip unpack verification
            unpacked = unpack_state_dict_int8(payload, meta)
            self.assertFalse(any(k.startswith("aux_") for k in unpacked))

            gold = json.loads(gold_p.read_text(encoding="utf-8"))
            self.assertEqual(len(gold["samples"]), 6)

            # Verify puzzles_eval v3 pure forward & MCTS-64 interface
            cfg = UniGERV3Config.from_dict(meta["modelConfig"])
            net = UniGERNetV3(cfg)
            sd = net.state_dict()
            for k, v in unpacked.items():
                sd[k] = torch.from_numpy(v)
            net.load_state_dict(sd, strict=True)
            net.eval()

            def _eval_v3(xb, rb, db, mb, lb):
                with torch.no_grad():
                    p, v = net(
                        torch.from_numpy(xb),
                        torch.from_numpy(rb),
                        torch.from_numpy(db),
                        torch.from_numpy(mb),
                        torch.from_numpy(lb),
                    )
                return p.numpy(), torch.softmax(v, dim=-1).numpy()

            res_fw = evaluate_puzzles_v3(self.bridge, _eval_v3, DEFAULT_HOLDOUT_PUZZLES_PATH, mcts_sims=0)
            res_m64 = evaluate_puzzles_v3(self.bridge, _eval_v3, DEFAULT_HOLDOUT_PUZZLES_PATH, mcts_sims=64)
            self.assertEqual(res_fw["valid"], 30)
            self.assertEqual(res_fw["mode"], "prior")
            self.assertEqual(res_fw["total_visits"], 0)
            self.assertEqual(res_m64["valid"], 30)
            self.assertEqual(res_m64["mode"], "mcts")
            self.assertEqual(res_m64["mcts_sims"], 64)
            self.assertGreater(res_m64["total_visits"], 30 * 10, "MCTS-64 must perform real visits!")
            self.assertGreater(res_m64["min_visits"], 0, "Every puzzle must receive real MCTS visits!")

    @unittest.skipUnless(HAS_TORCH, "PyTorch not installed")
    def test_06_aux_decay_clamp_and_cli_rejection(self) -> None:
        import torch
        from model_v3 import UniGERV3Config, UniGERNetV3, compute_uniger_v3_losses
        from train import build_arg_parser, run_training
        from train_v3 import compute_aux_decay

        # 1. aux_decay: keep 1.0 for first 80%, linearly decay to 0.5 over final 20%, strictly clamped >= 0.5
        self.assertAlmostEqual(compute_aux_decay(0, 12_000_000), 1.0, places=7)
        self.assertAlmostEqual(compute_aux_decay(6_000_000, 12_000_000), 1.0, places=7)
        self.assertAlmostEqual(compute_aux_decay(9_600_000, 12_000_000), 1.0, places=7)
        self.assertAlmostEqual(compute_aux_decay(10_800_000, 12_000_000), 0.75, places=7)
        self.assertAlmostEqual(compute_aux_decay(12_000_000, 12_000_000), 0.5, places=7)
        self.assertAlmostEqual(compute_aux_decay(20_000_000, 12_000_000), 0.5, places=7)

        # Verify loss stays strictly positive with aux contribution at 20M decisions
        model = UniGERNetV3(UniGERV3Config()).eval()
        bsz = 2
        x = torch.rand(bsz, V3_ENTITIES, V3_X_DIM)
        r = torch.rand(bsz, V3_ENTITIES, V3_R_ANCHORS, V3_R_DIM)
        d = torch.rand(bsz, V3_ACTIONS, V3_D_DIM)
        m = torch.ones(bsz, V3_ENTITIES)
        l = torch.ones(bsz, V3_ACTIONS)
        out = model.forward_train(x, r, d, m, l, action_taken=torch.zeros(bsz, dtype=torch.long))
        decay = compute_aux_decay(20_000_000, 12_000_000)
        self.assertEqual(decay, 0.5)
        losses = compute_uniger_v3_losses(
            out=out, mask=m, legal=l,
            target_pol=torch.full((bsz, V3_ACTIONS), 1.0 / V3_ACTIONS),
            is_full=torch.ones(bsz), is_learner=torch.ones(bsz), is_restart=torch.zeros(bsz),
            target_wd=torch.full((bsz, 4), 0.25), target_mcts_wd=torch.full((bsz, 4), 0.25),
            target_sd=torch.zeros(bsz, 4), target_bd=torch.zeros(bsz, 4),
            target_owner=torch.zeros(bsz, 17, dtype=torch.long),
            target_next_opp=torch.zeros(bsz, dtype=torch.long),
            target_future4=torch.zeros(bsz, 2),
            alpha_aux=1.0, aux_decay=decay,
        )
        self.assertGreater(float(losses["loss_aux"].item()), 0.0)
        self.assertGreater(float((losses["loss"] - losses["loss_main"]).item()), 0.0)

        # 2. Incompatible --encoder-version 1.5 with --arch v3 must raise ValueError
        with tempfile.TemporaryDirectory() as td:
            args_bad_enc = build_arg_parser().parse_args(
                ["--arch", "v3", "--encoder-version", "1.5", "--smoke-test", "--save-dir", td, "--profile", "cpu"]
            )
            with self.assertRaises(ValueError):
                run_training(args_bad_enc)

            # 3. Cross-arch --init-from (v1 -> v3) must raise ValueError loudly
            fake_v1 = Path(td) / "v1_ckpt.pt"
            torch.save({"arch_version": "v1", "model_state_dict": {}}, fake_v1)
            args_bad_init = build_arg_parser().parse_args(
                ["--arch", "v3", "--init-from", str(fake_v1), "--save-dir", td, "--profile", "cpu"]
            )
            with self.assertRaises(ValueError):
                run_training(args_bad_init)

            # 4. Early stop strictly respects --target-decisions even when --total-games is huge
            dec_dir = Path(td) / "dec_stop"
            args_dec = build_arg_parser().parse_args([
                "--arch", "v3", "--profile", "cpu", "--save-dir", str(dec_dir),
                "--num-envs", "4", "--batch-size", "8", "--games-per-iter", "2",
                "--steps-per-iter", "1", "--full-sims", "4", "--fast-sims", "2",
                "--eval-every", "10", "--eval-games", "2", "--total-games", "100", "--target-decisions", "100",
                "--buffer-capacity", "512", "--replay-save-every", "1",
                "--no-eval-puzzles", "--no-auto-export", "--seed", "11",
            ])
            run_training(args_dec)
            c_dec = torch.load(dec_dir / "checkpoints" / "latest.pt", map_location="cpu", weights_only=False)
            self.assertGreaterEqual(c_dec["total_decisions"], 100)
            self.assertLess(c_dec["total_games"], 100)

    @unittest.skipUnless(HAS_TORCH, "PyTorch not installed")
    def test_07_real_resume_monotone_and_corrupt_latest_fallback(self) -> None:
        import torch
        from train import build_arg_parser, run_training

        with tempfile.TemporaryDirectory() as td:
            td_p = Path(td)
            base_args = [
                "--arch", "v3", "--profile", "cpu", "--save-dir", td,
                "--num-envs", "4", "--batch-size", "8", "--games-per-iter", "2",
                "--steps-per-iter", "2", "--full-sims", "6", "--fast-sims", "4",
                "--eval-every", "1", "--eval-games", "2", "--eval-parallel", "2",
                "--buffer-capacity", "2048", "--replay-save-every", "1",
                "--no-eval-puzzles", "--no-auto-export", "--seed", "7",
            ]
            # Phase 1: run 2 iterations (4 games)
            run_training(build_arg_parser().parse_args(base_args + ["--total-games", "4"]))
            ckpt_dir = td_p / "checkpoints"
            latest_p = ckpt_dir / "latest.pt"
            prev_p = ckpt_dir / "latest_prev.pt"
            best_p = ckpt_dir / "best.pt"
            self.assertTrue(latest_p.is_file())
            self.assertTrue(prev_p.is_file())
            self.assertTrue(best_p.is_file())
            self.assertNotEqual(best_p.resolve(), prev_p.resolve())
            self.assertTrue((td_p / "eval_report_latest.json").is_file())

            c1 = torch.load(latest_p, map_location="cpu", weights_only=False)
            self.assertEqual(c1["iteration"], 2)
            self.assertGreaterEqual(c1["total_games"], 4)
            self.assertGreater(c1["total_decisions"], 0)
            self.assertGreaterEqual(c1["best_score"], 0.0)

            # Phase 2: resume for 2 more iterations (8 games total)
            run_training(build_arg_parser().parse_args(base_args + ["--total-games", "8"]))
            c2 = torch.load(latest_p, map_location="cpu", weights_only=False)
            self.assertEqual(c2["iteration"], 4)
            self.assertGreater(c2["total_games"], c1["total_games"])
            self.assertGreater(c2["total_decisions"], c1["total_decisions"])
            self.assertGreater(c2["total_steps"], c1["total_steps"])

            # Verify metrics.jsonl recorded all 4 iterations with real eval objects
            rows = [json.loads(ln) for ln in (td_p / "metrics.jsonl").read_text(encoding="utf-8").splitlines() if ln.strip()]
            self.assertEqual(len(rows), 4)
            self.assertEqual([r["iteration"] for r in rows], [1, 2, 3, 4])
            self.assertTrue(all(r["eval"] is not None for r in rows))

            # Phase 3: corrupt latest.pt -> automatic fallback to latest_prev.pt (iter=3 -> iter=5)
            prev_iter = torch.load(prev_p, map_location="cpu", weights_only=False)["iteration"]
            latest_p.write_bytes(b"CORRUPTED_CHECKPOINT_BYTES")
            run_training(build_arg_parser().parse_args(base_args + ["--total-games", "10"]))
            c3 = torch.load(latest_p, map_location="cpu", weights_only=False)
            self.assertGreater(c3["iteration"], prev_iter)
            self.assertGreaterEqual(c3["total_games"], 10)

    @unittest.skipUnless(HAS_TORCH, "PyTorch not installed")
    def test_08_best_update_strict_and_bank_ab_overlap(self) -> None:
        import time
        import torch
        from bridge import SelfPlayV3Config
        from train_v3 import (
            ReplayBufferV3,
            _collect_bank_double_buffered,
            _update_best_if_better,
        )

        with tempfile.TemporaryDirectory() as td:
            best_p = Path(td) / "best.pt"
            updated1, score1 = _update_best_if_better(best_p, {"tag": "first"}, 0.40, -1.0, False)
            self.assertTrue(updated1)
            self.assertAlmostEqual(score1, 0.40)
            # Worse score must NOT overwrite best.pt
            updated2, score2 = _update_best_if_better(best_p, {"tag": "worse"}, 0.25, score1, True)
            self.assertFalse(updated2)
            self.assertAlmostEqual(score2, 0.40)
            self.assertEqual(torch.load(best_p, weights_only=False)["tag"], "first")
            # Strictly better score MUST overwrite best.pt
            updated3, score3 = _update_best_if_better(best_p, {"tag": "better"}, 0.55, score2, True)
            self.assertTrue(updated3)
            self.assertAlmostEqual(score3, 0.55)
            self.assertEqual(torch.load(best_p, weights_only=False)["tag"], "better")

        # True Bank A/B overlap telemetry check (no data race across multiple iterations)
        buf = ReplayBufferV3(capacity=1024)
        cfg = SelfPlayV3Config(num_envs=8, full_sims=6, fast_sims=4, num_threads=2, seed=99)

        def _slow_uniform_eval(x, r, d, m, l):
            time.sleep(0.002)
            n = x.shape[0]
            logits = np.where(l > 0, 0.0, -1e9).astype(np.float32)
            vals = np.full((n, 4), 0.25, dtype=np.float32)
            return logits, vals

        with self.bridge.create_selfplay_v3(cfg) as sp:
            res = _collect_bank_double_buffered(sp, _slow_uniform_eval, buf, target_games=4, max_bank_batch=4)
        self.assertGreaterEqual(res["games"], 4)
        self.assertGreater(res["overlap_submitted"], 10)
        self.assertGreater(res["gpu_fg_sec"], 0.0)
        self.assertGreater(res["rust_bg_sec"], 0.0)
        self.assertGreater(buf.size, 20)

    @unittest.skipUnless(HAS_TORCH, "PyTorch not installed")
    def test_09_fresh_cleanup_and_replay_generation_guard(self) -> None:
        import torch
        from bridge import SAMPLE_V3_META_DTYPE
        from train import build_arg_parser, run_training
        from train_v3 import ReplayBufferV3, load_replay_matching_generation

        with tempfile.TemporaryDirectory() as td:
            td_p = Path(td)
            ckpt_dir = td_p / "checkpoints"
            ckpt_dir.mkdir(parents=True, exist_ok=True)
            buf_p = ckpt_dir / "replay_buffer_v3.npz"
            buf_prev_p = ckpt_dir / "replay_buffer_v3_prev.npz"

            # --- Part A: strict replay generation guard & replay_prev fallback ---
            def _fill_buf(gen: int, marker: float) -> ReplayBufferV3:
                b = ReplayBufferV3(capacity=64)
                n = 8
                x = np.full((n, V3_ENTITIES, V3_X_DIM), marker, dtype=np.float32)
                r = np.zeros((n, V3_ENTITIES, V3_R_ANCHORS, V3_R_DIM), dtype=np.float32)
                d = np.zeros((n, V3_ACTIONS, V3_D_DIM), dtype=np.float32)
                m = np.ones((n, V3_ENTITIES), dtype=np.float32)
                l = np.ones((n, V3_ACTIONS), dtype=np.uint8)
                pol = np.full((n, V3_ACTIONS), 1.0 / V3_ACTIONS, dtype=np.float32)
                meta = np.zeros((n,), dtype=SAMPLE_V3_META_DTYPE)
                meta["player_count"] = 4
                meta["winners_dist"] = 0.25
                b.add_batch(x, r, d, m, l, pol, meta)
                b.generation = gen
                return b

            # Create gen=2 in prev and gen=5 in primary
            _fill_buf(2, 0.25).save_atomic(buf_prev_p, generation=2)
            _fill_buf(5, 0.75).save_atomic(buf_p, generation=5)

            rb = ReplayBufferV3(capacity=64)
            st1, _ = load_replay_matching_generation(rb, buf_p, buf_prev_p, expected_gen=5)
            self.assertEqual(st1, "matched")
            self.assertEqual(rb.generation, 5)
            self.assertEqual(rb.size, 8)

            st2, _ = load_replay_matching_generation(rb, buf_p, buf_prev_p, expected_gen=2)
            self.assertEqual(st2, "matched_prev")
            self.assertEqual(rb.generation, 2)
            self.assertEqual(rb.size, 8)

            # Unmatched expected_gen=3 MUST clear buffer to prevent cross-generation contamination
            st3, _ = load_replay_matching_generation(rb, buf_p, buf_prev_p, expected_gen=3)
            self.assertEqual(st3, "reset_mismatch")
            self.assertEqual(rb.size, 0)
            self.assertEqual(rb.generation, 0)

            # --- Part B: --fresh deletes stale latest/prev/best/replay/.tmp before running ---
            torch.save({"arch_version": "v3", "iteration": 99, "model_state_dict": {}, "total_games": 999, "total_steps": 999}, ckpt_dir / "latest.pt")
            torch.save({"arch_version": "v3", "iteration": 98, "model_state_dict": {}, "total_games": 990, "total_steps": 990}, ckpt_dir / "latest_prev.pt")
            torch.save({"arch_version": "v3", "iteration": 97, "model_state_dict": {}, "total_games": 980, "total_steps": 980}, ckpt_dir / "best.pt")
            (ckpt_dir / "latest.pt.tmp.12345").write_bytes(b"stale")
            (ckpt_dir / "replay_buffer_v3.npz.tmp.12345").write_bytes(b"stale")

            args_fresh = build_arg_parser().parse_args([
                "--arch", "v3", "--fresh", "--profile", "cpu", "--save-dir", td,
                "--num-envs", "4", "--batch-size", "8", "--games-per-iter", "2",
                "--steps-per-iter", "1", "--full-sims", "4", "--fast-sims", "2",
                "--eval-every", "10", "--eval-games", "2", "--total-games", "2", "--target-decisions", "100000",
                "--buffer-capacity", "512", "--replay-save-every", "1",
                "--no-eval-puzzles", "--no-auto-export", "--seed", "19",
            ])
            run_training(args_fresh)

            c_fresh = torch.load(ckpt_dir / "latest.pt", map_location="cpu", weights_only=False)
            self.assertEqual(c_fresh["iteration"], 1)
            self.assertLess(c_fresh["total_games"], 10)
            self.assertFalse((ckpt_dir / "latest_prev.pt").exists(), "old latest.pt must NOT rotate into latest_prev.pt on --fresh")
            self.assertFalse((ckpt_dir / "replay_buffer_v3_prev.npz").exists(), "old replay_buffer_v3_prev.npz must be cleaned on --fresh")
            self.assertFalse(list(ckpt_dir.glob("*.tmp*")), "stale .tmp residue must be cleaned on --fresh")
            rb_check = ReplayBufferV3(capacity=512)
            ok_fresh, _ = rb_check.load_if_exists(buf_p)
            self.assertTrue(ok_fresh)
            self.assertEqual(rb_check.generation, 1)

    @unittest.skipUnless(HAS_TORCH, "PyTorch not installed")
    def test_10_multi_iter_bank_ab_never_freezes_both_banks_active(self) -> None:
        """Regression for the 2-iter Bank A/B livelock: 5 consecutive iters on ONE session must never freeze."""
        from bridge import SelfPlayV3Config
        from train import build_arg_parser, run_training
        from train_v3 import ReplayBufferV3, _collect_bank_double_buffered

        buf = ReplayBufferV3(capacity=4096)
        cfg = SelfPlayV3Config(num_envs=8, full_sims=4, fast_sims=2, num_threads=2, seed=123)
        batch_sizes: list[int] = []

        def _counting_eval(x, r, d, m, l):
            n = int(x.shape[0])
            batch_sizes.append(n)
            logits = np.where(l > 0, 0.0, -1e9).astype(np.float32)
            vals = np.full((n, 4), 0.25, dtype=np.float32)
            return logits, vals

        with self.bridge.create_selfplay_v3(cfg) as sp:
            for it in range(1, 6):
                before = len(batch_sizes)
                res = _collect_bank_double_buffered(sp, _counting_eval, buf, target_games=4, max_bank_batch=4)
                iter_sizes = batch_sizes[before:]
                self.assertGreaterEqual(res["games"], 4, f"iter {it} did not finish target games")
                self.assertGreater(res["leaves"], 0, f"iter {it} produced 0 leaves")
                self.assertTrue(
                    all(s == 4 for s in iter_sizes),
                    f"iter {it} had partial/frozen bank batch sizes: {set(iter_sizes)}",
                )

        # Also verify 4 consecutive iterations inside a SINGLE run_training process (previously hung at iter 3!)
        with tempfile.TemporaryDirectory() as td:
            td_p = Path(td)
            args = build_arg_parser().parse_args([
                "--arch", "v3", "--profile", "cpu", "--save-dir", td,
                "--num-envs", "4", "--batch-size", "8", "--games-per-iter", "2",
                "--steps-per-iter", "1", "--full-sims", "2", "--fast-sims", "2",
                "--eval-every", "10", "--eval-games", "2", "--total-games", "8",
                "--buffer-capacity", "1024", "--replay-save-every", "2",
                "--no-eval-puzzles", "--no-auto-export", "--seed", "77",
            ])
            run_training(args)
            rows = [
                json.loads(ln)
                for ln in (td_p / "metrics.jsonl").read_text(encoding="utf-8").splitlines()
                if ln.strip()
            ]
            self.assertEqual([r["iteration"] for r in rows], [1, 2, 3, 4])
            self.assertTrue(all(r["selfplay"]["leaves"] > 0 for r in rows))


if __name__ == "__main__":
    unittest.main()

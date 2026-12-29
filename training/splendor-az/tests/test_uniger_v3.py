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
            self.assertEqual(res_m64["valid"], 30)
            self.assertEqual(res_m64["mcts_sims"], 64)


if __name__ == "__main__":
    unittest.main()

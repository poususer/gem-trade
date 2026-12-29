"""End-to-end local verification suite for Splendor AlphaZero Python + Rust C-ABI."""

from __future__ import annotations

import ast
import ctypes
import importlib.util
import json
import pickle
import py_compile
import re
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
    ABI_VERSION,
    ACTION_SIZE,
    ArenaConfig,
    BotKind,
    CALIB_SAMPLE_DTYPE,
    CalibSample,
    NUM_PERMS,
    OBS_DIM,
    OBS_TOKENS,
    SAMPLE_META_DTYPE,
    SampleMeta,
    SelfPlayConfig,
    SplendorBridge,
)
from eval_calibrator import (  # noqa: E402
    compute_ece,
    fit_temperature_from_calib_samples,
    fit_temperature_from_logits_np,
    format_examiner_report,
    run_examiner_suite,
)
from export_int8 import (  # noqa: E402
    pack_state_dict_int8,
    quantize_per_channel_int8,
    unpack_state_dict_int8,
)
from train import (  # noqa: E402
    ReplayBuffer,
    compute_az_losses,
    load_scaler_state_safely,
    reconcile_buffer_generation,
    save_checkpoint_pair,
)

HAS_TORCH = importlib.util.find_spec("torch") is not None


def _dummy_eval_fn(obs: np.ndarray, tm: np.ndarray, lm: np.ndarray):
    n = obs.shape[0]
    logits = np.where(lm > 0, 0.0, -1e9).astype(np.float32)
    pcs = 2 + np.argmax(obs[:, 0, 9:12], axis=1)
    vals = np.zeros((n, 4), dtype=np.float32)
    for i, pc in enumerate(pcs):
        vals[i, :pc] = 1.0 / float(pc)
    return logits, vals


class SplendorPipelineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.bridge = SplendorBridge()

    def test_01_bridge_constants_and_structs(self) -> None:
        self.assertEqual(self.bridge.constants.abi_version, ABI_VERSION)
        self.assertEqual(self.bridge.constants.obs_tokens, OBS_TOKENS)
        self.assertEqual(self.bridge.constants.obs_dim, OBS_DIM)
        self.assertEqual(self.bridge.constants.action_size, ACTION_SIZE)
        self.assertEqual(self.bridge.constants.num_perms, NUM_PERMS)
        self.assertEqual(ctypes.sizeof(SampleMeta), SAMPLE_META_DTYPE.itemsize)
        self.assertEqual(ctypes.sizeof(CalibSample), CALIB_SAMPLE_DTYPE.itemsize)
        np.testing.assert_array_equal(self.bridge.action_perm[0], np.arange(ACTION_SIZE, dtype=np.uint8))

        bench = self.bridge.bench_bots(
            player_count=4,
            seat_kinds=(
                BotKind.BIG_CARD_RUSH,
                BotKind.HATE_DRAFT,
                BotKind.STRONG_RULE,
                BotKind.STRONG_RULE,
            ),
            num_games=16,
            seed=777,
            rotate_seats=True,
        )
        self.assertEqual(bench["games_completed"], 16)
        self.assertGreater(bench["avg_rounds"], 10.0)

    def test_02_selfplay_loop_and_120x_symmetry(self) -> None:
        cfg = SelfPlayConfig(
            num_envs=8,
            full_sims=12,
            fast_sims=4,
            full_prob=0.5,
            max_considered=8,
            prob_2p=0.2,
            prob_3p=0.2,
            prob_4p=0.6,
            seed=1234,
        )
        popped_batches = []
        with self.bridge.create_selfplay(cfg) as sp:
            iters = 0
            while sp.stats().games_finished < 10 and iters < 5000:
                obs, tm, lm, env_ids, root_seats = sp.collect_leaves_ex(8)
                if obs.shape[0] == 0:
                    continue
                self.assertTrue(np.all(env_ids < 8))
                self.assertTrue(np.all(root_seats < 4))
                logits, vals = _dummy_eval_fn(obs, tm, lm)
                sp.apply_evals(logits, vals)
                if sp.pending_samples() >= 64:
                    popped_batches.append(sp.pop_samples(128))
                iters += 1
            while sp.pending_samples() > 0:
                popped_batches.append(sp.pop_samples(256))
            st = sp.stats()
            self.assertGreaterEqual(st.games_finished, 10)

        self.assertTrue(len(popped_batches) > 0)
        s_obs, s_tm, s_lm, s_pol, s_meta = popped_batches[0]
        self.assertEqual(s_obs.shape[1:], (OBS_TOKENS, OBS_DIM))
        self.assertEqual(s_pol.shape[1:], (ACTION_SIZE,))
        np.testing.assert_allclose(s_pol.sum(axis=1), 1.0, atol=1e-4)
        np.testing.assert_allclose(s_meta["winners_dist"].sum(axis=1), 1.0, atol=1e-4)
        self.assertTrue(np.all(s_meta["turns_left"] >= 0.0))
        self.assertTrue(np.all(s_meta["score_diff"] <= 1e-6))

        # Verify 120x permutation symmetry round-trip & illegal-action zeroing
        # Build inverse perm_id map in S_5 using action_perm
        inv_perm_id = np.zeros((NUM_PERMS,), dtype=np.uint8)
        for p in range(NUM_PERMS):
            inv_row = self.bridge.inv_action_perm[p]
            matches = np.all(self.bridge.action_perm == inv_row[None, :], axis=1)
            inv_perm_id[p] = int(np.argmax(matches))

        n = min(s_obs.shape[0], 32)
        pids = np.arange(n, dtype=np.uint8) % NUM_PERMS
        p_obs, p_lm, p_pol = self.bridge.permute_batch(s_obs[:n], s_lm[:n], s_pol[:n], pids)
        np.testing.assert_allclose(p_pol.sum(axis=1), 1.0, atol=1e-5)
        self.assertTrue(np.all(p_pol[p_lm == 0] == 0.0))

        # Applying inverse permutation must recover original tensors exactly
        inv_pids = inv_perm_id[pids]
        r_obs, r_lm, r_pol = self.bridge.permute_batch(p_obs, p_lm, p_pol, inv_pids)
        np.testing.assert_allclose(r_obs, s_obs[:n], atol=1e-6)
        np.testing.assert_array_equal(r_lm, s_lm[:n])
        np.testing.assert_allclose(r_pol, s_pol[:n], atol=1e-6)

    def test_03_examiner_arena_suite_and_report(self) -> None:
        eval_out = run_examiner_suite(
            bridge=self.bridge,
            candidate_eval_fn=_dummy_eval_fn,
            best_eval_fn=_dummy_eval_fn,
            include_2p=True,
            num_games=8,
            max_parallel=4,
            model_sims=4,
            seed=999,
            current_temperature=1.0,
        )
        # 4p: 6 regular + 1 stress = 7; 2p: 5 + 1 stress = 6; 3p: 5 + 1 stress = 6; best_4p: 1 -> 20 total
        self.assertEqual(len(eval_out["results"]), 20)
        by_name = {r["name"]: r for r in eval_out["results"]}
        for ff_name in ("focus_fire_4p", "focus_fire_3p", "focus_fire_2p"):
            self.assertIn(ff_name, by_name)
            self.assertTrue(by_name[ff_name]["is_stress_test"])
        for new_bot in ("minimalist_rush_4p", "color_lock_4p", "minimalist_rush_2p", "color_lock_3p"):
            self.assertIn(new_bot, by_name)
        # Composite 4p win rate must strictly average the 6 regular 4p examiners (excluding stress tests)
        expected_comp = float(
            np.mean(
                [
                    by_name[k]["win_rate"]
                    for k in (
                        "big_card_rush_4p",
                        "hate_draft_4p",
                        "strong_rule_4p",
                        "minimalist_rush_4p",
                        "color_lock_4p",
                        "mixed_examiners_4p",
                    )
                ]
            )
        )
        self.assertAlmostEqual(eval_out["composite_4p_win_rate"], expected_comp, places=7)
        self.assertGreater(eval_out["calib_samples"], 20)
        self.assertIn("per_pc_temperature", eval_out)
        for k in ("2", "3", "4"):
            self.assertIn(k, eval_out["per_pc_temperature"])
        report_text = format_examiner_report(eval_out, iteration=1)
        self.assertIn("考官评测战报", report_text)
        self.assertIn("大牌直冲", report_text)
        self.assertIn("极简速攻", report_text)
        self.assertIn("控色锁喉", report_text)
        self.assertIn("集火针对加试", report_text)
        self.assertIn("ECE", report_text)

    def test_04_calibrator_temperature_reduces_overconfident_ece(self) -> None:
        rng = np.random.default_rng(2026)
        n = 4000
        true_logits = rng.normal(0.0, 1.1, size=(n, 4))
        true_probs = np.exp(true_logits - np.max(true_logits, axis=1, keepdims=True))
        true_probs /= np.sum(true_probs, axis=1, keepdims=True)
        # Sample realized outcomes
        winners = np.zeros((n, 4), dtype=np.float32)
        for i in range(n):
            w = int(rng.choice(4, p=true_probs[i]))
            winners[i, w] = 1.0

        # Overconfident logits (3x scaled) -> high ECE before, T ~ 3.0 after
        overconf_logits = true_logits * 3.0
        mask = np.ones((n, 4), dtype=np.float32)
        t_fit, metrics = fit_temperature_from_logits_np(overconf_logits, winners, mask)
        self.assertGreater(t_fit, 2.0)
        self.assertLess(metrics["after"]["ece"], metrics["before"]["ece"] * 0.5)

        # Also test CalibSample 1D temperature fitting
        overconf_p = np.exp(overconf_logits - np.max(overconf_logits, axis=1, keepdims=True))
        overconf_p /= np.sum(overconf_p, axis=1, keepdims=True)
        calib = np.zeros((n,), dtype=CALIB_SAMPLE_DTYPE)
        calib["pred_win_prob"] = overconf_p[:, 0]
        calib["actual_win"] = winners[:, 0]
        calib["player_count"] = 4
        t_1d, m_1d = fit_temperature_from_calib_samples(calib)
        self.assertGreater(t_1d, 1.8)
        self.assertLess(m_1d["after"]["ece"], m_1d["before"]["ece"] * 0.6)

    def test_05_int8_quantization_size_and_sha256(self) -> None:
        rng = np.random.default_rng(7)
        # Synthetic ~1.65M parameter weight dict matching SplendorHybridNet layers
        state_np = {
            "proj_global.weight": rng.normal(0.0, 0.08, size=(128, 32)).astype(np.float32),
            "proj_global.bias": np.zeros((128,), dtype=np.float32),
            "deep_blocks.0.q_proj.weight": rng.normal(0.0, 0.08, size=(192, 192)).astype(np.float32),
            "deep_blocks.0.ffn_in.weight": rng.normal(0.0, 0.08, size=(320, 192)).astype(np.float32),
            "deep_blocks.0.ffn_out.weight": rng.normal(0.0, 0.08, size=(192, 320)).astype(np.float32),
            "big_test.weight": rng.normal(0.0, 0.08, size=(1500, 1000)).astype(np.float32),
            "entity_type_emb": rng.normal(0.0, 0.02, size=(5, 128)).astype(np.float32),
        }
        payload, meta = pack_state_dict_int8(
            state_np,
            model_config={"d_entity": 128, "d_deep": 192},
            temperature=1.25,
            training_stats={"total_games": 1000},
        )
        size_mb = len(payload) / (1024 * 1024)
        self.assertGreater(size_mb, 1.3)
        self.assertLess(size_mb, 1.8)

        unpacked = unpack_state_dict_int8(payload, meta)
        for k, v in state_np.items():
            max_err = float(np.max(np.abs(v - unpacked[k])))
            self.assertLess(max_err, 0.01, f"INT8 error too high for {k}: {max_err}")

        # Verify SHA-256 tamper detection
        tampered = bytearray(payload)
        tampered[0] ^= 0xFF
        with self.assertRaises(ValueError):
            unpack_state_dict_int8(bytes(tampered), meta)

    def test_06_replay_buffer_atomic_save_and_resume(self) -> None:
        buf = ReplayBuffer(capacity=64)
        rng = np.random.default_rng(11)
        obs = rng.uniform(0, 1, size=(40, OBS_TOKENS, OBS_DIM)).astype(np.float32)
        tm = np.ones((40, OBS_TOKENS), dtype=np.float32)
        lm = np.ones((40, ACTION_SIZE), dtype=np.uint8)
        pol = np.full((40, ACTION_SIZE), 1.0 / ACTION_SIZE, dtype=np.float32)
        meta = np.zeros((40,), dtype=SAMPLE_META_DTYPE)
        meta["player_count"] = 4
        meta["is_full_search"] = 1
        meta["winners_dist"] = 0.25

        buf.add_batch(obs, tm, lm, pol, meta)
        # Add another 40 to test circular wraparound
        buf.add_batch(obs, tm, lm, pol, meta)
        self.assertEqual(buf.size, 64)

        sample = buf.sample_batch(16, rng, bridge=self.bridge, augment_120x=True)
        self.assertEqual(sample["obs"].shape, (16, OBS_TOKENS, OBS_DIM))
        np.testing.assert_allclose(sample["policy"].sum(axis=1), 1.0, atol=1e-5)

        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "replay_buffer.npz"
            buf.save_atomic(p)
            self.assertTrue(p.is_file())
            buf2 = ReplayBuffer(capacity=64)
            self.assertTrue(buf2.load_if_exists(p))
            self.assertEqual(buf2.size, buf.size)
            self.assertEqual(buf2.cursor, buf.cursor)
            np.testing.assert_array_equal(buf2.obs, buf.obs)
            np.testing.assert_allclose(buf2.policy, buf.policy)

    def test_07_static_py_compile_and_notebook_validation(self) -> None:
        py_files = list(PYTHON_DIR.glob("*.py")) + [Path(__file__).resolve()]
        for pf in py_files:
            py_compile.compile(str(pf), doraise=True)

        nb_path = ROOT_AZ / "colab_train.ipynb"
        raw_text = nb_path.read_text(encoding="utf-8")
        nb = json.loads(raw_text)
        self.assertEqual(nb.get("nbformat"), 4)
        self.assertGreaterEqual(nb.get("nbformat_minor", 0), 4)
        self.assertIn("cells", nb)
        cell_ids = []
        for idx, cell in enumerate(nb["cells"]):
            cid = cell.get("id")
            self.assertIsInstance(cid, str, f"Cell {idx} missing nbformat 4.5 string id")
            self.assertRegex(cid, r"^[a-zA-Z0-9_-]{1,64}$", f"Invalid cell id: {cid!r}")
            cell_ids.append(cid)
        self.assertEqual(len(cell_ids), len(set(cell_ids)), "Duplicate cell ids in notebook")

        code_cells = [c for c in nb["cells"] if c.get("cell_type") == "code"]
        self.assertEqual(len(code_cells), 4)

        # Check all code cells parse cleanly and have no personal local paths
        self.assertNotIn("C:\\Users\\", raw_text)
        self.assertNotIn("C:/Users/", raw_text)
        for idx, cell in enumerate(code_cells):
            src = "".join(cell["source"])
            ast.parse(src, filename=f"colab_train.ipynb:cell_{idx}")

    @unittest.skipUnless(HAS_TORCH, "PyTorch not installed in local environment")
    def test_08_pytorch_model_and_smoke_loop(self) -> None:
        import torch
        from model import ModelConfig, SplendorHybridNet
        from train import build_arg_parser, run_training

        net = SplendorHybridNet(ModelConfig())
        n_params = net.count_parameters()
        self.assertGreater(n_params, 1_300_000)
        self.assertLess(n_params, 1_900_000)

        obs = torch.rand(4, OBS_TOKENS, OBS_DIM)
        tm = torch.ones(4, OBS_TOKENS)
        lm = torch.ones(4, ACTION_SIZE)
        pol, val, sd, rt = net(obs, tm, lm)
        self.assertEqual(pol.shape, (4, ACTION_SIZE))
        self.assertEqual(val.shape, (4, 4))
        self.assertEqual(sd.shape, (4, 4))
        self.assertEqual(rt.shape, (4, 1))
        (pol.sum() + val.sum() + sd.sum() + rt.sum()).backward()

        with tempfile.TemporaryDirectory() as td:
            args = build_arg_parser().parse_args(
                ["--smoke-test", "--save-dir", td, "--profile", "cpu"]
            )
            run_training(args)
            ckpt = torch.load(Path(td) / "checkpoints" / "latest.pt", map_location="cpu", weights_only=False)
            self.assertIn("rng_states", ckpt)
            self.assertIn("buffer_generation", ckpt)
            self.assertTrue((Path(td) / "exports" / "splendor_az_int8.bin").is_file())

            # Verify compute_az_losses strictly ignores opponent turns (is_learner == 0) in policy loss
            pol_logits = torch.randn(4, ACTION_SIZE, requires_grad=True)
            val_logits = torch.randn(4, 4, requires_grad=True)
            sd_pred = torch.zeros(4, 4)
            rt_pred = torch.ones(4, 1)
            target_pol_a = torch.full((4, ACTION_SIZE), 1.0 / ACTION_SIZE)
            target_pol_b = target_pol_a.clone()
            target_pol_b[2:] = 0.0
            target_pol_b[2:, 0] = 1.0  # radically alter opponent policy targets
            is_full = torch.ones(4)
            is_learner = torch.tensor([1.0, 1.0, 0.0, 0.0])
            target_wd = torch.full((4, 4), 0.25)
            target_sd = torch.zeros(4, 4)
            target_tl = torch.ones(4)

            _, lp_a, _, _, _ = compute_az_losses(
                pol_logits, val_logits, sd_pred, rt_pred,
                tm, lm, target_pol_a, is_full, is_learner, target_wd, target_sd, target_tl,
            )
            _, lp_b, _, _, _ = compute_az_losses(
                pol_logits, val_logits, sd_pred, rt_pred,
                tm, lm, target_pol_b, is_full, is_learner, target_wd, target_sd, target_tl,
            )
            self.assertAlmostEqual(float(lp_a.item()), float(lp_b.item()), places=6)

            # All-opponent batch must yield exact 0.0 policy loss
            _, lp_zero, _, _, _ = compute_az_losses(
                pol_logits, val_logits, sd_pred, rt_pred,
                tm, lm, target_pol_b, is_full, torch.zeros(4), target_wd, target_sd, target_tl,
            )
            self.assertEqual(float(lp_zero.item()), 0.0)

    def test_09_pfsp_learner_mask_cross_amp_scaler_and_checkpoint_consistency(self) -> None:
        # 1. Verify SampleMeta.env_mod12 & ReplayBuffer is_learner persistence
        cfg = SelfPlayConfig(num_envs=15, full_sims=8, fast_sims=4, full_prob=1.0, prob_2p=0.3, prob_3p=0.3, prob_4p=0.4, seed=555)
        buf = ReplayBuffer(capacity=512)
        with self.bridge.create_selfplay(cfg) as sp:
            iters = 0
            while sp.stats().games_finished < 15 and iters < 5000:
                obs, tm, lm, env_ids, root_seats = sp.collect_leaves_ex(15)
                if obs.shape[0] > 0:
                    pcs = 2 + np.argmax(obs[:, 0, 9:12], axis=1)
                    # env_mod12 invariant: (env_id % 12) % pc == env_id % pc for pc in {2,3,4}
                    np.testing.assert_array_equal((env_ids % 12) % pcs, env_ids % pcs)
                    logits, vals = _dummy_eval_fn(obs, tm, lm)
                    sp.apply_evals(logits, vals)
                iters += 1
            while sp.pending_samples() > 0:
                s_obs, s_tm, s_lm, s_pol, s_meta = sp.pop_samples(512)
                self.assertTrue(np.all(s_meta["env_mod12"] < 12))
                s_learner = (
                    s_meta["turn_seat"] == (s_meta["env_mod12"] % s_meta["player_count"])
                ).astype(np.uint8)
                buf.add_batch(s_obs, s_tm, s_lm, s_pol, s_meta, is_learner=s_learner)

        self.assertGreater(buf.size, 50)
        rng = np.random.default_rng(1)
        sampled = buf.sample_batch(32, rng, bridge=self.bridge, augment_120x=True)
        self.assertIn("is_learner", sampled)
        self.assertGreater(int(np.sum(sampled["is_learner"] == 1)), 0)
        self.assertGreater(int(np.sum(sampled["is_learner"] == 0)), 0)

        # Verify opponent policy target does not affect learner-masked policy cross-entropy
        pol = sampled["policy"].copy()
        is_full = sampled["is_full"].astype(np.float32)
        is_learner = sampled["is_learner"].astype(np.float32)
        mask = is_full * is_learner
        dummy_log_probs = np.where(sampled["legal_mask"] > 0, -1.0, -1e9)
        loss_before = float(-np.sum(np.sum(pol * dummy_log_probs, axis=1) * mask) / max(mask.sum(), 1.0))
        opp_rows = sampled["is_learner"] == 0
        pol[opp_rows] = 0.0
        pol[opp_rows, 0] = 1.0
        loss_after = float(-np.sum(np.sum(pol * dummy_log_probs, axis=1) * mask) / max(mask.sum(), 1.0))
        self.assertAlmostEqual(loss_before, loss_after, places=6)

        # 2. Cross-AMP GradScaler resume safety (e.g. A100 bf16 `{}` -> T4 fp16 enabled scaler)
        class _FakeScaler:
            def __init__(self, enabled: bool) -> None:
                self._enabled = enabled
                self.state: dict = {"scale": 65536.0, "growth_factor": 2.0}
                self.loaded = False

            def is_enabled(self) -> bool:
                return self._enabled

            def load_state_dict(self, sd: dict) -> None:
                if "scale" not in sd:
                    raise RuntimeError("Invalid empty scaler_state_dict")
                self.state = dict(sd)
                self.loaded = True

        t4_scaler = _FakeScaler(enabled=True)
        self.assertFalse(load_scaler_state_safely(t4_scaler, {"scaler_state_dict": {}}))
        self.assertFalse(t4_scaler.loaded)
        self.assertFalse(load_scaler_state_safely(t4_scaler, {}))
        self.assertTrue(
            load_scaler_state_safely(
                t4_scaler,
                {"scaler_state_dict": {"scale": 32768.0, "growth_factor": 2.0}},
            )
        )
        self.assertTrue(t4_scaler.loaded)
        self.assertEqual(t4_scaler.state["scale"], 32768.0)

        disabled_scaler = _FakeScaler(enabled=False)
        self.assertFalse(
            load_scaler_state_safely(
                disabled_scaler,
                {"scaler_state_dict": {"scale": 32768.0, "growth_factor": 2.0}},
            )
        )

        # 3. ReplayBuffer-first -> latest.pt-second atomic ordering & generation reconciliation
        with tempfile.TemporaryDirectory() as td:
            td_p = Path(td)
            buf_p = td_p / "replay_buffer.npz"
            ckpt_p = td_p / "latest.pt"
            write_order = []

            def _pickle_save(obj, path: Path):
                # Assert buffer already exists on disk with matching generation BEFORE ckpt is written
                self.assertTrue(buf_p.is_file())
                chk_buf = ReplayBuffer(capacity=512)
                chk_buf.load_if_exists(buf_p)
                self.assertEqual(chk_buf.generation, obj["buffer_generation"])
                write_order.append(("ckpt", obj["buffer_generation"]))
                path.write_bytes(pickle.dumps(obj))

            save_checkpoint_pair(
                replay_buffer=buf,
                buf_path=buf_p,
                ckpt_state={"iteration": 3},
                latest_path=ckpt_p,
                generation=3,
                save_ckpt_fn=_pickle_save,
            )
            self.assertEqual(write_order, [("ckpt", 3)])

            loaded_ckpt = pickle.loads(ckpt_p.read_bytes())
            buf_reload = ReplayBuffer(capacity=512)
            self.assertTrue(buf_reload.load_if_exists(buf_p))
            status, _ = reconcile_buffer_generation(loaded_ckpt, buf_reload, True)
            self.assertEqual(status, "matched")
            np.testing.assert_array_equal(buf_reload.is_learner[:buf.size], buf.is_learner[:buf.size])

            # Simulate crash after writing gen=4 buffer before writing gen=4 checkpoint
            buf.save_atomic(buf_p, generation=4)
            buf_ahead = ReplayBuffer(capacity=512)
            buf_ahead.load_if_exists(buf_p)
            status_ahead, _ = reconcile_buffer_generation(loaded_ckpt, buf_ahead, True)
            self.assertEqual(status_ahead, "ahead")

            # Missing buffer recovery
            status_missing, _ = reconcile_buffer_generation(loaded_ckpt, ReplayBuffer(capacity=64), False)
            self.assertEqual(status_missing, "missing")

    def test_10_training_stability_defaults_and_lr_schedule(self) -> None:
        from train import build_arg_parser, compute_scheduled_lr

        args = build_arg_parser().parse_args([])
        self.assertEqual(args.games_per_iter, 600)
        self.assertEqual(args.buffer_capacity, 500_000)
        self.assertAlmostEqual(SelfPlayConfig().c_scale, 0.1, places=6)

        # Warmup -> peak -> cosine decay to 0.1 * base_lr
        lr0 = compute_scheduled_lr(5e-4, total_games=0, target_games=250_000, warmup_games=3000)
        lr_mid = compute_scheduled_lr(5e-4, total_games=1500, target_games=250_000, warmup_games=3000)
        lr_peak = compute_scheduled_lr(5e-4, total_games=3000, target_games=250_000, warmup_games=3000)
        lr_end = compute_scheduled_lr(5e-4, total_games=250_000, target_games=250_000, warmup_games=3000)
        self.assertAlmostEqual(lr0, 1e-4, places=7)
        self.assertAlmostEqual(lr_mid, 2.5e-4, places=7)
        self.assertAlmostEqual(lr_peak, 5e-4, places=7)
        self.assertAlmostEqual(lr_end, 5e-5, places=7)

    def test_11_hot_resume_patches_and_fresh_holdout(self) -> None:
        from train import (
            build_arg_parser,
            collect_selfplay_games,
            format_last_train_summary,
            load_optimizer_state_compat,
        )

        # 1. Verify Wave 3 anti-memorization & KataGo deep-search defaults
        args = build_arg_parser().parse_args([])
        self.assertAlmostEqual(args.weight_decay, 0.03, places=6)
        self.assertAlmostEqual(args.ema_decay, 0.999, places=6)
        self.assertAlmostEqual(args.c_scale, 0.5, places=6)
        self.assertAlmostEqual(args.pfsp_fraction, 0.25, places=6)
        self.assertEqual(args.pfsp_pool_size, 24)
        self.assertAlmostEqual(args.fast_pol_weight, 0.0, places=6)
        self.assertAlmostEqual(args.val_label_smooth, 0.02, places=6)
        self.assertAlmostEqual(args.mcts_val_blend, 0.25, places=6)
        self.assertEqual(args.max_considered, 8)
        self.assertEqual(args.encoder_version, "1.5")
        self.assertEqual(args.eval_games, 160)

        # 2. Verify fresh_collector captures capped unseen pure self-play samples
        buf = ReplayBuffer(capacity=512)
        fresh_chunks = []
        sp_cfg = SelfPlayConfig(
            num_envs=4,
            full_sims=8,
            fast_sims=4,
            full_prob=0.5,
            c_scale=0.15,
            prob_2p=0.0,
            prob_3p=0.0,
            prob_4p=1.0,
            seed=2026,
        )
        sp_stats = collect_selfplay_games(
            bridge=self.bridge,
            sp_cfg=sp_cfg,
            learner_eval_fn=_dummy_eval_fn,
            opp_eval_fn=None,
            replay_buffer=buf,
            target_games=4,
            pfsp_fraction=0.0,
            iteration=1,
            fresh_collector=fresh_chunks,
            fresh_cap=64,
        )
        self.assertGreaterEqual(sp_stats["games"], 4)
        total_fresh = sum(int(c["obs"].shape[0]) for c in fresh_chunks)
        self.assertGreater(total_fresh, 0)
        self.assertLessEqual(total_fresh, 64)

        # 3. Verify legacy single-group AdamW -> two-group (decay/no-decay) momentum migration
        class _FakeParam:
            def __init__(self, name: str) -> None:
                self.name = name
                self.requires_grad = True

        p_w1, p_b1, p_w2, p_norm = _FakeParam("w1"), _FakeParam("b1"), _FakeParam("w2"), _FakeParam("norm")

        class _FakeModel:
            def parameters(self):
                return [p_w1, p_b1, p_w2, p_norm]

        class _FakeOptimizer:
            def __init__(self) -> None:
                self.param_groups = [
                    {"params": [p_w1, p_w2], "lr": 3.5e-4, "weight_decay": 0.03},
                    {"params": [p_b1, p_norm], "lr": 3.5e-4, "weight_decay": 0.0},
                ]
                self.loaded_sd = None

            def load_state_dict(self, sd) -> None:
                self.loaded_sd = sd

        legacy_opt_sd = {
            "param_groups": [{"params": [0, 1, 2, 3], "lr": 3.5e-4, "weight_decay": 1e-4}],
            "state": {
                0: {"exp_avg": "m_w1"},
                1: {"exp_avg": "m_b1"},
                2: {"exp_avg": "m_w2"},
                3: {"exp_avg": "m_norm"},
            },
        }
        fake_opt = _FakeOptimizer()
        ok, _ = load_optimizer_state_compat(fake_opt, legacy_opt_sd, _FakeModel(), lr=3.2e-4, weight_decay=0.03)
        self.assertTrue(ok)
        self.assertIsNotNone(fake_opt.loaded_sd)
        # New group 0 has [p_w1 (id 0), p_w2 (id 1)]; group 1 has [p_b1 (id 2), p_norm (id 3)]
        self.assertEqual(fake_opt.loaded_sd["state"][0]["exp_avg"], "m_w1")
        self.assertEqual(fake_opt.loaded_sd["state"][1]["exp_avg"], "m_w2")
        self.assertEqual(fake_opt.loaded_sd["state"][2]["exp_avg"], "m_b1")
        self.assertEqual(fake_opt.loaded_sd["state"][3]["exp_avg"], "m_norm")
        self.assertAlmostEqual(fake_opt.param_groups[0]["weight_decay"], 0.03, places=6)
        self.assertAlmostEqual(fake_opt.param_groups[1]["weight_decay"], 0.0, places=6)
        self.assertAlmostEqual(fake_opt.param_groups[0]["lr"], 3.2e-4, places=7)

        # 4. Verify format_last_train_summary reads `ts` key from metrics.jsonl
        with tempfile.TemporaryDirectory() as td:
            mpath = Path(td) / "metrics.jsonl"
            mpath.write_text(
                json.dumps({"ts": 1798113300.0, "iteration": 64, "total_games": 38405, "best_score": 0.499}) + "\n",
                encoding="utf-8",
            )
            summary = format_last_train_summary(Path(td))
            self.assertIn("第 64 轮 / 38405 局", summary)
            self.assertIn("49.9%", summary)

    def test_12_mixed_mode_examiners_and_stratified_sampling(self) -> None:
        from eval_calibrator import default_examiner_specs, format_examiner_report, run_examiner_suite
        from train import parse_mixed_probs

        # 1. Verify mixed-mode examiner specs cover 2p/3p/4p regular + stress examiners
        specs = default_examiner_specs(include_2p=True, include_best=False)
        names = {s.name for s in specs}
        for req in [
            "big_card_rush_2p", "hate_draft_2p", "strong_rule_2p", "minimalist_rush_2p", "color_lock_2p", "focus_fire_2p",
            "big_card_rush_3p", "hate_draft_3p", "strong_rule_3p", "minimalist_rush_3p", "color_lock_3p", "focus_fire_3p",
            "big_card_rush_4p", "hate_draft_4p", "strong_rule_4p", "minimalist_rush_4p", "color_lock_4p", "mixed_examiners_4p", "focus_fire_4p",
        ]:
            self.assertIn(req, names)

        # 2. Verify parse_mixed_probs normalization & validation
        p2, p3, p4 = parse_mixed_probs("0.30,0.20,0.50")
        self.assertAlmostEqual(p2 + p3 + p4, 1.0, places=6)
        self.assertAlmostEqual(p2, 0.30, places=6)
        self.assertAlmostEqual(p3, 0.20, places=6)
        self.assertAlmostEqual(p4, 0.50, places=6)
        with self.assertRaises(ValueError):
            parse_mixed_probs("0.5,0.5")
        with self.assertRaises(ValueError):
            parse_mixed_probs("-0.1,0.5,0.6")

        # 3. Verify ReplayBuffer stratified sampling lifts minority 2p/3p samples from 95%-4p buffer
        buf = ReplayBuffer(capacity=1000)
        from bridge import SAMPLE_META_DTYPE
        for pc, cnt in [(4, 950), (3, 25), (2, 25)]:
            obs = np.zeros((cnt, OBS_TOKENS, OBS_DIM), dtype=np.float32)
            tm = np.ones((cnt, OBS_TOKENS), dtype=np.float32)
            lm = np.ones((cnt, ACTION_SIZE), dtype=np.uint8)
            pol = np.full((cnt, ACTION_SIZE), 1.0 / ACTION_SIZE, dtype=np.float32)
            meta = np.zeros((cnt,), dtype=SAMPLE_META_DTYPE)
            meta["player_count"] = pc
            meta["is_full_search"] = 1
            meta["winners_dist"][:, :pc] = 1.0 / pc
            buf.add_batch(obs, tm, lm, pol, meta)

        rng = np.random.default_rng(7)
        pc_indices = buf.build_pc_indices()
        weights = {2: 0.22, 3: 0.20, 4: 0.58}
        # Re-check via player_count stored in buffer by verifying sampled indices distribution
        # Use direct sampling over 10 batches of 400 = 4000 draws
        counts = {2: 0, 3: 0, 4: 0}
        for _ in range(10):
            batch = buf.sample_batch(400, rng, bridge=None, augment_120x=False, pc_sample_weights=weights, pc_indices=pc_indices)
            # winners_dist has 1/pc on active seats -> sum(wd > 0) == pc
            pcs = np.sum(batch["winners_dist"] > 0.0, axis=1)
            for pc in (2, 3, 4):
                counts[pc] += int(np.sum(pcs == pc))
        self.assertAlmostEqual(counts[2] / 4000.0, 0.22, delta=0.03)
        self.assertAlmostEqual(counts[3] / 4000.0, 0.20, delta=0.03)
        self.assertAlmostEqual(counts[4] / 4000.0, 0.58, delta=0.03)

        # 4. Run real fast multi-pc examiner suite via Rust bridge & verify composite scores + report
        eval_out = run_examiner_suite(
            bridge=self.bridge,
            candidate_eval_fn=_dummy_eval_fn,
            best_eval_fn=None,
            include_2p=True,
            num_games=4,
            max_parallel=4,
            model_sims=4,
            c_scale=0.15,
            seed=99,
        )
        self.assertIsNotNone(eval_out["composite_2p_win_rate"])
        self.assertIsNotNone(eval_out["composite_3p_win_rate"])
        self.assertIn("composite_mixed_score", eval_out)
        self.assertIn("per_pc_calib", eval_out)
        self.assertIn("2", eval_out["per_pc_calib"])
        self.assertIn("3", eval_out["per_pc_calib"])
        self.assertIn("4", eval_out["per_pc_calib"])
        report = format_examiner_report(eval_out, iteration=80)
        self.assertIn("多人数综合均胜率", report)
        self.assertIn("混合加权分", report)

    def test_13_puzzles_40_validated_and_eval(self) -> None:
        from puzzles_eval import evaluate_puzzles, format_puzzle_report, load_puzzles, validate_puzzles_with_bridge

        puzzles = load_puzzles()
        self.assertEqual(len(puzzles), 40)
        encoded, errors = validate_puzzles_with_bridge(self.bridge, puzzles, encoder_version=15)
        self.assertEqual(errors, [], f"Puzzle validation errors: {errors}")
        self.assertEqual(len(encoded), 40)

        # Verify strict 90-card (40/30/20) conservation & bonus==bought==len(bought_cards) on every puzzle
        for pz in puzzles:
            st = pz["state"]
            tier_counts = [0, 0, 0]
            seen = set()
            for cid in st["market_ids"]:
                if cid is not None:
                    self.assertNotIn(cid, seen, pz["id"])
                    seen.add(cid)
                    tier_counts[0 if cid < 40 else (1 if cid < 70 else 2)] += 1
            for pl in st["players"]:
                bcs = pl.get("bought_cards", [])
                self.assertEqual(len(bcs), pl["bought"], pz["id"])
                self.assertEqual(sum(pl["bonus"]), pl["bought"], pz["id"])
                for cid in bcs:
                    self.assertNotIn(cid, seen, pz["id"])
                    seen.add(cid)
                    tier_counts[0 if cid < 40 else (1 if cid < 70 else 2)] += 1
                for r in pl.get("reserves", []):
                    rid = r["id"] if isinstance(r, dict) else r
                    if rid is not None:
                        self.assertNotIn(rid, seen, pz["id"])
                        seen.add(rid)
                        tier_counts[0 if rid < 40 else (1 if rid < 70 else 2)] += 1
                    else:
                        tier_counts[r["tier"]] += 1
            for t, total in enumerate((40, 30, 20)):
                self.assertEqual(tier_counts[t] + st["deck_lens"][t], total, f"{pz['id']} tier {t}")

        # Negative validation checks via bridge.encode_custom_state
        valid_state = json.loads(json.dumps(puzzles[0]["state"]))
        # 1) >3 reserves must raise ValueError before C-ABI truncation
        bad_res = json.loads(json.dumps(valid_state))
        bad_res["players"][0]["reserves"] = [4, 5, 6, 7]
        with self.assertRaises(ValueError):
            self.bridge.encode_custom_state(bad_res)
        # 2) broken deck conservation must raise ValueError
        bad_deck = json.loads(json.dumps(valid_state))
        bad_deck["deck_lens"][0] += 1
        with self.assertRaises(ValueError):
            self.bridge.encode_custom_state(bad_deck)
        # 3) score mismatch must raise ValueError
        bad_score = json.loads(json.dumps(valid_state))
        bad_score["players"][0]["score"] += 1
        with self.assertRaises(ValueError):
            self.bridge.encode_custom_state(bad_score)
        # 4) bought/bonus mismatch must raise ValueError
        bad_bought = json.loads(json.dumps(valid_state))
        bad_bought["players"][0]["bought"] += 1
        with self.assertRaises(ValueError):
            self.bridge.encode_custom_state(bad_bought)

        res = evaluate_puzzles(self.bridge, _dummy_eval_fn, encoder_version=15, strict=True)
        self.assertEqual(res["valid"], 40)
        self.assertEqual(res["total"], 40)
        self.assertEqual(len(res["by_category"]), 6)
        self.assertGreaterEqual(res["top1"], 0.0)
        self.assertLessEqual(res["top1"], 1.0)
        self.assertGreaterEqual(res["top3"], res["top1"])
        rpt = format_puzzle_report(res, iteration=1)
        self.assertIn("人类高手战术题库评测", rpt)
        self.assertIn("40/40", rpt)

    def test_14_new_examiners_arena_and_elo_per_pc_temp(self) -> None:
        from eval_calibrator import estimate_elo_delta

        # Plackett-Luce Elo sanity checks
        self.assertAlmostEqual(estimate_elo_delta(0.5, player_count=2), 0.0, places=5)
        self.assertAlmostEqual(estimate_elo_delta(0.25, player_count=4), 0.0, places=5)
        self.assertGreater(estimate_elo_delta(0.75, player_count=2), 180.0)
        self.assertGreater(estimate_elo_delta(0.50, player_count=4), 180.0)

        # Arena smoke test with MinimalistRush & ColorLock
        bench = self.bridge.bench_bots(
            player_count=4,
            seat_kinds=(
                BotKind.MINIMALIST_RUSH,
                BotKind.COLOR_LOCK,
                BotKind.STRONG_RULE,
                BotKind.HATE_DRAFT,
            ),
            num_games=20,
            seed=202603,
            rotate_seats=True,
        )
        self.assertEqual(bench["games_completed"], 20)

        # Anchor evaluation via run_examiner_suite
        eval_out = run_examiner_suite(
            bridge=self.bridge,
            candidate_eval_fn=_dummy_eval_fn,
            anchor_eval_fn=_dummy_eval_fn,
            include_2p=False,
            num_games=4,
            max_parallel=4,
            model_sims=4,
            max_considered=8,
            c_scale=0.5,
            seed=1234,
            encoder_version=15,
        )
        self.assertIn("4", eval_out["anchor_elo"])
        self.assertIn("per_pc_temperature", eval_out)
        self.assertIn("4", eval_out["per_pc_temperature"])
        self.assertIn("锚点 Elo 估算", format_examiner_report(eval_out, iteration=1))

    @unittest.skipUnless(HAS_TORCH, "PyTorch not installed in local environment")
    def test_15_v1_to_v15_warmstart_and_v2_deep_to_pointer_export(self) -> None:
        import torch
        from export_int8 import export_checkpoint_int8
        from model import ModelConfig, SplendorHybridNet

        # 1. Verify v1 -> v1.5 warmstart zero-init guarantees exact step-0 output identity
        torch.manual_seed(123)
        cfg_v1 = ModelConfig.for_arch(arch_version="v1", encoder_version="1")
        m_v1 = SplendorHybridNet(cfg_v1).eval()

        obs_v1 = torch.rand(4, OBS_TOKENS, OBS_DIM)
        # Strictly zero out the v1.5 slots to simulate a v1 observation
        obs_v1[:, 0, 22:32] = 0.0
        obs_v1[:, 1:13, 25:32] = 0.0
        obs_v1[:, 18:22, 24:32] = 0.0
        tm = torch.ones(4, OBS_TOKENS)
        lm = torch.ones(4, ACTION_SIZE)

        obs_v15 = obs_v1.clone()
        obs_v15[:, 0, 22:32] = torch.rand(4, 10)
        obs_v15[:, 1:13, 25:32] = torch.rand(4, 12, 7)
        obs_v15[:, 18:22, 24:32] = torch.rand(4, 4, 8)

        cfg_v15 = ModelConfig.for_arch(arch_version="v1", encoder_version="1.5")
        m_v15 = SplendorHybridNet(cfg_v15).eval()
        m_v15.load_state_dict(m_v1.state_dict(), strict=True)
        m_v15.zero_init_v15_feature_cols()
        m_v1.zero_init_v15_feature_cols()

        with torch.no_grad():
            p1, v1, _, _ = m_v1(obs_v1, tm, lm)
            p15, v15, _, _ = m_v15(obs_v15, tm, lm)
        self.assertLess(float((p1 - p15).abs().max().item()), 1e-5)
        self.assertLess(float((v1 - v15).abs().max().item()), 1e-5)

        # 2. Verify v2 Deep-to-Pointer forward/backward + bought_diff aux head + TD/MCTS blend loss
        cfg_v2 = ModelConfig.for_arch(arch_version="v2", encoder_version="1.5")
        self.assertEqual(cfg_v2.entity_layers, 3)
        m_v2 = SplendorHybridNet(cfg_v2)
        n_v2_params = m_v2.count_parameters()
        self.assertGreater(n_v2_params, m_v1.count_parameters())
        pol, val, sd, rt, bd = m_v2.forward_with_aux(obs_v15, tm, lm)
        self.assertEqual(pol.shape, (4, ACTION_SIZE))
        self.assertEqual(val.shape, (4, 4))
        self.assertEqual(bd.shape, (4, 4))

        # TD/MCTS blend must only apply on is_full=1 rows
        target_wd = torch.tensor([[1.0, 0.0, 0.0, 0.0], [1.0, 0.0, 0.0, 0.0], [1.0, 0.0, 0.0, 0.0], [1.0, 0.0, 0.0, 0.0]])
        target_mcts = torch.tensor([[0.25, 0.25, 0.25, 0.25]] * 4)
        is_full_all0 = torch.zeros(4)
        loss_no_blend, _, lv_no_blend, _, _ = compute_az_losses(
            pol, val, sd, rt, tm, lm,
            torch.full((4, ACTION_SIZE), 1.0 / ACTION_SIZE),
            is_full_all0, torch.ones(4), target_wd, torch.zeros(4, 4), torch.ones(4),
            fast_pol_weight=0.0, val_label_smooth=0.02, target_mcts_wd=None, mcts_val_blend=0.25,
            bd_pred=bd, target_final_bought=torch.tensor([[5.0, 6.0, 7.0, 8.0]] * 4),
        )
        _, _, lv_fast_with_mcts, _, _ = compute_az_losses(
            pol, val, sd, rt, tm, lm,
            torch.full((4, ACTION_SIZE), 1.0 / ACTION_SIZE),
            is_full_all0, torch.ones(4), target_wd, torch.zeros(4, 4), torch.ones(4),
            fast_pol_weight=0.0, val_label_smooth=0.02, target_mcts_wd=target_mcts, mcts_val_blend=0.25,
            bd_pred=bd, target_final_bought=torch.tensor([[5.0, 6.0, 7.0, 8.0]] * 4),
        )
        self.assertAlmostEqual(float(lv_no_blend.item()), float(lv_fast_with_mcts.item()), places=6)
        loss_no_blend.backward()

        # 3. Verify v2 INT8 export writes format/encoderVersion/perPcTemperature & golden JSON
        with tempfile.TemporaryDirectory() as td:
            ckpt_p = Path(td) / "v2_best.pt"
            torch.save(
                {
                    "model_state_dict": m_v2.state_dict(),
                    "model_config": cfg_v2.to_dict(),
                    "arch_version": "v2",
                    "encoder_version": "1.5",
                    "iteration": 10,
                    "total_games": 1000,
                    "total_steps": 500,
                    "best_score": 0.65,
                    "temperature": 1.35,
                    "per_pc_temperature": {"2": 1.1, "3": 1.3, "4": 1.5},
                },
                ckpt_p,
            )
            exp = export_checkpoint_int8(ckpt_p, Path(td) / "out", prefix="v2_test", verify_accuracy=True, export_golden=True)
            self.assertEqual(exp["format"], "splendor-hybrid-int8-v2")
            self.assertEqual(exp["perPcTemperature"]["2"], 1.1)
            self.assertTrue(Path(exp["golden_path"]).is_file())
            golden = json.loads(Path(exp["golden_path"]).read_text(encoding="utf-8"))
            self.assertEqual(golden["format"], "splendor-hybrid-int8-v2")
            self.assertEqual(len(golden["samples"]), 2)
            meta = json.loads(Path(exp["meta_path"]).read_text(encoding="utf-8"))
            self.assertEqual(meta["format"], "splendor-hybrid-int8-v2")
            self.assertEqual(meta["archVersion"], "v2")
            self.assertEqual(meta["encoderVersion"], "1.5")
            self.assertEqual(meta["perPcTemperature"]["4"], 1.5)
            self.assertGreater(meta["quant_verification"]["top1_agreement"], 0.90)

        # 4. Verify export format resolver never coerces arch=v2+enc=1 to 1.5 and rejects enc=2
        from export_int8 import resolve_export_format
        self.assertEqual(
            resolve_export_format({"arch_version": "v1", "encoder_version": "1"}),
            ("splendor-hybrid-int8-v1", "1"),
        )
        self.assertEqual(
            resolve_export_format({"arch_version": "v1", "encoder_version": "1.5"}),
            ("splendor-hybrid-int8-v1.5", "1.5"),
        )
        self.assertEqual(
            resolve_export_format({"arch_version": "v2", "encoder_version": "1"}),
            ("splendor-hybrid-int8-v2", "1"),
        )
        self.assertEqual(
            resolve_export_format({"arch_version": "v2", "encoder_version": "1.5"}),
            ("splendor-hybrid-int8-v2", "1.5"),
        )
        with self.assertRaises(ValueError):
            resolve_export_format({"arch_version": "v2", "encoder_version": "2"})

        # 5. Verify load_state_dict_compat enforces allowed missing keys & rejects unexpected/downgrades
        from train import load_state_dict_compat
        m_v2_mig = SplendorHybridNet(ModelConfig.for_arch(arch_version="v2", encoder_version="1.5"))
        missing, unexpected = load_state_dict_compat(m_v2_mig, m_v1.state_dict(), "v1", "v2")
        self.assertEqual(unexpected, [])
        self.assertTrue(len(missing) > 0)
        bad_sd = dict(m_v1.state_dict())
        bad_sd["bogus.weight"] = torch.zeros(1)
        with self.assertRaises(RuntimeError):
            load_state_dict_compat(m_v2_mig, bad_sd, "v1", "v2")
        incomplete_sd = {k: v for k, v in m_v1.state_dict().items() if k != "proj_global.weight"}
        with self.assertRaises(RuntimeError):
            load_state_dict_compat(m_v2_mig, incomplete_sd, "v1", "v2")
        with self.assertRaises(RuntimeError):
            load_state_dict_compat(m_v1, m_v2.state_dict(), "v2", "v1")


if __name__ == "__main__":
    unittest.main(verbosity=2)

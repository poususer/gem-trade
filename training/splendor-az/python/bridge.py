"""Zero-copy ctypes + NumPy bridge to the Rust `splendor_az` simulation/MCTS engine."""

from __future__ import annotations

import ctypes
import os
import platform
from ctypes import (
    POINTER,
    Structure,
    c_double,
    c_float,
    c_int32,
    c_size_t,
    c_uint8,
    c_uint16,
    c_uint32,
    c_uint64,
    c_void_p,
)
from enum import IntEnum
from pathlib import Path
from typing import Dict, Iterable, Optional, Sequence, Tuple

import numpy as np

ABI_VERSION = 2
OBS_TOKENS = 34
OBS_DIM = 32
ACTION_SIZE = 72
NUM_PERMS = 120
MAX_PLAYERS = 4
ENCODER_VERSION_V1 = 1
ENCODER_VERSION_V15 = 15


def parse_encoder_version(val: object) -> int:
    """Normalize CLI/config encoder version (`1`, `'1'`, `1.5`, `'1.5'`, `15`) to C-ABI u8 (`1` or `15`)."""
    s = str(val).strip().lower()
    if s in ("1", "1.0", "v1"):
        return ENCODER_VERSION_V1
    if s in ("1.5", "v1.5", "15", "v15", "2", "2.0", "v2"):
        return ENCODER_VERSION_V15
    raise ValueError(f"Unsupported encoder_version: {val!r} (expected 1 or 1.5)")


def format_encoder_version(val: object) -> str:
    """Format encoder version to canonical string ('1' or '1.5')."""
    return "1.5" if parse_encoder_version(val) >= ENCODER_VERSION_V15 else "1"


class BotKind(IntEnum):
    """Seat controller kinds matching Rust `BotKind`."""

    EXTERNAL_MODEL = 0
    BIG_CARD_RUSH = 1
    HATE_DRAFT = 2
    STRONG_RULE = 3
    RANDOM = 4
    FOCUS_FIRE = 5
    MINIMALIST_RUSH = 6
    COLOR_LOCK = 7


BOT_KIND_NAMES = {
    BotKind.EXTERNAL_MODEL: "Model",
    BotKind.BIG_CARD_RUSH: "BigCardRush",
    BotKind.HATE_DRAFT: "HateDraft",
    BotKind.STRONG_RULE: "StrongRule",
    BotKind.RANDOM: "Random",
    BotKind.FOCUS_FIRE: "FocusFire",
    BotKind.MINIMALIST_RUSH: "MinimalistRush",
    BotKind.COLOR_LOCK: "ColorLock",
}


class SplendorConstants(Structure):
    _fields_ = [
        ("abi_version", c_uint32),
        ("obs_tokens", c_uint32),
        ("obs_dim", c_uint32),
        ("action_size", c_uint32),
        ("num_perms", c_uint32),
        ("max_players", c_uint32),
    ]


class SelfPlayConfig(Structure):
    _fields_ = [
        ("num_envs", c_uint32),
        ("full_sims", c_uint32),
        ("fast_sims", c_uint32),
        ("full_prob", c_float),
        ("max_considered", c_uint32),
        ("c_visit", c_float),
        ("c_scale", c_float),
        ("gumbel_scale", c_float),
        ("temp_threshold_ply", c_uint32),
        ("high_temp", c_float),
        ("low_temp", c_float),
        ("prob_2p", c_float),
        ("prob_3p", c_float),
        ("prob_4p", c_float),
        ("seed", c_uint64),
        ("encoder_version", c_uint8),
        ("_pad", c_uint8 * 7),
    ]

    def __init__(
        self,
        num_envs: int = 256,
        full_sims: int = 192,
        fast_sims: int = 32,
        full_prob: float = 0.25,
        max_considered: int = 16,
        c_visit: float = 50.0,
        c_scale: float = 0.1,
        gumbel_scale: float = 1.0,
        temp_threshold_ply: int = 24,
        high_temp: float = 1.0,
        low_temp: float = 0.25,
        prob_2p: float = 0.2,
        prob_3p: float = 0.1,
        prob_4p: float = 0.7,
        seed: int = 42,
        encoder_version: int = ENCODER_VERSION_V1,
    ) -> None:
        super().__init__(
            num_envs=num_envs,
            full_sims=full_sims,
            fast_sims=fast_sims,
            full_prob=full_prob,
            max_considered=max_considered,
            c_visit=c_visit,
            c_scale=c_scale,
            gumbel_scale=gumbel_scale,
            temp_threshold_ply=temp_threshold_ply,
            high_temp=high_temp,
            low_temp=low_temp,
            prob_2p=prob_2p,
            prob_3p=prob_3p,
            prob_4p=prob_4p,
            seed=seed,
            encoder_version=parse_encoder_version(encoder_version),
            _pad=(c_uint8 * 7)(0, 0, 0, 0, 0, 0, 0),
        )


class SampleMeta(Structure):
    _fields_ = [
        ("player_count", c_uint8),
        ("turn_seat", c_uint8),
        ("is_full_search", c_uint8),
        ("env_mod12", c_uint8),
        ("round", c_uint16),
        ("total_rounds", c_uint16),
        ("winners_dist", c_float * 4),
        ("score_diff", c_float * 4),
        ("turns_left", c_float),
        ("final_bought", c_float * 4),
        ("root_mcts_win_probs", c_float * 4),
    ]


SAMPLE_META_DTYPE = np.dtype(
    {
        "names": [
            "player_count",
            "turn_seat",
            "is_full_search",
            "env_mod12",
            "round",
            "total_rounds",
            "winners_dist",
            "score_diff",
            "turns_left",
            "final_bought",
            "root_mcts_win_probs",
        ],
        "formats": [
            np.uint8,
            np.uint8,
            np.uint8,
            np.uint8,
            np.uint16,
            np.uint16,
            (np.float32, 4),
            (np.float32, 4),
            np.float32,
            (np.float32, 4),
            (np.float32, 4),
        ],
        "offsets": [0, 1, 2, 3, 4, 6, 8, 24, 40, 44, 60],
        "itemsize": 76,
    },
    align=True,
)
assert ctypes.sizeof(SampleMeta) == SAMPLE_META_DTYPE.itemsize == 76


class SelfPlayStats(Structure):
    _fields_ = [
        ("games_finished", c_uint64),
        ("total_samples_emitted", c_uint64),
        ("total_leaves_evaluated", c_uint64),
        ("games_2p", c_uint64),
        ("games_3p", c_uint64),
        ("games_4p", c_uint64),
        ("avg_rounds_2p", c_double),
        ("avg_rounds_3p", c_double),
        ("avg_rounds_4p", c_double),
    ]


class ArenaConfig(Structure):
    _fields_ = [
        ("player_count", c_uint8),
        ("seat_kinds", c_uint8 * 4),
        ("rotate_seats", c_uint8),
        ("record_calib", c_uint8),
        ("num_games", c_uint32),
        ("max_parallel", c_uint32),
        ("model_sims", c_uint32),
        ("max_considered", c_uint32),
        ("c_visit", c_float),
        ("c_scale", c_float),
        ("gumbel_scale", c_float),
        ("seed", c_uint64),
        ("encoder_version", c_uint8),
        ("_pad", c_uint8 * 7),
    ]

    def __init__(
        self,
        player_count: int = 4,
        seat_kinds: Sequence[int] = (0, 1, 1, 1),
        rotate_seats: bool = True,
        record_calib: bool = True,
        num_games: int = 200,
        max_parallel: int = 64,
        model_sims: int = 128,
        max_considered: int = 16,
        c_visit: float = 50.0,
        c_scale: float = 0.1,
        gumbel_scale: float = 0.0,
        seed: int = 12345,
        encoder_version: int = ENCODER_VERSION_V1,
    ) -> None:
        sk = list(seat_kinds)
        if len(sk) < 4:
            sk = sk + [int(BotKind.STRONG_RULE)] * (4 - len(sk))
        kinds_arr = (c_uint8 * 4)(*[int(x) for x in sk[:4]])
        super().__init__(
            player_count=player_count,
            seat_kinds=kinds_arr,
            rotate_seats=1 if rotate_seats else 0,
            record_calib=1 if record_calib else 0,
            num_games=num_games,
            max_parallel=max_parallel,
            model_sims=model_sims,
            max_considered=max_considered,
            c_visit=c_visit,
            c_scale=c_scale,
            gumbel_scale=gumbel_scale,
            seed=seed,
            encoder_version=parse_encoder_version(encoder_version),
            _pad=(c_uint8 * 7)(0, 0, 0, 0, 0, 0, 0),
        )


class CustomStateInput(Structure):
    _fields_ = [
        ("player_count", c_uint8),
        ("turn", c_uint8),
        ("phase", c_uint8),
        ("endgame_triggered", c_uint8),
        ("round", c_uint16),
        ("encoder_version", c_uint8),
        ("bank", c_uint8 * 6),
        ("market_ids", c_uint8 * 12),
        ("deck_lens", c_uint8 * 3),
        ("noble_ids", c_uint8 * 5),
        ("noble_claimed", ctypes.c_int8 * 5),
        ("players_chips", (c_uint8 * 6) * 4),
        ("players_bonus", (c_uint8 * 5) * 4),
        ("players_score", c_uint16 * 4),
        ("players_bought", c_uint16 * 4),
        ("players_honors", c_uint8 * 4),
        ("players_reserve_len", c_uint8 * 4),
        ("players_reserve_ids", (c_uint8 * 3) * 4),
        ("players_reserve_blind", (c_uint8 * 3) * 4),
        ("players_reserve_tiers", (c_uint8 * 3) * 4),
        ("players_last_action_kind", c_uint8 * 4),
        ("players_last_take_vec", (c_uint8 * 5) * 4),
        ("players_bought_mask_lo", c_uint64 * 4),
        ("players_bought_mask_hi", c_uint64 * 4),
    ]


class SeatMetrics(Structure):
    _fields_ = [
        ("wins", c_double),
        ("games", c_uint64),
        ("total_score", c_double),
        ("tier1_buys", c_uint64),
        ("tier2_buys", c_uint64),
        ("tier3_buys", c_uint64),
        ("reserves", c_uint64),
        ("blind_reserves", c_uint64),
        ("nobles", c_uint64),
        ("total_actions", c_uint64),
    ]


class ArenaSummary(Structure):
    _fields_ = [
        ("player_count", c_uint8),
        ("_pad", c_uint8 * 7),
        ("games_completed", c_uint64),
        ("total_rounds_sum", c_double),
        ("seats", SeatMetrics * 4),
    ]


class CalibSample(Structure):
    _fields_ = [
        ("pred_win_prob", c_float),
        ("actual_win", c_float),
        ("round", c_uint16),
        ("self_score", c_uint16),
        ("opp_max_score", c_uint16),
        ("player_count", c_uint8),
        ("role_idx", c_uint8),
    ]


CALIB_SAMPLE_DTYPE = np.dtype(
    {
        "names": [
            "pred_win_prob",
            "actual_win",
            "round",
            "self_score",
            "opp_max_score",
            "player_count",
            "role_idx",
        ],
        "formats": [
            np.float32,
            np.float32,
            np.uint16,
            np.uint16,
            np.uint16,
            np.uint8,
            np.uint8,
        ],
        "offsets": [0, 4, 8, 10, 12, 14, 15],
        "itemsize": 16,
    },
    align=True,
)
assert ctypes.sizeof(CalibSample) == CALIB_SAMPLE_DTYPE.itemsize == 16


def _platform_lib_names() -> Tuple[str, ...]:
    sys_name = platform.system().lower()
    if "windows" in sys_name:
        return ("splendor_az.dll",)
    if "darwin" in sys_name:
        return ("libsplendor_az.dylib",)
    return ("libsplendor_az.so",)


def find_library(explicit_path: Optional[str | os.PathLike[str]] = None) -> Path:
    """Locate compiled Rust shared library across Windows, Linux, and macOS."""
    if explicit_path is not None:
        p = Path(explicit_path).expanduser().resolve()
        if p.is_file():
            return p
        raise FileNotFoundError(f"Specified splendor_az library not found: {p}")

    env_path = os.environ.get("SPLENDOR_AZ_LIB")
    if env_path:
        p = Path(env_path).expanduser().resolve()
        if p.is_file():
            return p
        raise FileNotFoundError(f"SPLENDOR_AZ_LIB does not exist: {p}")

    here = Path(__file__).resolve().parent
    rust_dir = here.parent / "rust"
    candidates = []
    for name in _platform_lib_names():
        candidates.extend(
            [
                rust_dir / "target" / "release" / name,
                rust_dir / "target" / "debug" / name,
                here / name,
                Path.cwd() / name,
                Path.cwd() / "training" / "splendor-az" / "rust" / "target" / "release" / name,
            ]
        )
    for cand in candidates:
        if cand.is_file():
            return cand.resolve()

    searched = "\n  - ".join(str(c) for c in candidates)
    raise FileNotFoundError(
        f"Could not find compiled Rust library ({', '.join(_platform_lib_names())}).\n"
        f"Build it first with:\n  cd {rust_dir} && cargo build --release\n"
        f"Searched:\n  - {searched}"
    )


def _as_f32_c(arr: np.ndarray, expected_tail: Tuple[int, ...]) -> np.ndarray:
    out = np.ascontiguousarray(arr, dtype=np.float32)
    if out.ndim != 1 + len(expected_tail) or out.shape[1:] != expected_tail:
        raise ValueError(f"Expected shape (N, {expected_tail}), got {out.shape}")
    return out


def parse_arena_summary(summary: ArenaSummary) -> Dict[str, object]:
    """Convert `ArenaSummary` into an ergonomic Python dict with derived ratios."""
    pc = int(summary.player_count)
    games_total = int(summary.games_completed)
    avg_rounds = float(summary.total_rounds_sum) / max(games_total, 1)
    seats_out = []
    for role in range(pc):
        s = summary.seats[role]
        g = max(int(s.games), 1)
        t1 = int(s.tier1_buys)
        t2 = int(s.tier2_buys)
        t3 = int(s.tier3_buys)
        total_buys = t1 + t2 + t3
        total_acts = max(int(s.total_actions), 1)
        seats_out.append(
            {
                "role": role,
                "games": int(s.games),
                "wins": float(s.wins),
                "win_rate": float(s.wins) / g,
                "avg_score": float(s.total_score) / g,
                "tier1_buys": t1,
                "tier2_buys": t2,
                "tier3_buys": t3,
                "tier1_ratio": t1 / max(total_buys, 1),
                "tier2_ratio": t2 / max(total_buys, 1),
                "tier3_ratio": t3 / max(total_buys, 1),
                "reserves": int(s.reserves),
                "blind_reserves": int(s.blind_reserves),
                "reserve_rate": int(s.reserves) / total_acts,
                "nobles": int(s.nobles),
                "total_actions": int(s.total_actions),
            }
        )
    return {
        "player_count": pc,
        "games_completed": games_total,
        "avg_rounds": avg_rounds,
        "seats": seats_out,
    }


class SelfPlaySession:
    """Managed handle to a Rust `SelfPlayManager` with pre-allocated NumPy buffers."""

    def __init__(self, bridge: "SplendorBridge", cfg: Optional[SelfPlayConfig] = None) -> None:
        self._bridge = bridge
        self._lib = bridge.lib
        self.cfg = cfg if cfg is not None else SelfPlayConfig()
        self._handle = self._lib.splendor_selfplay_create(ctypes.byref(self.cfg))
        if not self._handle:
            raise RuntimeError("splendor_selfplay_create returned NULL")

        cap = max(int(self.cfg.num_envs), 1)
        self._leaf_cap = cap
        self._leaf_obs = np.empty((cap, OBS_TOKENS, OBS_DIM), dtype=np.float32)
        self._leaf_tm = np.empty((cap, OBS_TOKENS), dtype=np.float32)
        self._leaf_lm = np.empty((cap, ACTION_SIZE), dtype=np.uint8)
        self._leaf_env_ids = np.empty((cap,), dtype=np.uint32)
        self._leaf_root_seats = np.empty((cap,), dtype=np.uint8)

        self._pop_cap = 0
        self._pop_obs: Optional[np.ndarray] = None
        self._pop_tm: Optional[np.ndarray] = None
        self._pop_lm: Optional[np.ndarray] = None
        self._pop_pol: Optional[np.ndarray] = None
        self._pop_meta: Optional[np.ndarray] = None
        self._ensure_pop_buffers(4096)

    def _ensure_open(self) -> None:
        if not self._handle:
            raise RuntimeError("SelfPlaySession is already closed")

    def _ensure_pop_buffers(self, cap: int) -> None:
        if cap <= self._pop_cap:
            return
        self._pop_cap = cap
        self._pop_obs = np.empty((cap, OBS_TOKENS, OBS_DIM), dtype=np.float32)
        self._pop_tm = np.empty((cap, OBS_TOKENS), dtype=np.float32)
        self._pop_lm = np.empty((cap, ACTION_SIZE), dtype=np.uint8)
        self._pop_pol = np.empty((cap, ACTION_SIZE), dtype=np.float32)
        self._pop_meta = np.empty((cap,), dtype=SAMPLE_META_DTYPE)

    def collect_leaves(
        self, max_batch: Optional[int] = None
    ) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
        """Collect up to `max_batch` pending MCTS leaf evaluations (views into internal buffers)."""
        self._ensure_open()
        batch = self._leaf_cap if max_batch is None else min(int(max_batch), self._leaf_cap)
        if batch <= 0:
            return self._leaf_obs[:0], self._leaf_tm[:0], self._leaf_lm[:0]
        n = int(
            self._lib.splendor_selfplay_collect_leaves(
                self._handle,
                self._leaf_obs.ctypes.data_as(POINTER(c_float)),
                self._leaf_tm.ctypes.data_as(POINTER(c_float)),
                self._leaf_lm.ctypes.data_as(POINTER(c_uint8)),
                c_size_t(batch),
            )
        )
        return self._leaf_obs[:n], self._leaf_tm[:n], self._leaf_lm[:n]

    def collect_leaves_ex(
        self, max_batch: Optional[int] = None
    ) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        """Collect pending leaves along with `(env_ids, root_seats)` for PFSP routing."""
        self._ensure_open()
        batch = self._leaf_cap if max_batch is None else min(int(max_batch), self._leaf_cap)
        if batch <= 0:
            return (
                self._leaf_obs[:0],
                self._leaf_tm[:0],
                self._leaf_lm[:0],
                self._leaf_env_ids[:0],
                self._leaf_root_seats[:0],
            )
        n = int(
            self._lib.splendor_selfplay_collect_leaves_ex(
                self._handle,
                self._leaf_obs.ctypes.data_as(POINTER(c_float)),
                self._leaf_tm.ctypes.data_as(POINTER(c_float)),
                self._leaf_lm.ctypes.data_as(POINTER(c_uint8)),
                self._leaf_env_ids.ctypes.data_as(POINTER(c_uint32)),
                self._leaf_root_seats.ctypes.data_as(POINTER(c_uint8)),
                c_size_t(batch),
            )
        )
        return (
            self._leaf_obs[:n],
            self._leaf_tm[:n],
            self._leaf_lm[:n],
            self._leaf_env_ids[:n],
            self._leaf_root_seats[:n],
        )

    def apply_evals(self, policy_logits: np.ndarray, values: np.ndarray) -> None:
        """Feed NN `policy_logits (N, 72)` and relative `values (N, 4)` probabilities back to MCTS."""
        self._ensure_open()
        p_arr = _as_f32_c(policy_logits, (ACTION_SIZE,))
        v_arr = _as_f32_c(values, (4,))
        if p_arr.shape[0] != v_arr.shape[0]:
            raise ValueError(f"Batch mismatch: policy {p_arr.shape[0]} vs values {v_arr.shape[0]}")
        n = p_arr.shape[0]
        rc = int(
            self._lib.splendor_selfplay_apply_evals(
                self._handle,
                p_arr.ctypes.data_as(POINTER(c_float)),
                v_arr.ctypes.data_as(POINTER(c_float)),
                c_size_t(n),
            )
        )
        if rc != 0:
            raise RuntimeError(f"splendor_selfplay_apply_evals failed with code {rc}")

    def pending_samples(self) -> int:
        self._ensure_open()
        return int(self._lib.splendor_selfplay_pending_samples(self._handle))

    def pop_samples(
        self, max_samples: int = 4096
    ) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        """Pop up to `max_samples` completed training samples as owned NumPy arrays."""
        self._ensure_open()
        cap = max(int(max_samples), 1)
        self._ensure_pop_buffers(cap)
        assert self._pop_obs is not None
        assert self._pop_tm is not None
        assert self._pop_lm is not None
        assert self._pop_pol is not None
        assert self._pop_meta is not None
        n = int(
            self._lib.splendor_selfplay_pop_samples(
                self._handle,
                self._pop_obs.ctypes.data_as(POINTER(c_float)),
                self._pop_tm.ctypes.data_as(POINTER(c_float)),
                self._pop_lm.ctypes.data_as(POINTER(c_uint8)),
                self._pop_pol.ctypes.data_as(POINTER(c_float)),
                self._pop_meta.ctypes.data_as(POINTER(SampleMeta)),
                c_size_t(cap),
            )
        )
        return (
            self._pop_obs[:n].copy(),
            self._pop_tm[:n].copy(),
            self._pop_lm[:n].copy(),
            self._pop_pol[:n].copy(),
            self._pop_meta[:n].copy(),
        )

    def stats(self) -> SelfPlayStats:
        self._ensure_open()
        out = SelfPlayStats()
        self._lib.splendor_selfplay_stats(self._handle, ctypes.byref(out))
        return out

    def close(self) -> None:
        handle = getattr(self, "_handle", None)
        if handle:
            self._handle = None
            lib = getattr(self, "_lib", None)
            if lib is not None:
                lib.splendor_selfplay_free(handle)

    def __enter__(self) -> "SelfPlaySession":
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:
        self.close()

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass


class ArenaSession:
    """Managed handle to a Rust `ArenaManager` with seat rotation & calibration output."""

    def __init__(self, bridge: "SplendorBridge", cfg: Optional[ArenaConfig] = None) -> None:
        self._bridge = bridge
        self._lib = bridge.lib
        self.cfg = cfg if cfg is not None else ArenaConfig()
        self._handle = self._lib.splendor_arena_create(ctypes.byref(self.cfg))
        if not self._handle:
            raise RuntimeError("splendor_arena_create returned NULL")

        cap = max(min(int(self.cfg.max_parallel), max(int(self.cfg.num_games), 1)), 1)
        self._leaf_cap = cap
        self._leaf_obs = np.empty((cap, OBS_TOKENS, OBS_DIM), dtype=np.float32)
        self._leaf_tm = np.empty((cap, OBS_TOKENS), dtype=np.float32)
        self._leaf_lm = np.empty((cap, ACTION_SIZE), dtype=np.uint8)
        self._leaf_roles = np.empty((cap,), dtype=np.uint8)

    def _ensure_open(self) -> None:
        if not self._handle:
            raise RuntimeError("ArenaSession is already closed")

    def collect_leaves(
        self, max_batch: Optional[int] = None
    ) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
        self._ensure_open()
        batch = self._leaf_cap if max_batch is None else min(int(max_batch), self._leaf_cap)
        if batch <= 0:
            return self._leaf_obs[:0], self._leaf_tm[:0], self._leaf_lm[:0]
        n = int(
            self._lib.splendor_arena_collect_leaves(
                self._handle,
                self._leaf_obs.ctypes.data_as(POINTER(c_float)),
                self._leaf_tm.ctypes.data_as(POINTER(c_float)),
                self._leaf_lm.ctypes.data_as(POINTER(c_uint8)),
                c_size_t(batch),
            )
        )
        return self._leaf_obs[:n], self._leaf_tm[:n], self._leaf_lm[:n]

    def collect_leaves_ex(
        self, max_batch: Optional[int] = None
    ) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        """Collect leaves plus logical `roles (N,)` for multi-checkpoint arena matches."""
        self._ensure_open()
        batch = self._leaf_cap if max_batch is None else min(int(max_batch), self._leaf_cap)
        if batch <= 0:
            return self._leaf_obs[:0], self._leaf_tm[:0], self._leaf_lm[:0], self._leaf_roles[:0]
        n = int(
            self._lib.splendor_arena_collect_leaves_ex(
                self._handle,
                self._leaf_obs.ctypes.data_as(POINTER(c_float)),
                self._leaf_tm.ctypes.data_as(POINTER(c_float)),
                self._leaf_lm.ctypes.data_as(POINTER(c_uint8)),
                self._leaf_roles.ctypes.data_as(POINTER(c_uint8)),
                c_size_t(batch),
            )
        )
        return self._leaf_obs[:n], self._leaf_tm[:n], self._leaf_lm[:n], self._leaf_roles[:n]

    def apply_evals(self, policy_logits: np.ndarray, values: np.ndarray) -> None:
        self._ensure_open()
        p_arr = _as_f32_c(policy_logits, (ACTION_SIZE,))
        v_arr = _as_f32_c(values, (4,))
        if p_arr.shape[0] != v_arr.shape[0]:
            raise ValueError(f"Batch mismatch: policy {p_arr.shape[0]} vs values {v_arr.shape[0]}")
        n = p_arr.shape[0]
        rc = int(
            self._lib.splendor_arena_apply_evals(
                self._handle,
                p_arr.ctypes.data_as(POINTER(c_float)),
                v_arr.ctypes.data_as(POINTER(c_float)),
                c_size_t(n),
            )
        )
        if rc != 0:
            raise RuntimeError(f"splendor_arena_apply_evals failed with code {rc}")

    def is_done(self) -> bool:
        self._ensure_open()
        return bool(self._lib.splendor_arena_is_done(self._handle))

    def raw_summary(self) -> ArenaSummary:
        self._ensure_open()
        out = ArenaSummary()
        self._lib.splendor_arena_get_summary(self._handle, ctypes.byref(out))
        return out

    def summary(self) -> Dict[str, object]:
        return parse_arena_summary(self.raw_summary())

    def pop_calib(self, max_samples: int = 8192) -> np.ndarray:
        self._ensure_open()
        cap = max(int(max_samples), 1)
        buf = np.empty((cap,), dtype=CALIB_SAMPLE_DTYPE)
        n = int(
            self._lib.splendor_arena_pop_calib(
                self._handle,
                buf.ctypes.data_as(POINTER(CalibSample)),
                c_size_t(cap),
            )
        )
        return buf[:n].copy()

    def drain_calib(self, chunk_size: int = 8192) -> np.ndarray:
        chunks = []
        while True:
            part = self.pop_calib(chunk_size)
            if len(part) == 0:
                break
            chunks.append(part)
        if not chunks:
            return np.empty((0,), dtype=CALIB_SAMPLE_DTYPE)
        return np.concatenate(chunks, axis=0)

    def close(self) -> None:
        handle = getattr(self, "_handle", None)
        if handle:
            self._handle = None
            lib = getattr(self, "_lib", None)
            if lib is not None:
                lib.splendor_arena_free(handle)

    def __enter__(self) -> "ArenaSession":
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:
        self.close()

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass


class SplendorBridge:
    """High-level wrapper over the Rust `splendor_az` C-ABI."""

    def __init__(self, lib_path: Optional[str | os.PathLike[str]] = None) -> None:
        self.lib_path = find_library(lib_path)
        self.lib = ctypes.CDLL(str(self.lib_path))
        self._bind_symbols()

        abi = int(self.lib.splendor_abi_version())
        if abi != ABI_VERSION:
            raise RuntimeError(f"ABI version mismatch: expected {ABI_VERSION}, got {abi}")

        consts = SplendorConstants()
        self.lib.splendor_get_constants(ctypes.byref(consts))
        if (
            consts.obs_tokens != OBS_TOKENS
            or consts.obs_dim != OBS_DIM
            or consts.action_size != ACTION_SIZE
            or consts.num_perms != NUM_PERMS
            or consts.max_players != MAX_PLAYERS
        ):
            raise RuntimeError(f"Constants mismatch from Rust: {consts}")
        self.constants = consts

        table = np.empty((NUM_PERMS, ACTION_SIZE), dtype=np.uint8)
        self.lib.splendor_get_action_perm_table(table.ctypes.data_as(POINTER(c_uint8)))
        self.action_perm = table  # action_perm[p, old_a] = new_a

        inv_table = np.empty_like(table)
        arange_a = np.arange(ACTION_SIZE, dtype=np.uint8)
        for p in range(NUM_PERMS):
            inv_table[p, table[p]] = arange_a
        self.inv_action_perm = inv_table  # inv_action_perm[p, new_a] = old_a

    def _bind_symbols(self) -> None:
        L = self.lib

        L.splendor_abi_version.argtypes = []
        L.splendor_abi_version.restype = c_uint32

        L.splendor_get_constants.argtypes = [POINTER(SplendorConstants)]
        L.splendor_get_constants.restype = None

        L.splendor_get_action_perm_table.argtypes = [POINTER(c_uint8)]
        L.splendor_get_action_perm_table.restype = None

        L.splendor_permute_obs_batch.argtypes = [POINTER(c_float), c_size_t, POINTER(c_uint8)]
        L.splendor_permute_obs_batch.restype = None

        L.splendor_selfplay_create.argtypes = [POINTER(SelfPlayConfig)]
        L.splendor_selfplay_create.restype = c_void_p

        L.splendor_selfplay_free.argtypes = [c_void_p]
        L.splendor_selfplay_free.restype = None

        L.splendor_selfplay_collect_leaves.argtypes = [
            c_void_p,
            POINTER(c_float),
            POINTER(c_float),
            POINTER(c_uint8),
            c_size_t,
        ]
        L.splendor_selfplay_collect_leaves.restype = c_size_t

        L.splendor_selfplay_collect_leaves_ex.argtypes = [
            c_void_p,
            POINTER(c_float),
            POINTER(c_float),
            POINTER(c_uint8),
            POINTER(c_uint32),
            POINTER(c_uint8),
            c_size_t,
        ]
        L.splendor_selfplay_collect_leaves_ex.restype = c_size_t

        L.splendor_selfplay_apply_evals.argtypes = [
            c_void_p,
            POINTER(c_float),
            POINTER(c_float),
            c_size_t,
        ]
        L.splendor_selfplay_apply_evals.restype = c_int32

        L.splendor_selfplay_pending_samples.argtypes = [c_void_p]
        L.splendor_selfplay_pending_samples.restype = c_size_t

        L.splendor_selfplay_pop_samples.argtypes = [
            c_void_p,
            POINTER(c_float),
            POINTER(c_float),
            POINTER(c_uint8),
            POINTER(c_float),
            POINTER(SampleMeta),
            c_size_t,
        ]
        L.splendor_selfplay_pop_samples.restype = c_size_t

        L.splendor_selfplay_stats.argtypes = [c_void_p, POINTER(SelfPlayStats)]
        L.splendor_selfplay_stats.restype = None

        L.splendor_arena_create.argtypes = [POINTER(ArenaConfig)]
        L.splendor_arena_create.restype = c_void_p

        L.splendor_arena_free.argtypes = [c_void_p]
        L.splendor_arena_free.restype = None

        L.splendor_arena_collect_leaves.argtypes = [
            c_void_p,
            POINTER(c_float),
            POINTER(c_float),
            POINTER(c_uint8),
            c_size_t,
        ]
        L.splendor_arena_collect_leaves.restype = c_size_t

        L.splendor_arena_collect_leaves_ex.argtypes = [
            c_void_p,
            POINTER(c_float),
            POINTER(c_float),
            POINTER(c_uint8),
            POINTER(c_uint8),
            c_size_t,
        ]
        L.splendor_arena_collect_leaves_ex.restype = c_size_t

        L.splendor_arena_apply_evals.argtypes = [
            c_void_p,
            POINTER(c_float),
            POINTER(c_float),
            c_size_t,
        ]
        L.splendor_arena_apply_evals.restype = c_int32

        L.splendor_arena_is_done.argtypes = [c_void_p]
        L.splendor_arena_is_done.restype = c_uint8

        L.splendor_arena_get_summary.argtypes = [c_void_p, POINTER(ArenaSummary)]
        L.splendor_arena_get_summary.restype = None

        L.splendor_arena_pop_calib.argtypes = [c_void_p, POINTER(CalibSample), c_size_t]
        L.splendor_arena_pop_calib.restype = c_size_t

        L.splendor_bench_bots.argtypes = [
            c_uint8,
            POINTER(c_uint8),
            c_uint32,
            c_uint64,
            c_uint8,
            POINTER(ArenaSummary),
        ]
        L.splendor_bench_bots.restype = c_int32

        L.splendor_encode_custom_state.argtypes = [
            POINTER(CustomStateInput),
            POINTER(c_float),
            POINTER(c_float),
            POINTER(c_uint8),
        ]
        L.splendor_encode_custom_state.restype = c_int32

    def permute_obs_batch(self, obs: np.ndarray, perm_ids: np.ndarray) -> np.ndarray:
        """Apply S_5 color permutations to `obs (B, 34, 32)` in-place via Rust C-ABI."""
        if obs.ndim != 3 or obs.shape[1:] != (OBS_TOKENS, OBS_DIM):
            raise ValueError(f"Expected obs shape (B, {OBS_TOKENS}, {OBS_DIM}), got {obs.shape}")
        if not obs.flags["C_CONTIGUOUS"] or obs.dtype != np.float32:
            obs = np.ascontiguousarray(obs, dtype=np.float32)
        pids = np.ascontiguousarray(perm_ids, dtype=np.uint8)
        if pids.shape != (obs.shape[0],):
            raise ValueError(f"perm_ids shape {pids.shape} != ({obs.shape[0]},)")
        if obs.shape[0] > 0:
            self.lib.splendor_permute_obs_batch(
                obs.ctypes.data_as(POINTER(c_float)),
                c_size_t(obs.shape[0]),
                pids.ctypes.data_as(POINTER(c_uint8)),
            )
        return obs

    def permute_policy_batch(self, policies: np.ndarray, perm_ids: np.ndarray) -> np.ndarray:
        """Permute `(B, 72)` policies or logits under `perm_ids` using `inv_action_perm`."""
        pids = np.asarray(perm_ids, dtype=np.int64) % NUM_PERMS
        idx = self.inv_action_perm[pids]
        return np.take_along_axis(policies, idx, axis=1)

    def permute_legal_mask_batch(self, legal_masks: np.ndarray, perm_ids: np.ndarray) -> np.ndarray:
        """Permute `(B, 72)` binary legal masks under `perm_ids`."""
        pids = np.asarray(perm_ids, dtype=np.int64) % NUM_PERMS
        idx = self.inv_action_perm[pids]
        return np.take_along_axis(legal_masks, idx, axis=1)

    def permute_batch(
        self,
        obs: np.ndarray,
        legal_mask: np.ndarray,
        policy: np.ndarray,
        perm_ids: np.ndarray,
    ) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
        """Consistently permute `(obs, legal_mask, policy)` in 120-way color symmetry."""
        obs_out = self.permute_obs_batch(obs.copy(), perm_ids)
        lm_out = self.permute_legal_mask_batch(legal_mask, perm_ids)
        pol_out = self.permute_policy_batch(policy, perm_ids)
        return obs_out, lm_out, pol_out

    def bench_bots(
        self,
        player_count: int = 4,
        seat_kinds: Sequence[int] = (1, 2, 3, 3),
        num_games: int = 200,
        seed: int = 12345,
        rotate_seats: bool = True,
    ) -> Dict[str, object]:
        sk = list(seat_kinds)
        if len(sk) < 4:
            sk = sk + [int(BotKind.STRONG_RULE)] * (4 - len(sk))
        kinds_arr = (c_uint8 * 4)(*[int(x) for x in sk[:4]])
        out = ArenaSummary()
        rc = int(
            self.lib.splendor_bench_bots(
                c_uint8(player_count),
                kinds_arr,
                c_uint32(num_games),
                c_uint64(seed),
                c_uint8(1 if rotate_seats else 0),
                ctypes.byref(out),
            )
        )
        if rc != 0:
            raise RuntimeError(f"splendor_bench_bots failed with code {rc}")
        return parse_arena_summary(out)

    def create_selfplay(self, cfg: Optional[SelfPlayConfig] = None) -> SelfPlaySession:
        return SelfPlaySession(self, cfg)

    def create_arena(self, cfg: Optional[ArenaConfig] = None) -> ArenaSession:
        return ArenaSession(self, cfg)

    def encode_custom_state(
        self, state_dict: Dict[str, object], encoder_version: object = ENCODER_VERSION_V15
    ) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
        """
        Validate a custom puzzle/test game state via the real Rust catalog & rules engine
        and return `(obs[34, 32], token_mask[34], legal_mask[72])`.
        Raises `ValueError` if any game-state invariant fails.
        """
        pc = int(state_dict["player_count"])
        phase_raw = state_dict.get("phase", 0)
        if isinstance(phase_raw, str):
            phase_map = {"act": 0, "return": 1, "goal": 2}
            phase = phase_map[phase_raw.lower()]
        else:
            phase = int(phase_raw)

        inp = CustomStateInput()
        inp.player_count = pc
        inp.turn = int(state_dict.get("turn", 0))
        inp.phase = phase
        inp.endgame_triggered = 1 if state_dict.get("endgame_triggered", False) else 0
        inp.round = int(state_dict.get("round", 1))
        inp.encoder_version = parse_encoder_version(encoder_version)

        bank = list(state_dict["bank"])
        for c in range(6):
            inp.bank[c] = int(bank[c])

        mkt = list(state_dict["market_ids"])
        for i in range(12):
            v = mkt[i]
            inp.market_ids[i] = 255 if v is None else int(v)

        dl = list(state_dict.get("deck_lens", [36, 26, 16]))
        for t in range(3):
            inp.deck_lens[t] = int(dl[t])

        nobles = list(state_dict.get("noble_ids", []))
        nob_claimed = list(state_dict.get("noble_claimed", [-1] * 5))
        for i in range(5):
            inp.noble_ids[i] = 255 if i >= len(nobles) or nobles[i] is None else int(nobles[i])
            inp.noble_claimed[i] = -1 if i >= len(nob_claimed) else int(nob_claimed[i])

        players = list(state_dict["players"])
        if len(players) != pc:
            raise ValueError(f"Expected {pc} players, got {len(players)}")
        for p in range(4):
            inp.players_reserve_len[p] = 0
            inp.players_last_action_kind[p] = 0
            inp.players_bought_mask_lo[p] = 0
            inp.players_bought_mask_hi[p] = 0
            for r in range(3):
                inp.players_reserve_ids[p][r] = 255
                inp.players_reserve_blind[p][r] = 0
                inp.players_reserve_tiers[p][r] = 0
            if p >= len(players):
                continue
            pl = players[p]
            chips = list(pl["chips"])
            bonus = list(pl["bonus"])
            for c in range(6):
                inp.players_chips[p][c] = int(chips[c])
            for c in range(5):
                inp.players_bonus[p][c] = int(bonus[c])
            inp.players_score[p] = int(pl.get("score", 0))
            bought_cards = list(pl.get("bought_cards", []))
            bmask = 0
            for raw_cid in bought_cards:
                cid = int(raw_cid)
                if cid < 0 or cid >= 90:
                    raise ValueError(f"Player {p} has invalid bought card id: {cid}")
                bit = 1 << cid
                if bmask & bit:
                    raise ValueError(f"Player {p} has duplicate bought card id: {cid}")
                bmask |= bit
            inp.players_bought_mask_lo[p] = bmask & 0xFFFFFFFFFFFFFFFF
            inp.players_bought_mask_hi[p] = (bmask >> 64) & 0xFFFFFFFFFFFFFFFF
            inp.players_bought[p] = int(pl.get("bought", len(bought_cards)))
            inp.players_honors[p] = int(pl.get("honors_count", 0))
            reserves = list(pl.get("reserves", []))
            if len(reserves) > 3:
                raise ValueError(f"Player {p} has {len(reserves)} reserves (max 3)")
            inp.players_reserve_len[p] = len(reserves)
            for r, r_item in enumerate(reserves):
                if isinstance(r_item, dict):
                    cid = r_item.get("id")
                    inp.players_reserve_ids[p][r] = 255 if cid is None else int(cid)
                    inp.players_reserve_blind[p][r] = 1 if r_item.get("blind", False) else 0
                    inp.players_reserve_tiers[p][r] = int(r_item.get("tier", 0))
                else:
                    inp.players_reserve_ids[p][r] = int(r_item)
                    inp.players_reserve_blind[p][r] = 0
                    inp.players_reserve_tiers[p][r] = 0
            inp.players_last_action_kind[p] = int(pl.get("last_action_kind", 0))
            ltv = list(pl.get("last_take_vec", [0, 0, 0, 0, 0]))
            for c in range(5):
                inp.players_last_take_vec[p][c] = int(ltv[c])

        obs = np.empty((OBS_TOKENS, OBS_DIM), dtype=np.float32)
        tm = np.empty((OBS_TOKENS,), dtype=np.float32)
        lm = np.empty((ACTION_SIZE,), dtype=np.uint8)
        rc = int(
            self.lib.splendor_encode_custom_state(
                ctypes.byref(inp),
                obs.ctypes.data_as(POINTER(c_float)),
                tm.ctypes.data_as(POINTER(c_float)),
                lm.ctypes.data_as(POINTER(c_uint8)),
            )
        )
        if rc != 0:
            raise ValueError(f"Rust rejected custom state with error code {rc}")
        return obs, tm, lm

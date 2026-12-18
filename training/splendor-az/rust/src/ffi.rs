//! Zero-copy C-ABI exports for Python `ctypes` + `numpy`.

use core::slice;

use crate::arena::{ArenaConfig, ArenaManager, ArenaSummary, CalibSample};
use crate::bots::BotKind;
use crate::rules::MAX_PLAYERS;
use crate::selfplay::{SampleMeta, SelfPlayConfig, SelfPlayManager, SelfPlayStats};
use crate::symmetry::{
    permute_obs_in_place, ACTION_PERM_120, ACTION_SIZE, NUM_PERMS, OBS_DIM, OBS_TOKENS,
};

pub const SPLENDOR_ABI_VERSION: u32 = 1;

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct SplendorConstants {
    pub abi_version: u32,
    pub obs_tokens: u32,
    pub obs_dim: u32,
    pub action_size: u32,
    pub num_perms: u32,
    pub max_players: u32,
}

pub struct SelfPlayHandle(SelfPlayManager);
pub struct ArenaHandle(ArenaManager);

#[no_mangle]
pub extern "C" fn splendor_abi_version() -> u32 {
    SPLENDOR_ABI_VERSION
}

#[no_mangle]
pub unsafe extern "C" fn splendor_get_constants(out: *mut SplendorConstants) {
    if out.is_null() {
        return;
    }
    *out = SplendorConstants {
        abi_version: SPLENDOR_ABI_VERSION,
        obs_tokens: OBS_TOKENS as u32,
        obs_dim: OBS_DIM as u32,
        action_size: ACTION_SIZE as u32,
        num_perms: NUM_PERMS as u32,
        max_players: MAX_PLAYERS as u32,
    };
}

#[no_mangle]
pub unsafe extern "C" fn splendor_get_action_perm_table(out_120x72: *mut u8) {
    if out_120x72.is_null() {
        return;
    }
    let dst = slice::from_raw_parts_mut(out_120x72, NUM_PERMS * ACTION_SIZE);
    for p in 0..NUM_PERMS {
        let row = &ACTION_PERM_120[p];
        dst[p * ACTION_SIZE..(p + 1) * ACTION_SIZE].copy_from_slice(row);
    }
}

#[no_mangle]
pub unsafe extern "C" fn splendor_permute_obs_batch(
    obs: *mut f32,
    count: usize,
    perm_ids: *const u8,
) {
    if obs.is_null() || perm_ids.is_null() || count == 0 {
        return;
    }
    let stride = OBS_TOKENS * OBS_DIM;
    let obs_slice = slice::from_raw_parts_mut(obs, count * stride);
    let perms = slice::from_raw_parts(perm_ids, count);
    for i in 0..count {
        let pid = (perms[i] as usize) % NUM_PERMS;
        permute_obs_in_place(&mut obs_slice[i * stride..(i + 1) * stride], pid);
    }
}

// ============================================================================
// SelfPlay C-ABI
// ============================================================================

#[no_mangle]
pub unsafe extern "C" fn splendor_selfplay_create(cfg: *const SelfPlayConfig) -> *mut SelfPlayHandle {
    let config = if cfg.is_null() {
        SelfPlayConfig::default()
    } else {
        *cfg
    };
    Box::into_raw(Box::new(SelfPlayHandle(SelfPlayManager::new(config))))
}

#[no_mangle]
pub unsafe extern "C" fn splendor_selfplay_free(handle: *mut SelfPlayHandle) {
    if !handle.is_null() {
        drop(Box::from_raw(handle));
    }
}

#[no_mangle]
pub unsafe extern "C" fn splendor_selfplay_collect_leaves(
    handle: *mut SelfPlayHandle,
    out_obs: *mut f32,
    out_token_mask: *mut f32,
    out_legal_mask: *mut u8,
    max_batch: usize,
) -> usize {
    if handle.is_null() || out_obs.is_null() || out_token_mask.is_null() || out_legal_mask.is_null() || max_batch == 0 {
        return 0;
    }
    let mgr = &mut (*handle).0;
    let obs = slice::from_raw_parts_mut(out_obs, max_batch * OBS_TOKENS * OBS_DIM);
    let tm = slice::from_raw_parts_mut(out_token_mask, max_batch * OBS_TOKENS);
    let lm = slice::from_raw_parts_mut(out_legal_mask, max_batch * ACTION_SIZE);
    mgr.collect_leaves(obs, tm, lm, max_batch)
}

#[no_mangle]
pub unsafe extern "C" fn splendor_selfplay_collect_leaves_ex(
    handle: *mut SelfPlayHandle,
    out_obs: *mut f32,
    out_token_mask: *mut f32,
    out_legal_mask: *mut u8,
    out_env_ids: *mut u32,
    out_root_seats: *mut u8,
    max_batch: usize,
) -> usize {
    if handle.is_null()
        || out_obs.is_null()
        || out_token_mask.is_null()
        || out_legal_mask.is_null()
        || out_env_ids.is_null()
        || out_root_seats.is_null()
        || max_batch == 0
    {
        return 0;
    }
    let mgr = &mut (*handle).0;
    let obs = slice::from_raw_parts_mut(out_obs, max_batch * OBS_TOKENS * OBS_DIM);
    let tm = slice::from_raw_parts_mut(out_token_mask, max_batch * OBS_TOKENS);
    let lm = slice::from_raw_parts_mut(out_legal_mask, max_batch * ACTION_SIZE);
    let env_ids = slice::from_raw_parts_mut(out_env_ids, max_batch);
    let root_seats = slice::from_raw_parts_mut(out_root_seats, max_batch);
    mgr.collect_leaves_ex(obs, tm, lm, env_ids, root_seats, max_batch)
}

#[no_mangle]
pub unsafe extern "C" fn splendor_selfplay_apply_evals(
    handle: *mut SelfPlayHandle,
    policy_logits: *const f32,
    values: *const f32,
    n_leaves: usize,
) -> i32 {
    if handle.is_null() {
        return -1;
    }
    if n_leaves == 0 {
        return 0;
    }
    if policy_logits.is_null() || values.is_null() {
        return -2;
    }
    let mgr = &mut (*handle).0;
    let logits = slice::from_raw_parts(policy_logits, n_leaves * ACTION_SIZE);
    let vals = slice::from_raw_parts(values, n_leaves * 4);
    match mgr.apply_evals(logits, vals, n_leaves) {
        Ok(()) => 0,
        Err(_) => -3,
    }
}

#[no_mangle]
pub unsafe extern "C" fn splendor_selfplay_pending_samples(handle: *const SelfPlayHandle) -> usize {
    if handle.is_null() {
        return 0;
    }
    (*handle).0.pending_samples()
}

#[no_mangle]
pub unsafe extern "C" fn splendor_selfplay_pop_samples(
    handle: *mut SelfPlayHandle,
    out_obs: *mut f32,
    out_token_mask: *mut f32,
    out_legal_mask: *mut u8,
    out_policy: *mut f32,
    out_meta: *mut SampleMeta,
    max_samples: usize,
) -> usize {
    if handle.is_null()
        || out_obs.is_null()
        || out_token_mask.is_null()
        || out_legal_mask.is_null()
        || out_policy.is_null()
        || out_meta.is_null()
        || max_samples == 0
    {
        return 0;
    }
    let mgr = &mut (*handle).0;
    let obs = slice::from_raw_parts_mut(out_obs, max_samples * OBS_TOKENS * OBS_DIM);
    let tm = slice::from_raw_parts_mut(out_token_mask, max_samples * OBS_TOKENS);
    let lm = slice::from_raw_parts_mut(out_legal_mask, max_samples * ACTION_SIZE);
    let pol = slice::from_raw_parts_mut(out_policy, max_samples * ACTION_SIZE);
    let meta = slice::from_raw_parts_mut(out_meta, max_samples);
    mgr.pop_samples(obs, tm, lm, pol, meta, max_samples)
}

#[no_mangle]
pub unsafe extern "C" fn splendor_selfplay_stats(
    handle: *const SelfPlayHandle,
    out_stats: *mut SelfPlayStats,
) {
    if handle.is_null() || out_stats.is_null() {
        return;
    }
    *out_stats = (*handle).0.stats();
}

// ============================================================================
// Arena C-ABI
// ============================================================================

#[no_mangle]
pub unsafe extern "C" fn splendor_arena_create(cfg: *const ArenaConfig) -> *mut ArenaHandle {
    let config = if cfg.is_null() {
        ArenaConfig::default()
    } else {
        *cfg
    };
    Box::into_raw(Box::new(ArenaHandle(ArenaManager::new(config))))
}

#[no_mangle]
pub unsafe extern "C" fn splendor_arena_free(handle: *mut ArenaHandle) {
    if !handle.is_null() {
        drop(Box::from_raw(handle));
    }
}

#[no_mangle]
pub unsafe extern "C" fn splendor_arena_collect_leaves(
    handle: *mut ArenaHandle,
    out_obs: *mut f32,
    out_token_mask: *mut f32,
    out_legal_mask: *mut u8,
    max_batch: usize,
) -> usize {
    if handle.is_null() || out_obs.is_null() || out_token_mask.is_null() || out_legal_mask.is_null() || max_batch == 0 {
        return 0;
    }
    let mgr = &mut (*handle).0;
    let obs = slice::from_raw_parts_mut(out_obs, max_batch * OBS_TOKENS * OBS_DIM);
    let tm = slice::from_raw_parts_mut(out_token_mask, max_batch * OBS_TOKENS);
    let lm = slice::from_raw_parts_mut(out_legal_mask, max_batch * ACTION_SIZE);
    mgr.collect_leaves(obs, tm, lm, max_batch)
}

#[no_mangle]
pub unsafe extern "C" fn splendor_arena_collect_leaves_ex(
    handle: *mut ArenaHandle,
    out_obs: *mut f32,
    out_token_mask: *mut f32,
    out_legal_mask: *mut u8,
    out_roles: *mut u8,
    max_batch: usize,
) -> usize {
    if handle.is_null()
        || out_obs.is_null()
        || out_token_mask.is_null()
        || out_legal_mask.is_null()
        || out_roles.is_null()
        || max_batch == 0
    {
        return 0;
    }
    let mgr = &mut (*handle).0;
    let obs = slice::from_raw_parts_mut(out_obs, max_batch * OBS_TOKENS * OBS_DIM);
    let tm = slice::from_raw_parts_mut(out_token_mask, max_batch * OBS_TOKENS);
    let lm = slice::from_raw_parts_mut(out_legal_mask, max_batch * ACTION_SIZE);
    let roles = slice::from_raw_parts_mut(out_roles, max_batch);
    mgr.collect_leaves_ex(obs, tm, lm, roles, max_batch)
}

#[no_mangle]
pub unsafe extern "C" fn splendor_arena_apply_evals(
    handle: *mut ArenaHandle,
    policy_logits: *const f32,
    values: *const f32,
    n_leaves: usize,
) -> i32 {
    if handle.is_null() {
        return -1;
    }
    if n_leaves == 0 {
        return 0;
    }
    if policy_logits.is_null() || values.is_null() {
        return -2;
    }
    let mgr = &mut (*handle).0;
    let logits = slice::from_raw_parts(policy_logits, n_leaves * ACTION_SIZE);
    let vals = slice::from_raw_parts(values, n_leaves * 4);
    match mgr.apply_evals(logits, vals, n_leaves) {
        Ok(()) => 0,
        Err(_) => -3,
    }
}

#[no_mangle]
pub unsafe extern "C" fn splendor_arena_is_done(handle: *const ArenaHandle) -> u8 {
    if handle.is_null() {
        return 1;
    }
    u8::from((*handle).0.is_done())
}

#[no_mangle]
pub unsafe extern "C" fn splendor_arena_get_summary(
    handle: *const ArenaHandle,
    out_summary: *mut ArenaSummary,
) {
    if handle.is_null() || out_summary.is_null() {
        return;
    }
    *out_summary = (*handle).0.summary();
}

#[no_mangle]
pub unsafe extern "C" fn splendor_arena_pop_calib(
    handle: *mut ArenaHandle,
    out_calib: *mut CalibSample,
    max_samples: usize,
) -> usize {
    if handle.is_null() || out_calib.is_null() || max_samples == 0 {
        return 0;
    }
    let dst = slice::from_raw_parts_mut(out_calib, max_samples);
    (*handle).0.pop_calib(dst, max_samples)
}

#[no_mangle]
pub unsafe extern "C" fn splendor_bench_bots(
    player_count: u8,
    seat_kinds: *const u8,
    num_games: u32,
    seed: u64,
    rotate_seats: u8,
    out_summary: *mut ArenaSummary,
) -> i32 {
    if seat_kinds.is_null() || out_summary.is_null() {
        return -1;
    }
    let raw = slice::from_raw_parts(seat_kinds, 4);
    let mut kinds = [BotKind::StrongRule; 4];
    for i in 0..4 {
        let Some(k) = BotKind::from_u8(raw[i]) else {
            return -2;
        };
        if k == BotKind::ExternalModel {
            return -3;
        }
        kinds[i] = k;
    }
    *out_summary = crate::arena::run_pure_bot_arena(
        player_count,
        kinds,
        num_games,
        seed,
        rotate_seats != 0,
    );
    0
}

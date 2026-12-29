//! Zero-copy C-ABI exports for Python `ctypes` + `numpy`.

use core::slice;

use crate::arena::{ArenaConfig, ArenaManager, ArenaSummary, CalibSample};
use crate::arena_v3::{ArenaV3Config, ArenaV3Manager};
use crate::bots::BotKind;
use crate::catalog::{CARD_CATALOG, NOBLE_CATALOG, TIER_COUNTS, TOTAL_CARDS, TOTAL_NOBLES};
use crate::encode::{encode_state_v, ENCODER_VERSION_V1};
use crate::encode_v3::{
    compute_fnl_v3, encode_uniger_v3, V3_ACTIONS, V3_D_DIM, V3_D_LEN, V3_ENTITIES, V3_FNL_DIM,
    V3_R_ANCHORS, V3_R_DIM, V3_R_LEN, V3_X_DIM, V3_X_LEN,
};
use crate::mcts::SearchStep;
use crate::mcts_v3::{MctsV3Params, MctsV3Search};
use crate::rng::Rng;
use crate::rules::{Card, GameState, NobleSlot, Phase, PlayerState, MAX_NOBLES, MAX_PLAYERS};
use crate::selfplay::{SampleMeta, SelfPlayConfig, SelfPlayManager, SelfPlayStats};
use crate::selfplay_v3::{SampleV3Meta, SelfPlayV3Config, SelfPlayV3Manager, SelfPlayV3Stats};
use crate::symmetry::{
    permute_obs_in_place, ACTION_PERM_120, ACTION_SIZE, NUM_PERMS, OBS_DIM, OBS_TOKENS,
};

pub const SPLENDOR_ABI_VERSION: u32 = 2;
pub const SPLENDOR_V3_ABI_VERSION: u32 = 3;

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

// ============================================================================
// Custom State Validation & Encoding C-ABI (for tactical puzzle suite)
// ============================================================================

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct CustomStateInput {
    pub player_count: u8,
    pub turn: u8,
    pub phase: u8, // 0=Act, 1=Return, 2=Goal
    pub endgame_triggered: u8,
    pub round: u16,
    pub encoder_version: u8,
    pub bank: [u8; 6],
    pub market_ids: [u8; 12],     // 255 = empty slot
    pub deck_lens: [u8; 3],
    pub noble_ids: [u8; 5],       // 255 = empty
    pub noble_claimed: [i8; 5],   // -1 = unclaimed
    pub players_chips: [[u8; 6]; 4],
    pub players_bonus: [[u8; 5]; 4],
    pub players_score: [u16; 4],
    pub players_bought: [u16; 4],
    pub players_honors: [u8; 4],
    pub players_reserve_len: [u8; 4],
    pub players_reserve_ids: [[u8; 3]; 4],   // 255 = empty
    pub players_reserve_blind: [[u8; 3]; 4], // 0 or 1
    pub players_reserve_tiers: [[u8; 3]; 4], // 0..2
    pub players_last_action_kind: [u8; 4],   // 0=none, 1=buy, 2=take, 3=reserve
    pub players_last_take_vec: [[u8; 5]; 4],
    /// Bitmask of cards bought by each player (card IDs 0..90), split into low/high 64 bits.
    pub players_bought_mask_lo: [u64; 4],
    pub players_bought_mask_hi: [u64; 4],
}

/// Validate a custom puzzle state against the real official catalog & rules,
/// and emit `(obs[34*32], token_mask[34], legal_mask[72])`.
/// Returns `0` on success, or a negative error code describing the invariant failure.
#[no_mangle]
pub unsafe extern "C" fn splendor_encode_custom_state(
    input: *const CustomStateInput,
    out_obs: *mut f32,
    out_token_mask: *mut f32,
    out_legal_mask: *mut u8,
) -> i32 {
    if input.is_null() || out_obs.is_null() || out_token_mask.is_null() || out_legal_mask.is_null() {
        return -1;
    }
    let inp = &*input;
    let n = inp.player_count as usize;
    if !(2..=4).contains(&n) {
        return -2;
    }
    if inp.turn as usize >= n {
        return -3;
    }
    let phase = match inp.phase {
        0 => Phase::Act,
        1 => Phase::Return,
        2 => Phase::Goal,
        _ => return -4,
    };

    let mut st = GameState {
        player_count: inp.player_count,
        starting_seat: 0,
        players: [PlayerState::EMPTY; MAX_PLAYERS],
        bank: inp.bank,
        market: [[None; 4]; 3],
        decks: [
            crate::rules::Deck::EMPTY,
            crate::rules::Deck::EMPTY,
            crate::rules::Deck::EMPTY,
        ],
        nobles: [NobleSlot::EMPTY; MAX_NOBLES],
        noble_count: inp.player_count + 1,
        turn: inp.turn,
        round: inp.round.max(1),
        ply: inp.round.saturating_sub(1) * (inp.player_count as u16) + (inp.turn as u16),
        phase,
        done: false,
        passes: 0,
        endgame_triggered: inp.endgame_triggered != 0,
        winners_mask: 0,
        perm_id: 0,
    };

    let mut seen_cards: u128 = 0;
    let mut tier_counts_used = [0u16; 3];
    for t in 0..3 {
        if inp.deck_lens[t] as usize > TIER_COUNTS[t] {
            return -5;
        }
        st.decks[t].len = inp.deck_lens[t];
        for s in 0..4 {
            let cid = inp.market_ids[t * 4 + s];
            if cid == 255 {
                continue;
            }
            if cid as usize >= TOTAL_CARDS {
                return -6;
            }
            if CARD_CATALOG[cid as usize].tier as usize != t {
                return -7;
            }
            if (seen_cards & (1u128 << cid)) != 0 {
                return -8;
            }
            seen_cards |= 1u128 << cid;
            tier_counts_used[t] += 1;
            st.market[t][s] = Some(Card::from_catalog(cid));
        }
    }

    let mut seen_nobles: u16 = 0;
    for ni in 0..(st.noble_count as usize) {
        let nid = inp.noble_ids[ni];
        if nid as usize >= TOTAL_NOBLES {
            return -9;
        }
        if (seen_nobles & (1u16 << nid)) != 0 {
            return -10;
        }
        seen_nobles |= 1u16 << nid;
        let def = &NOBLE_CATALOG[nid as usize];
        let cl = inp.noble_claimed[ni];
        if cl < -1 || cl >= inp.player_count as i8 {
            return -11;
        }
        st.nobles[ni] = NobleSlot {
            id: def.id,
            cost: def.cost,
            claimed_by: cl,
        };
    }

    let max_gems = match inp.player_count {
        2 => 4u8,
        3 => 5u8,
        _ => 7u8,
    };
    let mut chip_totals = [0u16; 6];
    for c in 0..6 {
        chip_totals[c] += inp.bank[c] as u16;
    }

    for p in 0..n {
        let mut pl = PlayerState::EMPTY;
        pl.chips = inp.players_chips[p];
        pl.bonus = inp.players_bonus[p];
        pl.score = inp.players_score[p];
        pl.bought = inp.players_bought[p];
        pl.honors_count = inp.players_honors[p];
        pl.reserve_len = inp.players_reserve_len[p];
        pl.last_action_kind = inp.players_last_action_kind[p];
        pl.last_take_vec = inp.players_last_take_vec[p];
        if pl.reserve_len > 3 {
            return -12;
        }
        for c in 0..6 {
            chip_totals[c] += pl.chips[c] as u16;
        }
        if phase != Phase::Return && pl.total_chips() > 10 {
            return -13;
        }
        if p == inp.turn as usize && phase == Phase::Return && pl.total_chips() <= 10 {
            return -14;
        }
        for r in 0..(pl.reserve_len as usize) {
            let cid = inp.players_reserve_ids[p][r];
            let blind = inp.players_reserve_blind[p][r] != 0;
            if cid != 255 {
                if cid as usize >= TOTAL_CARDS {
                    return -15;
                }
                if (seen_cards & (1u128 << cid)) != 0 {
                    return -16;
                }
                seen_cards |= 1u128 << cid;
                tier_counts_used[CARD_CATALOG[cid as usize].tier as usize] += 1;
                let mut card = Card::from_catalog(cid);
                card.blind = blind;
                pl.reserve[r] = card;
            } else {
                if !blind {
                    return -17;
                }
                let tier = inp.players_reserve_tiers[p][r];
                if tier > 2 {
                    return -18;
                }
                tier_counts_used[tier as usize] += 1;
                let mut card = Card::EMPTY;
                card.tier = tier;
                card.blind = true;
                pl.reserve[r] = card;
            }
        }

        // Validate bought_mask uniqueness and exact consistency with bought / bonus / score / honors
        let bought_mask = (inp.players_bought_mask_lo[p] as u128)
            | ((inp.players_bought_mask_hi[p] as u128) << 64);
        let valid_cards_mask = (1u128 << TOTAL_CARDS) - 1;
        if (bought_mask & !valid_cards_mask) != 0 {
            return -22;
        }
        if (bought_mask & seen_cards) != 0 {
            return -23;
        }
        seen_cards |= bought_mask;
        pl.bought_mask = bought_mask;

        if bought_mask.count_ones() as u16 != pl.bought {
            return -24;
        }
        let mut expected_bonus = [0u8; 5];
        let mut expected_pts = 0u16;
        let mut rem_mask = bought_mask;
        while rem_mask != 0 {
            let cid = rem_mask.trailing_zeros() as usize;
            rem_mask &= rem_mask - 1;
            let def = &CARD_CATALOG[cid];
            expected_bonus[def.bonus as usize] += 1;
            expected_pts += def.points as u16;
            tier_counts_used[def.tier as usize] += 1;
        }
        if expected_bonus != pl.bonus {
            return -25;
        }
        let mut claimed_for_p = 0u8;
        for ni in 0..(st.noble_count as usize) {
            if inp.noble_claimed[ni] == p as i8 {
                claimed_for_p += 1;
            }
        }
        if claimed_for_p != pl.honors_count {
            return -26;
        }
        if expected_pts + (claimed_for_p as u16) * 3 != pl.score {
            return -27;
        }

        st.players[p] = pl;
    }

    for t in 0..3 {
        if tier_counts_used[t] + (inp.deck_lens[t] as u16) != TIER_COUNTS[t] as u16 {
            return -28;
        }
    }

    for c in 0..5 {
        if chip_totals[c] != max_gems as u16 {
            return -19;
        }
    }
    if chip_totals[5] != 5 {
        return -20;
    }

    let enc_ver = if inp.encoder_version == 0 {
        ENCODER_VERSION_V1
    } else {
        inp.encoder_version
    };
    let obs = slice::from_raw_parts_mut(out_obs, OBS_TOKENS * OBS_DIM);
    let tm = slice::from_raw_parts_mut(out_token_mask, OBS_TOKENS);
    let lm = slice::from_raw_parts_mut(out_legal_mask, ACTION_SIZE);
    encode_state_v(&st, obs, tm, enc_ver);
    let mut mask = [0u8; ACTION_SIZE];
    let cnt = st.legal_mask(&mut mask);
    if cnt == 0 {
        return -21;
    }
    lm.copy_from_slice(&mask);
    0
}

// ============================================================================
// UniGER-Net v3-Extreme C-ABI (ABI v3)
// ============================================================================

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct SplendorV3Constants {
    pub v3_abi_version: u32,
    pub entities: u32,
    pub x_dim: u32,
    pub r_anchors: u32,
    pub r_dim: u32,
    pub actions: u32,
    pub d_dim: u32,
    pub fnl_dim: u32,
}

pub struct SelfPlayV3Handle(SelfPlayV3Manager);
pub struct ArenaV3Handle(ArenaV3Manager);

#[no_mangle]
pub extern "C" fn splendor_v3_abi_version() -> u32 {
    SPLENDOR_V3_ABI_VERSION
}

#[no_mangle]
pub unsafe extern "C" fn splendor_get_v3_constants(out: *mut SplendorV3Constants) {
    if out.is_null() {
        return;
    }
    *out = SplendorV3Constants {
        v3_abi_version: SPLENDOR_V3_ABI_VERSION,
        entities: V3_ENTITIES as u32,
        x_dim: V3_X_DIM as u32,
        r_anchors: V3_R_ANCHORS as u32,
        r_dim: V3_R_DIM as u32,
        actions: V3_ACTIONS as u32,
        d_dim: V3_D_DIM as u32,
        fnl_dim: V3_FNL_DIM as u32,
    };
}

#[no_mangle]
pub unsafe extern "C" fn splendor_selfplay_v3_create(cfg: *const SelfPlayV3Config) -> *mut SelfPlayV3Handle {
    let config = if cfg.is_null() {
        SelfPlayV3Config::default()
    } else {
        *cfg
    };
    Box::into_raw(Box::new(SelfPlayV3Handle(SelfPlayV3Manager::new(config))))
}

#[no_mangle]
pub unsafe extern "C" fn splendor_selfplay_v3_free(handle: *mut SelfPlayV3Handle) {
    if !handle.is_null() {
        drop(Box::from_raw(handle));
    }
}

#[no_mangle]
pub unsafe extern "C" fn splendor_selfplay_v3_set_curriculum(
    handle: *mut SelfPlayV3Handle,
    full_sims: u32,
    fast_sims: u32,
    restart_prob: f32,
) {
    if !handle.is_null() {
        (*handle).0.set_curriculum(full_sims, fast_sims, restart_prob);
    }
}

#[no_mangle]
pub unsafe extern "C" fn splendor_selfplay_collect_leaves_v3(
    handle: *mut SelfPlayV3Handle,
    bank_id: u32,
    out_x: *mut f32,
    out_r: *mut f32,
    out_d: *mut f32,
    out_mask: *mut f32,
    out_legal: *mut u8,
    out_leaf_seats: *mut u8,
    out_env_ids: *mut u32,
    max_batch: usize,
) -> usize {
    if handle.is_null()
        || out_x.is_null()
        || out_r.is_null()
        || out_d.is_null()
        || out_mask.is_null()
        || out_legal.is_null()
        || max_batch == 0
    {
        return 0;
    }
    let mgr = &mut (*handle).0;
    let x = slice::from_raw_parts_mut(out_x, max_batch * V3_X_LEN);
    let r = slice::from_raw_parts_mut(out_r, max_batch * V3_R_LEN);
    let d = slice::from_raw_parts_mut(out_d, max_batch * V3_D_LEN);
    let m = slice::from_raw_parts_mut(out_mask, max_batch * V3_ENTITIES);
    let l = slice::from_raw_parts_mut(out_legal, max_batch * V3_ACTIONS);
    let seats = if out_leaf_seats.is_null() {
        None
    } else {
        Some(slice::from_raw_parts_mut(out_leaf_seats, max_batch))
    };
    let env_ids = if out_env_ids.is_null() {
        None
    } else {
        Some(slice::from_raw_parts_mut(out_env_ids, max_batch))
    };
    mgr.collect_leaves_bank(bank_id as usize, x, r, d, m, l, seats, env_ids, max_batch)
}

#[no_mangle]
pub unsafe extern "C" fn splendor_selfplay_apply_evals_v3(
    handle: *mut SelfPlayV3Handle,
    bank_id: u32,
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
    let logits = slice::from_raw_parts(policy_logits, n_leaves * V3_ACTIONS);
    let vals = slice::from_raw_parts(values, n_leaves * 4);
    match (*handle).0.apply_evals_bank(bank_id as usize, logits, vals, n_leaves) {
        Ok(()) => 0,
        Err(_) => -3,
    }
}

#[no_mangle]
pub unsafe extern "C" fn splendor_selfplay_v3_pending_samples(handle: *const SelfPlayV3Handle) -> usize {
    if handle.is_null() {
        return 0;
    }
    (*handle).0.pending_samples()
}

#[no_mangle]
pub unsafe extern "C" fn splendor_selfplay_v3_pop_samples(
    handle: *mut SelfPlayV3Handle,
    out_x: *mut f32,
    out_r: *mut f32,
    out_d: *mut f32,
    out_mask: *mut f32,
    out_legal: *mut u8,
    out_policy: *mut f32,
    out_meta: *mut SampleV3Meta,
    max_samples: usize,
) -> usize {
    if handle.is_null()
        || out_x.is_null()
        || out_r.is_null()
        || out_d.is_null()
        || out_mask.is_null()
        || out_legal.is_null()
        || out_policy.is_null()
        || out_meta.is_null()
        || max_samples == 0
    {
        return 0;
    }
    let mgr = &mut (*handle).0;
    let x = slice::from_raw_parts_mut(out_x, max_samples * V3_X_LEN);
    let r = slice::from_raw_parts_mut(out_r, max_samples * V3_R_LEN);
    let d = slice::from_raw_parts_mut(out_d, max_samples * V3_D_LEN);
    let m = slice::from_raw_parts_mut(out_mask, max_samples * V3_ENTITIES);
    let l = slice::from_raw_parts_mut(out_legal, max_samples * V3_ACTIONS);
    let p = slice::from_raw_parts_mut(out_policy, max_samples * V3_ACTIONS);
    let meta = slice::from_raw_parts_mut(out_meta, max_samples);
    mgr.pop_samples(x, r, d, m, l, p, meta, max_samples)
}

#[no_mangle]
pub unsafe extern "C" fn splendor_selfplay_v3_stats(
    handle: *const SelfPlayV3Handle,
    out_stats: *mut SelfPlayV3Stats,
) {
    if handle.is_null() || out_stats.is_null() {
        return;
    }
    *out_stats = (*handle).0.stats();
}

#[no_mangle]
pub unsafe extern "C" fn splendor_arena_v3_create(cfg: *const ArenaV3Config) -> *mut ArenaV3Handle {
    let config = if cfg.is_null() {
        ArenaV3Config::default()
    } else {
        *cfg
    };
    Box::into_raw(Box::new(ArenaV3Handle(ArenaV3Manager::new(config))))
}

#[no_mangle]
pub unsafe extern "C" fn splendor_arena_v3_free(handle: *mut ArenaV3Handle) {
    if !handle.is_null() {
        drop(Box::from_raw(handle));
    }
}

#[no_mangle]
pub unsafe extern "C" fn splendor_arena_collect_leaves_v3(
    handle: *mut ArenaV3Handle,
    out_x: *mut f32,
    out_r: *mut f32,
    out_d: *mut f32,
    out_mask: *mut f32,
    out_legal: *mut u8,
    out_roles: *mut u8,
    max_batch: usize,
) -> usize {
    if handle.is_null()
        || out_x.is_null()
        || out_r.is_null()
        || out_d.is_null()
        || out_mask.is_null()
        || out_legal.is_null()
        || max_batch == 0
    {
        return 0;
    }
    let mgr = &mut (*handle).0;
    let x = slice::from_raw_parts_mut(out_x, max_batch * V3_X_LEN);
    let r = slice::from_raw_parts_mut(out_r, max_batch * V3_R_LEN);
    let d = slice::from_raw_parts_mut(out_d, max_batch * V3_D_LEN);
    let m = slice::from_raw_parts_mut(out_mask, max_batch * V3_ENTITIES);
    let l = slice::from_raw_parts_mut(out_legal, max_batch * V3_ACTIONS);
    let roles = if out_roles.is_null() {
        None
    } else {
        Some(slice::from_raw_parts_mut(out_roles, max_batch))
    };
    mgr.collect_leaves(x, r, d, m, l, roles, max_batch)
}

#[no_mangle]
pub unsafe extern "C" fn splendor_arena_apply_evals_v3(
    handle: *mut ArenaV3Handle,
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
    let logits = slice::from_raw_parts(policy_logits, n_leaves * V3_ACTIONS);
    let vals = slice::from_raw_parts(values, n_leaves * 4);
    match (*handle).0.apply_evals(logits, vals, n_leaves) {
        Ok(()) => 0,
        Err(_) => -3,
    }
}

#[no_mangle]
pub unsafe extern "C" fn splendor_arena_v3_is_done(handle: *const ArenaV3Handle) -> u8 {
    if handle.is_null() {
        return 1;
    }
    u8::from((*handle).0.is_done())
}

#[no_mangle]
pub unsafe extern "C" fn splendor_arena_v3_get_summary(
    handle: *const ArenaV3Handle,
    out_summary: *mut ArenaSummary,
) {
    if handle.is_null() || out_summary.is_null() {
        return;
    }
    *out_summary = (*handle).0.summary();
}

#[no_mangle]
pub unsafe extern "C" fn splendor_arena_v3_pop_calib(
    handle: *mut ArenaV3Handle,
    out_calib: *mut CalibSample,
    max_samples: usize,
) -> usize {
    if handle.is_null() || out_calib.is_null() || max_samples == 0 {
        return 0;
    }
    let dst = slice::from_raw_parts_mut(out_calib, max_samples);
    (*handle).0.pop_calib(dst, max_samples)
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct CustomStateInputV3 {
    pub player_count: u8,
    pub turn: u8,
    pub starting_seat: u8,
    pub phase: u8, // 0=Act, 1=Return, 2=Goal
    pub endgame_triggered: u8,
    pub passes: u8,
    pub round: u16,
    pub bank: [u8; 6],
    pub market_ids: [u8; 12],
    pub deck_lens: [u8; 3],
    pub noble_ids: [u8; 5],
    pub noble_claimed: [i8; 5],
    pub players_chips: [[u8; 6]; 4],
    pub players_bonus: [[u8; 5]; 4],
    pub players_score: [u16; 4],
    pub players_bought: [u16; 4],
    pub players_honors: [u8; 4],
    pub players_reserve_len: [u8; 4],
    pub players_reserve_ids: [[u8; 3]; 4],
    pub players_reserve_blind: [[u8; 3]; 4],
    pub players_reserve_tiers: [[u8; 3]; 4],
    pub players_last_action_kind: [u8; 4],
    pub players_last_take_vec: [[u8; 5]; 4],
    pub players_bought_mask_lo: [u64; 4],
    pub players_bought_mask_hi: [u64; 4],
}

/// Validate `CustomStateInputV3` against the official 90-card/10-noble catalog & rules.
fn validate_custom_state_v3_inner(inp: &CustomStateInputV3) -> Result<GameState, i32> {
    let n = inp.player_count as usize;
    if !(2..=4).contains(&n) {
        return Err(-2);
    }
    if inp.turn as usize >= n || inp.starting_seat as usize >= n {
        return Err(-3);
    }
    let phase = match inp.phase {
        0 => Phase::Act,
        1 => Phase::Return,
        2 => Phase::Goal,
        _ => return Err(-4),
    };

    let mut st = GameState {
        player_count: inp.player_count,
        starting_seat: inp.starting_seat,
        players: [PlayerState::EMPTY; MAX_PLAYERS],
        bank: inp.bank,
        market: [[None; 4]; 3],
        decks: [
            crate::rules::Deck::EMPTY,
            crate::rules::Deck::EMPTY,
            crate::rules::Deck::EMPTY,
        ],
        nobles: [NobleSlot::EMPTY; MAX_NOBLES],
        noble_count: inp.player_count + 1,
        turn: inp.turn,
        round: inp.round.max(1),
        ply: inp.round.saturating_sub(1) * (inp.player_count as u16)
            + ((inp.turn + inp.player_count - inp.starting_seat) % inp.player_count) as u16,
        phase,
        done: false,
        passes: inp.passes,
        endgame_triggered: inp.endgame_triggered != 0,
        winners_mask: 0,
        perm_id: 0,
    };

    let mut seen_cards: u128 = 0;
    let mut tier_counts_used = [0u16; 3];
    for t in 0..3 {
        if inp.deck_lens[t] as usize > TIER_COUNTS[t] {
            return Err(-5);
        }
        st.decks[t].len = inp.deck_lens[t];
        for s in 0..4 {
            let cid = inp.market_ids[t * 4 + s];
            if cid == 255 {
                continue;
            }
            if cid as usize >= TOTAL_CARDS {
                return Err(-6);
            }
            if CARD_CATALOG[cid as usize].tier as usize != t {
                return Err(-7);
            }
            if (seen_cards & (1u128 << cid)) != 0 {
                return Err(-8);
            }
            seen_cards |= 1u128 << cid;
            tier_counts_used[t] += 1;
            st.market[t][s] = Some(Card::from_catalog(cid));
        }
    }

    let mut seen_nobles: u16 = 0;
    for ni in 0..(st.noble_count as usize) {
        let nid = inp.noble_ids[ni];
        if nid as usize >= TOTAL_NOBLES {
            return Err(-9);
        }
        if (seen_nobles & (1u16 << nid)) != 0 {
            return Err(-10);
        }
        seen_nobles |= 1u16 << nid;
        let def = &NOBLE_CATALOG[nid as usize];
        let cl = inp.noble_claimed[ni];
        if cl < -1 || cl >= inp.player_count as i8 {
            return Err(-11);
        }
        st.nobles[ni] = NobleSlot {
            id: def.id,
            cost: def.cost,
            claimed_by: cl,
        };
    }

    let max_gems = match inp.player_count {
        2 => 4u8,
        3 => 5u8,
        _ => 7u8,
    };
    let mut chip_totals = [0u16; 6];
    for c in 0..6 {
        chip_totals[c] += inp.bank[c] as u16;
    }

    for p in 0..n {
        let mut pl = PlayerState::EMPTY;
        pl.chips = inp.players_chips[p];
        pl.bonus = inp.players_bonus[p];
        pl.score = inp.players_score[p];
        pl.bought = inp.players_bought[p];
        pl.honors_count = inp.players_honors[p];
        pl.reserve_len = inp.players_reserve_len[p];
        pl.last_action_kind = inp.players_last_action_kind[p];
        pl.last_take_vec = inp.players_last_take_vec[p];
        if pl.reserve_len > 3 {
            return Err(-12);
        }
        for c in 0..6 {
            chip_totals[c] += pl.chips[c] as u16;
        }
        if phase != Phase::Return && pl.total_chips() > 10 {
            return Err(-13);
        }
        if p == inp.turn as usize && phase == Phase::Return && pl.total_chips() <= 10 {
            return Err(-14);
        }
        for r in 0..(pl.reserve_len as usize) {
            let cid = inp.players_reserve_ids[p][r];
            let blind = inp.players_reserve_blind[p][r] != 0;
            if cid != 255 {
                if cid as usize >= TOTAL_CARDS {
                    return Err(-15);
                }
                if (seen_cards & (1u128 << cid)) != 0 {
                    return Err(-16);
                }
                seen_cards |= 1u128 << cid;
                tier_counts_used[CARD_CATALOG[cid as usize].tier as usize] += 1;
                let mut card = Card::from_catalog(cid);
                card.blind = blind;
                pl.reserve[r] = card;
            } else {
                if !blind {
                    return Err(-17);
                }
                let tier = inp.players_reserve_tiers[p][r];
                if tier > 2 {
                    return Err(-18);
                }
                tier_counts_used[tier as usize] += 1;
                let mut card = Card::EMPTY;
                card.tier = tier;
                card.blind = true;
                pl.reserve[r] = card;
            }
        }

        let bought_mask = (inp.players_bought_mask_lo[p] as u128)
            | ((inp.players_bought_mask_hi[p] as u128) << 64);
        let valid_cards_mask = (1u128 << TOTAL_CARDS) - 1;
        if (bought_mask & !valid_cards_mask) != 0 {
            return Err(-22);
        }
        if (bought_mask & seen_cards) != 0 {
            return Err(-23);
        }
        seen_cards |= bought_mask;
        pl.bought_mask = bought_mask;

        if bought_mask.count_ones() as u16 != pl.bought {
            return Err(-24);
        }
        let mut expected_bonus = [0u8; 5];
        let mut expected_pts = 0u16;
        let mut rem_mask = bought_mask;
        while rem_mask != 0 {
            let cid = rem_mask.trailing_zeros() as usize;
            rem_mask &= rem_mask - 1;
            let def = &CARD_CATALOG[cid];
            expected_bonus[def.bonus as usize] += 1;
            expected_pts += def.points as u16;
            tier_counts_used[def.tier as usize] += 1;
        }
        if expected_bonus != pl.bonus {
            return Err(-25);
        }
        let mut claimed_for_p = 0u8;
        for ni in 0..(st.noble_count as usize) {
            if inp.noble_claimed[ni] == p as i8 {
                claimed_for_p += 1;
            }
        }
        if claimed_for_p != pl.honors_count {
            return Err(-26);
        }
        if expected_pts + (claimed_for_p as u16) * 3 != pl.score {
            return Err(-27);
        }
        st.players[p] = pl;
    }

    for t in 0..3 {
        if tier_counts_used[t] + (inp.deck_lens[t] as u16) != TIER_COUNTS[t] as u16 {
            return Err(-28);
        }
    }
    for c in 0..5 {
        if chip_totals[c] != max_gems as u16 {
            return Err(-19);
        }
    }
    if chip_totals[5] != 5 {
        return Err(-20);
    }

    let mut mask = [0u8; V3_ACTIONS];
    if st.legal_mask(&mut mask) == 0 {
        return Err(-21);
    }
    Ok(st)
}

/// Validate a custom puzzle state (including arbitrary `starting_seat ∈ 0..n` and strict 90-card
/// conservation) and encode `(X[39,32], R[39,9,8], D[72,32], mask[39], legal[72])`.
#[no_mangle]
pub unsafe extern "C" fn splendor_encode_custom_state_v3(
    input: *const CustomStateInputV3,
    out_x: *mut f32,
    out_r: *mut f32,
    out_d: *mut f32,
    out_mask: *mut f32,
    out_legal: *mut u8,
) -> i32 {
    if input.is_null()
        || out_x.is_null()
        || out_r.is_null()
        || out_d.is_null()
        || out_mask.is_null()
        || out_legal.is_null()
    {
        return -1;
    }
    let st = match validate_custom_state_v3_inner(&*input) {
        Ok(s) => s,
        Err(rc) => return rc,
    };

    let x = slice::from_raw_parts_mut(out_x, V3_X_LEN);
    let r = slice::from_raw_parts_mut(out_r, V3_R_LEN);
    let d = slice::from_raw_parts_mut(out_d, V3_D_LEN);
    let m = slice::from_raw_parts_mut(out_mask, V3_ENTITIES);
    let l = slice::from_raw_parts_mut(out_legal, V3_ACTIONS);
    encode_uniger_v3(&st, x, r, d, m, l);
    0
}

// ============================================================================
// Single-State Real Multi-Particle MctsV3 Search C-ABI (for tactical puzzle eval)
// ============================================================================

pub struct MctsV3Handle {
    search: MctsV3Search,
    rng: Rng,
}

#[no_mangle]
pub unsafe extern "C" fn splendor_mcts_v3_create(
    input: *const CustomStateInputV3,
    num_sims: u32,
    max_considered: u32,
    num_particles: u8,
    c_visit: f32,
    c_scale: f32,
    gumbel_scale: f32,
    forced_explore_frac: f32,
    seed: u64,
    out_rc: *mut i32,
) -> *mut MctsV3Handle {
    if input.is_null() {
        if !out_rc.is_null() {
            *out_rc = -1;
        }
        return core::ptr::null_mut();
    }
    let st = match validate_custom_state_v3_inner(&*input) {
        Ok(s) => s,
        Err(rc) => {
            if !out_rc.is_null() {
                *out_rc = rc;
            }
            return core::ptr::null_mut();
        }
    };
    let mut rng = Rng::from_seed(seed);
    let mut search = MctsV3Search::new();
    let sims = num_sims.max(1);
    let params = MctsV3Params {
        num_sims: sims,
        max_considered: max_considered.min(sims.max(2)).max(2),
        num_particles: num_particles.clamp(1, 2),
        c_visit,
        c_scale,
        gumbel_scale,
        forced_explore_frac,
    };
    search.reset_from_real(&st, params, &mut rng);
    if !out_rc.is_null() {
        *out_rc = 0;
    }
    Box::into_raw(Box::new(MctsV3Handle { search, rng }))
}

#[no_mangle]
pub unsafe extern "C" fn splendor_mcts_v3_free(handle: *mut MctsV3Handle) {
    if !handle.is_null() {
        drop(Box::from_raw(handle));
    }
}

/// Returns `1` when a pending leaf was written to buffers, `0` when search is done, `<0` on error.
#[no_mangle]
pub unsafe extern "C" fn splendor_mcts_v3_next_leaf(
    handle: *mut MctsV3Handle,
    out_x: *mut f32,
    out_r: *mut f32,
    out_d: *mut f32,
    out_mask: *mut f32,
    out_legal: *mut u8,
) -> i32 {
    if handle.is_null()
        || out_x.is_null()
        || out_r.is_null()
        || out_d.is_null()
        || out_mask.is_null()
        || out_legal.is_null()
    {
        return -1;
    }
    let h = &mut *handle;
    match h.search.step_if_ready() {
        SearchStep::NeedLeaf => {
            let x = slice::from_raw_parts_mut(out_x, V3_X_LEN);
            let r = slice::from_raw_parts_mut(out_r, V3_R_LEN);
            let d = slice::from_raw_parts_mut(out_d, V3_D_LEN);
            let m = slice::from_raw_parts_mut(out_mask, V3_ENTITIES);
            let l = slice::from_raw_parts_mut(out_legal, V3_ACTIONS);
            h.search.write_pending_leaf_v3(x, r, d, m, l);
            1
        }
        SearchStep::Done(_) => 0,
    }
}

/// Apply NN eval for current pending leaf. Returns `1` if another leaf is needed, `0` if done.
#[no_mangle]
pub unsafe extern "C" fn splendor_mcts_v3_apply_eval(
    handle: *mut MctsV3Handle,
    policy_logits: *const f32,
    values_rel: *const f32,
) -> i32 {
    if handle.is_null() || policy_logits.is_null() || values_rel.is_null() {
        return -1;
    }
    let h = &mut *handle;
    let logits = slice::from_raw_parts(policy_logits, V3_ACTIONS);
    let vals = slice::from_raw_parts(values_rel, 4);
    match h.search.apply_eval(logits, vals, &mut h.rng) {
        SearchStep::NeedLeaf => 1,
        SearchStep::Done(_) => 0,
    }
}

#[no_mangle]
pub unsafe extern "C" fn splendor_mcts_v3_get_result(
    handle: *const MctsV3Handle,
    out_policy_72: *mut f32,
    out_visits_72: *mut u32,
    out_chosen_action: *mut u32,
    out_total_visits: *mut u32,
) -> i32 {
    if handle.is_null() {
        return -1;
    }
    let h = &*handle;
    let visits = h.search.root_action_visits();
    let total: u32 = visits.iter().sum();
    if !out_policy_72.is_null() {
        let p = slice::from_raw_parts_mut(out_policy_72, V3_ACTIONS);
        p.copy_from_slice(h.search.improved_policy());
    }
    if !out_visits_72.is_null() {
        let v = slice::from_raw_parts_mut(out_visits_72, V3_ACTIONS);
        v.copy_from_slice(&visits);
    }
    if !out_chosen_action.is_null() {
        *out_chosen_action = h.search.finished_action().unwrap_or(0) as u32;
    }
    if !out_total_visits.is_null() {
        *out_total_visits = total;
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn splendor_compute_fnl_v3(
    x: *const f32,
    r: *const f32,
    mask: *const f32,
    out_fnl: *mut f32,
) -> i32 {
    if x.is_null() || r.is_null() || mask.is_null() || out_fnl.is_null() {
        return -1;
    }
    let xs = slice::from_raw_parts(x, V3_X_LEN);
    let rs = slice::from_raw_parts(r, V3_R_LEN);
    let ms = slice::from_raw_parts(mask, V3_ENTITIES);
    let out = slice::from_raw_parts_mut(out_fnl, V3_ACTIONS * V3_ENTITIES * V3_FNL_DIM);
    for a in 0..V3_ACTIONS {
        for i in 0..V3_ENTITIES {
            let v = compute_fnl_v3(xs, rs, ms, a, i);
            let off = (a * V3_ENTITIES + i) * V3_FNL_DIM;
            out[off..off + V3_FNL_DIM].copy_from_slice(&v);
        }
    }
    0
}

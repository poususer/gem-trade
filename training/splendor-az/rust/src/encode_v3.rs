//! UniGER-Net v3-Extreme privacy-sanitized, S_5-equivariant encoder (`splendor-uniger-v3`).
//! Strictly adheres to `v3-wire-contract.md`:
//! - `X[39, 32]`: contiguous core prefix `[Global, Players 1..5, Colors 5..10, Market 10..22, Nobles 22..27, Reserves 27..39]`
//! - `R[39, 9, 8]`: directed edges to anchors `[Players 0..4, Colors 4..9]`, reusing diagonal blocks for 5x5x8 color chains & 4x4x8 player rivalry
//! - `D[72, 32]`: deterministic legal action consequences with exact closed-form post-return deficit `d_post = max(0, sum_u - min(U_raw, 10))`
//! - `mask[39]` and `legal[72]`
//!
//! Strictly NEVER reads `state.decks` card contents or opponent blind reserved card faces/IDs.

use crate::catalog::CARD_CATALOG;
use crate::rules::{Card, GameState, Phase, PlayerState};
use crate::symmetry::{PAIR_LIST, PERMS_120, TRIPLE_LIST};

pub const V3_ENTITIES: usize = 39;
pub const V3_X_DIM: usize = 32;
pub const V3_R_ANCHORS: usize = 9;
pub const V3_R_DIM: usize = 8;
pub const V3_ACTIONS: usize = 72;
pub const V3_D_DIM: usize = 32;
pub const V3_FNL_DIM: usize = 8;

pub const V3_X_LEN: usize = V3_ENTITIES * V3_X_DIM;
pub const V3_R_LEN: usize = V3_ENTITIES * V3_R_ANCHORS * V3_R_DIM;
pub const V3_D_LEN: usize = V3_ACTIONS * V3_D_DIM;

/// Static single-entity target index for each of the 72 actions (-1 for non-entity actions).
pub const V3_STATIC_ACT_ENTITY_IDX: [i8; V3_ACTIONS] = [
    // 0..12 buy market
    10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
    // 12..24 reserve market
    10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
    // 24..27 blind reserve
    -1, -1, -1,
    // 27..30 buy own reserve
    27, 28, 29,
    // 30..66 take/return
    -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
    -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
    // 66..71 claim noble
    22, 23, 24, 25, 26,
    // 71 pass
    -1,
];

/// Color delta table for actions `0..72` (columns 0..5 = ordinary colors, col 5 = gold).
pub const fn build_action_chip_deltas() -> [[i8; 6]; V3_ACTIONS] {
    let mut t = [[0i8; 6]; V3_ACTIONS];
    let mut c = 0usize;
    while c < 5 {
        t[30 + c][c] = 1; // take1
        t[55 + c][c] = 2; // take2same
        t[60 + c][c] = -1; // return color
        c += 1;
    }
    t[65][5] = -1; // return gold
    let mut i = 0usize;
    while i < 10 {
        let (a, b) = PAIR_LIST[i];
        t[35 + i][a as usize] = 1;
        t[35 + i][b as usize] = 1;
        let (x, y, z) = TRIPLE_LIST[i];
        t[45 + i][x as usize] = 1;
        t[45 + i][y as usize] = 1;
        t[45 + i][z as usize] = 1;
        i += 1;
    }
    t
}

pub const V3_ACTION_DELTA: [[i8; 6]; V3_ACTIONS] = build_action_chip_deltas();

#[inline]
fn card_u_m_pay_d(card: &Card, pl: &PlayerState) -> ([u8; 5], [u8; 5], [u8; 5], u16, u16, u16) {
    let mut u = [0u8; 5];
    let mut m = [0u8; 5];
    let mut pay = [0u8; 5];
    let mut sum_u = 0u16;
    let mut sum_m = 0u16;
    for c in 0..5 {
        let uc = card.cost[c].saturating_sub(pl.bonus[c]);
        let pc = uc.min(pl.chips[c]);
        let mc = uc - pc;
        u[c] = uc;
        pay[c] = pc;
        m[c] = mc;
        sum_u += uc as u16;
        sum_m += mc as u16;
    }
    let gold = pl.chips[5] as u16;
    let deficit = sum_m.saturating_sub(gold);
    (u, m, pay, sum_u, sum_m, deficit)
}

#[inline]
fn count_nobles_triggered(state: &GameState, pl: &PlayerState, bonus_color: u8) -> u8 {
    let mut cnt = 0u8;
    for ni in 0..(state.noble_count as usize) {
        let n = &state.nobles[ni];
        if n.claimed_by >= 0 {
            continue;
        }
        let mut ok = true;
        for c in 0..5 {
            let b = pl.bonus[c] + u8::from(c == bonus_color as usize);
            if b < n.cost[c] {
                ok = false;
                break;
            }
        }
        if ok {
            cnt += 1;
        }
    }
    cnt
}

#[inline]
fn noble_dist_and_miss(cost: &[u8; 5], bonus: &[u8; 5]) -> (u16, [u8; 5], u8, u8) {
    let mut dist = 0u16;
    let mut miss = [0u8; 5];
    let mut miss_colors = 0u8;
    let mut max_miss = 0u8;
    for c in 0..5 {
        let m = cost[c].saturating_sub(bonus[c]);
        miss[c] = m;
        dist += m as u16;
        if m > 0 {
            miss_colors += 1;
            if m > max_miss {
                max_miss = m;
            }
        }
    }
    (dist, miss, miss_colors, max_miss)
}

/// Exact closed-form post-return deficit given discounted cost `u[0..5]` and post-action chips `h_new[0..5], g_new`.
/// Theorem: when `sum(h_new) + g_new > 10`, maximum useful chips remaining after ANY optimal legal discard is `min(U_raw, 10)`.
#[inline]
pub fn closed_form_post_return_deficit(u: &[u8; 5], h_new: &[u8; 5], g_new: u8) -> u16 {
    let mut sum_u = 0u16;
    let mut total_after = g_new as u16;
    let mut u_raw = g_new as u16;
    for c in 0..5 {
        sum_u += u[c] as u16;
        total_after += h_new[c] as u16;
        u_raw += (u[c].min(h_new[c])) as u16;
    }
    let u_eff = if total_after > 10 {
        u_raw.min(10)
    } else {
        u_raw
    };
    sum_u.saturating_sub(u_eff)
}

#[inline]
fn last_action_code(kind: u8) -> f32 {
    match kind {
        1 => 0.25, // buy
        2 => 0.50, // take
        3 => 0.75, // reserve
        4 => 1.00, // pass
        _ => 0.0,
    }
}

/// Write `X[39, 32]`, `R[39, 9, 8]`, `D[72, 32]`, `mask[39]`, `legal[72]` for `state`
/// strictly from `state.turn`'s `SeatView` (zero hidden-card leak).
pub fn encode_uniger_v3(
    state: &GameState,
    out_x: &mut [f32],
    out_r: &mut [f32],
    out_d: &mut [f32],
    out_mask: &mut [f32],
    out_legal: &mut [u8],
) {
    encode_uniger_v3_opts(state, out_x, out_r, out_d, out_mask, out_legal, true);
}

/// Same as `encode_uniger_v3` with explicit `unseen_stats_valid` flag.
pub fn encode_uniger_v3_opts(
    state: &GameState,
    out_x: &mut [f32],
    out_r: &mut [f32],
    out_d: &mut [f32],
    out_mask: &mut [f32],
    out_legal: &mut [u8],
    unseen_stats_valid: bool,
) {
    debug_assert_eq!(out_x.len(), V3_X_LEN);
    debug_assert_eq!(out_r.len(), V3_R_LEN);
    debug_assert_eq!(out_d.len(), V3_D_LEN);
    debug_assert_eq!(out_mask.len(), V3_ENTITIES);
    debug_assert_eq!(out_legal.len(), V3_ACTIONS);

    out_x.fill(0.0);
    out_r.fill(0.0);
    out_d.fill(0.0);
    out_mask.fill(0.0);

    let mut legal_arr = [0u8; V3_ACTIONS];
    state.legal_mask(&mut legal_arr);
    out_legal.copy_from_slice(&legal_arr);

    let n = state.player_count as usize;
    let turn_seat = state.turn as usize;
    let self_pl = &state.players[turn_seat];
    let starting_seat = (state.starting_seat % state.player_count) as usize;
    let turn_rel = state.rel_turn(state.turn) as usize;
    let perm = &PERMS_120[state.perm_id as usize];

    // Helper closures for indexing flat buffers
    let x_idx = |ent: usize, col: usize| -> usize { ent * V3_X_DIM + col };
    let r_idx = |ent: usize, anc: usize, ch: usize| -> usize {
        (ent * V3_R_ANCHORS + anc) * V3_R_DIM + ch
    };
    let d_idx = |act: usize, col: usize| -> usize { act * V3_D_DIM + col };

    // ------------------------------------------------------------------
    // 1. Precompute publicly inferable unseen-card statistics (zero leak)
    // ------------------------------------------------------------------
    let mut unseen_tier = [0u32; 3];
    let mut unseen_hi_tier = [0u32; 3];
    let mut unseen_bonus = [[0u32; 5]; 3];
    let mut unseen_need = [[0u32; 5]; 3];
    let mut unseen_cost_sum = [[0u32; 5]; 3];
    // Directed Color -> Color tables (bonus=c1, cost=c2)
    let mut unseen_t2_cost = [[0u32; 5]; 5];
    let mut unseen_t2_cards = [[0u32; 5]; 5];
    let mut unseen_t01_cost = [[0u32; 5]; 5];
    let mut unseen_highpt_cards = [[0u32; 5]; 5];
    let mut unseen_opp_blind_total = 0u32;

    for off in 1..n {
        let seat = (turn_seat + off) % n;
        let pl = &state.players[seat];
        for r in 0..(pl.reserve_len as usize) {
            if pl.reserve[r].blind {
                unseen_opp_blind_total += 1;
            }
        }
    }

    if unseen_stats_valid {
        let mut seen_mask: u128 = 0;
        for t in 0..3 {
            for s in 0..4 {
                if let Some(card) = state.market[t][s] {
                    seen_mask |= 1u128 << card.id;
                }
            }
        }
        for p_idx in 0..n {
            let pl = &state.players[p_idx];
            seen_mask |= pl.bought_mask;
            for r in 0..(pl.reserve_len as usize) {
                let card = pl.reserve[r];
                if p_idx == turn_seat || !card.blind {
                    seen_mask |= 1u128 << card.id;
                }
            }
        }
        for def in &CARD_CATALOG {
            if (seen_mask & (1u128 << def.id)) != 0 {
                continue;
            }
            let t = def.tier as usize;
            let b = perm[def.bonus as usize] as usize;
            unseen_tier[t] += 1;
            if (t == 0 && def.points >= 1)
                || (t == 1 && def.points >= 2)
                || (t == 2 && def.points >= 4)
            {
                unseen_hi_tier[t] += 1;
            }
            unseen_bonus[t][b] += 1;
            for old_c in 0..5 {
                let c_val = def.cost[old_c] as u32;
                if c_val > 0 {
                    let c = perm[old_c] as usize;
                    unseen_need[t][c] += 1;
                    unseen_cost_sum[t][c] += c_val;
                    if t == 2 {
                        unseen_t2_cost[b][c] += c_val;
                        unseen_t2_cards[b][c] += 1;
                    } else {
                        unseen_t01_cost[b][c] += c_val;
                    }
                    if def.points >= 2 {
                        unseen_highpt_cards[b][c] += 1;
                    }
                }
            }
        }
    }

    // Precompute noble stats & unclaimed count
    let mut unclaimed_nobles = 0u32;
    let mut noble_dist = [[0u16; 4]; 5];
    let mut noble_miss = [[[0u8; 5]; 4]; 5];
    let mut noble_miss_colors = [[0u8; 4]; 5];
    let mut noble_max_miss = [[0u8; 4]; 5];
    let mut max_noble_miss_per_player = [[0u8; 5]; 4];
    let mut min_noble_dist_per_player = [9u16; 4];
    let mut noble_cooccur = [[0u32; 5]; 5];

    for ni in 0..(state.noble_count as usize) {
        let noble = &state.nobles[ni];
        if noble.claimed_by >= 0 {
            continue;
        }
        unclaimed_nobles += 1;
        for c1 in 0..5 {
            if noble.cost[c1] > 0 {
                for c2 in 0..5 {
                    if noble.cost[c2] > 0 {
                        noble_cooccur[c1][c2] += 1;
                    }
                }
            }
        }
        for off in 0..n {
            let seat = (turn_seat + off) % n;
            let (d, ms, mcols, mmax) = noble_dist_and_miss(&noble.cost, &state.players[seat].bonus);
            noble_dist[ni][off] = d;
            noble_miss[ni][off] = ms;
            noble_miss_colors[ni][off] = mcols;
            noble_max_miss[ni][off] = mmax;
            if d < min_noble_dist_per_player[off] {
                min_noble_dist_per_player[off] = d;
            }
            for c in 0..5 {
                if ms[c] > max_noble_miss_per_player[off][c] {
                    max_noble_miss_per_player[off][c] = ms[c];
                }
            }
        }
    }

    // Precompute score/bought leader stats
    let mut max_score = 0u16;
    let mut best_bought = u16::MAX;
    for off in 0..n {
        let pl = &state.players[(turn_seat + off) % n];
        if pl.score > max_score || (pl.score == max_score && pl.bought < best_bought) {
            max_score = pl.score;
            best_bought = pl.bought;
        }
    }

    // Precompute per-player visible market stats & color stats
    let mut market_bonus_count = [0u32; 5];
    let mut market_total_cost = [0u32; 5];
    let mut vis_market_cc_cost = [[0u32; 5]; 5];
    let mut self_dual_shortage = [[0u32; 5]; 5];
    let mut buyable_market_cnt = [0u32; 4];
    let mut buyable_vis_res_cnt = [0u32; 4];
    let mut max_imm_pts = [0u16; 4];
    let mut can_reach_15 = [false; 4];
    let mut max_market_m = [[0u8; 5]; 4];
    let mut market_1away_via_c = [[0u32; 5]; 4];
    let mut market_def = [[u16::MAX; 12]; 4];

    for t in 0..3 {
        for s in 0..4 {
            let m_slot = t * 4 + s;
            let Some(ref card) = state.market[t][s] else {
                continue;
            };
            let b = card.bonus as usize;
            market_bonus_count[b] += 1;
            for c in 0..5 {
                let cv = card.cost[c] as u32;
                market_total_cost[c] += cv;
                if cv > 0 {
                    vis_market_cc_cost[b][c] += cv;
                }
            }
            for off in 0..n {
                let seat = (turn_seat + off) % n;
                let pl = &state.players[seat];
                let (_u, m, _pay, _sum_u, _sum_m, def) = card_u_m_pay_d(card, pl);
                market_def[off][m_slot] = def;
                for c in 0..5 {
                    if m[c] > max_market_m[off][c] {
                        max_market_m[off][c] = m[c];
                    }
                    if def == 1 && m[c] > 0 {
                        market_1away_via_c[off][c] += 1;
                    }
                }
                if off == 0 {
                    for c1 in 0..5 {
                        if m[c1] > 0 {
                            for c2 in 0..5 {
                                if m[c2] > 0 {
                                    self_dual_shortage[c1][c2] += 1;
                                }
                            }
                        }
                    }
                }
                if def == 0 {
                    buyable_market_cnt[off] += 1;
                    let nob = count_nobles_triggered(state, pl, card.bonus);
                    let pts = card.points as u16 + if nob > 0 { 3 } else { 0 };
                    if pts > max_imm_pts[off] {
                        max_imm_pts[off] = pts;
                    }
                    if pl.score + pts >= 15 {
                        can_reach_15[off] = true;
                    }
                }
            }
        }
    }

    for off in 0..n {
        let seat = (turn_seat + off) % n;
        let pl = &state.players[seat];
        for r in 0..(pl.reserve_len as usize) {
            let card = &pl.reserve[r];
            let vis = off == 0 || !card.blind;
            if !vis {
                continue;
            }
            let (_u, _m, _pay, _sum_u, _sum_m, def) = card_u_m_pay_d(card, pl);
            if def == 0 {
                buyable_vis_res_cnt[off] += 1;
                let nob = count_nobles_triggered(state, pl, card.bonus);
                let pts = card.points as u16 + if nob > 0 { 3 } else { 0 };
                if pts > max_imm_pts[off] {
                    max_imm_pts[off] = pts;
                }
                if pl.score + pts >= 15 {
                    can_reach_15[off] = true;
                }
            }
        }
    }

    // ------------------------------------------------------------------
    // 2. Entity 0: Global
    // ------------------------------------------------------------------
    out_mask[0] = 1.0;
    out_x[x_idx(0, 0)] = 1.0; // type=Global
    out_x[x_idx(0, 6 + (n - 2))] = 1.0;
    let phase_idx = match state.phase {
        Phase::Act => 0,
        Phase::Return => 1,
        Phase::Goal => 2,
    };
    out_x[x_idx(0, 9 + phase_idx)] = 1.0;
    out_x[x_idx(0, 12)] = ((state.round.saturating_sub(1) as f32) / 40.0).min(1.0);
    out_x[x_idx(0, 13)] = if state.endgame_triggered || (0..n).any(|i| state.players[i].score >= 15) {
        1.0
    } else {
        0.0
    };
    out_x[x_idx(0, 14)] = ((n - 1 - turn_rel) as f32) / 3.0;
    out_x[x_idx(0, 15)] = (state.passes.min(4) as f32) / 4.0;
    out_x[x_idx(0, 16)] = (state.bank[5] as f32) / 5.0;
    let mut nonempty_colors = 0u32;
    let mut double_take_colors = 0u32;
    for c in 0..5 {
        if state.bank[c] > 0 {
            nonempty_colors += 1;
        }
        if state.bank[c] >= 4 {
            double_take_colors += 1;
        }
    }
    out_x[x_idx(0, 17)] = (nonempty_colors as f32) / 5.0;
    out_x[x_idx(0, 18)] = (double_take_colors as f32) / 5.0;
    out_x[x_idx(0, 19)] = (state.decks[0].len as f32) / 40.0;
    out_x[x_idx(0, 20)] = (state.decks[1].len as f32) / 30.0;
    out_x[x_idx(0, 21)] = (state.decks[2].len as f32) / 20.0;
    if unseen_stats_valid {
        out_x[x_idx(0, 22)] = (unseen_tier[0] as f32) / 40.0;
        out_x[x_idx(0, 23)] = (unseen_tier[1] as f32) / 30.0;
        out_x[x_idx(0, 24)] = (unseen_tier[2] as f32) / 20.0;
        out_x[x_idx(0, 25)] = (unseen_hi_tier[0] as f32) / 5.0;
        out_x[x_idx(0, 26)] = (unseen_hi_tier[1] as f32) / 20.0;
        out_x[x_idx(0, 27)] = (unseen_hi_tier[2] as f32) / 15.0;
    }
    out_x[x_idx(0, 28)] = (self_pl.total_chips().saturating_sub(10) as f32) / 3.0;
    out_x[x_idx(0, 29)] = (unclaimed_nobles as f32) / 5.0;
    out_x[x_idx(0, 30)] = (unseen_opp_blind_total as f32) / 12.0;
    out_x[x_idx(0, 31)] = if unseen_stats_valid { 1.0 } else { 0.0 };

    // ------------------------------------------------------------------
    // 3. Entities 1..5: Players `[self, +1, +2, +3]`
    // ------------------------------------------------------------------
    for off in 0..n {
        let ent = 1 + off;
        let seat = (turn_seat + off) % n;
        let pl = &state.players[seat];
        let seat_rel = state.rel_turn(seat as u8) as usize;
        out_mask[ent] = 1.0;
        out_x[x_idx(ent, 1)] = 1.0; // type=Player
        out_x[x_idx(ent, 6 + off)] = 1.0;
        out_x[x_idx(ent, 10)] = if seat == starting_seat { 1.0 } else { 0.0 };
        let can_act = if off == 0 {
            state.phase == Phase::Act
        } else {
            seat_rel > turn_rel
        };
        out_x[x_idx(ent, 11)] = if can_act { 1.0 } else { 0.0 };
        out_x[x_idx(ent, 12)] = (pl.score as f32) / 20.0;
        out_x[x_idx(ent, 13)] = (pl.chips[5] as f32) / 5.0; // F_nl O(1) read for X[1, 13]!
        out_x[x_idx(ent, 14)] = (15u16.saturating_sub(pl.score) as f32) / 15.0;
        out_x[x_idx(ent, 15)] = (pl.bought as f32) / 30.0;
        out_x[x_idx(ent, 16)] = (pl.honors_count as f32) / 5.0;
        out_x[x_idx(ent, 17)] = (pl.total_bonus() as f32) / 30.0;
        let tot_chips = pl.total_chips();
        out_x[x_idx(ent, 18)] = (tot_chips as f32) / 13.0;
        out_x[x_idx(ent, 19)] = ((10i32 - tot_chips as i32) as f32) / 10.0;
        out_x[x_idx(ent, 20)] = (pl.reserve_len as f32) / 3.0;
        let blind_cnt = (0..(pl.reserve_len as usize))
            .filter(|&r| pl.reserve[r].blind)
            .count();
        out_x[x_idx(ent, 21)] = (blind_cnt as f32) / 3.0;
        out_x[x_idx(ent, 22)] = ((pl.score as i32 - max_score as i32) as f32) / 15.0;
        out_x[x_idx(ent, 23)] = ((pl.bought as i32 - best_bought as i32) as f32) / 20.0;
        out_x[x_idx(ent, 24)] = (buyable_market_cnt[off] as f32) / 12.0;
        out_x[x_idx(ent, 25)] = (max_imm_pts[off] as f32) / 8.0;
        out_x[x_idx(ent, 26)] = if can_reach_15[off] { 1.0 } else { 0.0 };
        out_x[x_idx(ent, 27)] = if unclaimed_nobles == 0 {
            1.0
        } else {
            (min_noble_dist_per_player[off] as f32) / 9.0
        };
        out_x[x_idx(ent, 28)] = if pl.score == max_score && pl.bought == best_bought {
            1.0
        } else {
            0.0
        };
        out_x[x_idx(ent, 29)] = (buyable_vis_res_cnt[off] as f32) / 3.0;
        out_x[x_idx(ent, 30)] = if tot_chips > 10 { 1.0 } else { 0.0 };
        out_x[x_idx(ent, 31)] = last_action_code(pl.last_action_kind);

        // R: Player -> Color (anchors 4..9)
        for c in 0..5 {
            let anc = 4 + c;
            out_r[r_idx(ent, anc, 0)] = (pl.chips[c] as f32) / 7.0;
            out_r[r_idx(ent, anc, 1)] = (pl.bonus[c] as f32) / 7.0;
            out_r[r_idx(ent, anc, 2)] = if off == 0 { 1.0 } else { 0.0 };
            out_r[r_idx(ent, anc, 3)] = (max_market_m[off][c] as f32) / 7.0;
            out_r[r_idx(ent, anc, 4)] = (market_1away_via_c[off][c] as f32) / 12.0;
            out_r[r_idx(ent, anc, 5)] = (max_noble_miss_per_player[off][c] as f32) / 4.0;
            out_r[r_idx(ent, anc, 6)] = if state.bank[c] == 0 { 1.0 } else { 0.0 };
            out_r[r_idx(ent, anc, 7)] = if state.bank[c] >= 4 { 1.0 } else { 0.0 };
        }

        // R: Player(p1) -> Player(p2) diagonal block (anchors 0..n)
        for p2_off in 0..n {
            let p2_seat = (turn_seat + p2_off) % n;
            let p2 = &state.players[p2_seat];
            let p1_is_lead = pl.score == max_score && pl.bought == best_bought;
            let p2_is_lead = p2.score == max_score && p2.bought == best_bought;
            let mut shared_mkt = 0u32;
            for ms in 0..12 {
                if market_def[off][ms] <= 2 && market_def[p2_off][ms] <= 2 {
                    shared_mkt += 1;
                }
            }
            let mut shared_nob = 0u32;
            for ni in 0..(state.noble_count as usize) {
                if state.nobles[ni].claimed_by < 0
                    && noble_dist[ni][off] <= 3
                    && noble_dist[ni][p2_off] <= 3
                {
                    shared_nob += 1;
                }
            }
            let mut dot = 0.0f32;
            let mut n1 = 0.0f32;
            let mut n2 = 0.0f32;
            for c in 0..5 {
                let b1 = pl.bonus[c] as f32;
                let b2 = p2.bonus[c] as f32;
                dot += b1 * b2;
                n1 += b1 * b1;
                n2 += b2 * b2;
            }
            let cos_overlap = if n1 > 0.0 && n2 > 0.0 {
                dot / (n1.sqrt() * n2.sqrt())
            } else {
                0.0
            };
            let turn_dist = ((p2_off + n - off) % n) as f32 / 3.0;

            out_r[r_idx(ent, p2_off, 0)] = ((pl.score as i32 - p2.score as i32) as f32) / 15.0;
            out_r[r_idx(ent, p2_off, 1)] = ((pl.bought as i32 - p2.bought as i32) as f32) / 20.0;
            out_r[r_idx(ent, p2_off, 2)] = if p2_is_lead && !p1_is_lead { 1.0 } else { 0.0 };
            out_r[r_idx(ent, p2_off, 3)] = (shared_mkt as f32) / 6.0;
            out_r[r_idx(ent, p2_off, 4)] = (shared_nob as f32) / 3.0;
            out_r[r_idx(ent, p2_off, 5)] = cos_overlap;
            out_r[r_idx(ent, p2_off, 6)] = turn_dist;
            out_r[r_idx(ent, p2_off, 7)] = if off == p2_off { 1.0 } else { 0.0 };
        }
    }

    // ------------------------------------------------------------------
    // 4. Entities 5..10: Colors (S_5 permutes rows 5..10)
    // ------------------------------------------------------------------
    let bonus_denoms = [8.0f32, 6.0, 4.0];
    let need_denoms = [40.0f32, 30.0, 20.0];
    for c in 0..5 {
        let ent = 5 + c;
        out_mask[ent] = 1.0;
        out_x[x_idx(ent, 2)] = 1.0; // type=Color
        out_x[x_idx(ent, 6)] = (state.bank[c] as f32) / 7.0; // F_nl O(1) read
        out_x[x_idx(ent, 7)] = if state.bank[c] > 0 { 1.0 } else { 0.0 };
        out_x[x_idx(ent, 8)] = if state.bank[c] >= 4 { 1.0 } else { 0.0 };
        for off in 0..n {
            let pl = &state.players[(turn_seat + off) % n];
            out_x[x_idx(ent, 9 + off)] = (pl.chips[c] as f32) / 7.0; // col 9 = self.chips[c]/7
            out_x[x_idx(ent, 13 + off)] = (pl.bonus[c] as f32) / 7.0;
            out_x[x_idx(ent, 26 + off)] = (max_noble_miss_per_player[off][c] as f32) / 4.0;
        }
        if unseen_stats_valid {
            for t in 0..3 {
                out_x[x_idx(ent, 17 + t)] = (unseen_bonus[t][c] as f32) / bonus_denoms[t];
                out_x[x_idx(ent, 20 + t)] = (unseen_need[t][c] as f32) / need_denoms[t];
                out_x[x_idx(ent, 23 + t)] = (unseen_cost_sum[t][c] as f32) / 120.0;
            }
        }
        out_x[x_idx(ent, 30)] = (market_bonus_count[c] as f32) / 12.0;
        out_x[x_idx(ent, 31)] = (market_total_cost[c] as f32) / 40.0;

        // R: Color(c1=c) -> Color(c2) directed diagonal block (anchors 4..9)
        for c2 in 0..5 {
            let anc = 4 + c2;
            if unseen_stats_valid {
                out_r[r_idx(ent, anc, 0)] = (unseen_t2_cost[c][c2] as f32) / 25.0;
                out_r[r_idx(ent, anc, 1)] = (unseen_t2_cards[c][c2] as f32) / 4.0;
                out_r[r_idx(ent, anc, 2)] = (unseen_t01_cost[c][c2] as f32) / 30.0;
                out_r[r_idx(ent, anc, 3)] = (unseen_highpt_cards[c][c2] as f32) / 8.0;
            }
            out_r[r_idx(ent, anc, 4)] = (vis_market_cc_cost[c][c2] as f32) / 15.0;
            out_r[r_idx(ent, anc, 5)] = (noble_cooccur[c][c2] as f32) / 3.0;
            out_r[r_idx(ent, anc, 6)] = (self_dual_shortage[c][c2] as f32) / 6.0;
            out_r[r_idx(ent, anc, 7)] = if c == c2 { 1.0 } else { 0.0 };
        }
    }

    // Helper for card entity (Market 10..22 & Reserved 27..39)
    let mut encode_card_slot = |ent: usize,
                                card: &Card,
                                is_market: bool,
                                owner_off: usize,
                                is_visible: bool| {
        out_mask[ent] = 1.0;
        out_x[x_idx(ent, if is_market { 3 } else { 5 })] = 1.0;
        out_x[x_idx(ent, 6 + (card.tier as usize).min(2))] = 1.0;
        out_x[x_idx(ent, 9)] = if is_visible { 1.0 } else { 0.0 };
        out_x[x_idx(ent, 10)] = if card.blind { 1.0 } else { 0.0 };
        if !is_market {
            out_x[x_idx(ent, 11 + owner_off)] = 1.0;
        }
        if !is_visible {
            return;
        }

        let mut sum_cost = 0u16;
        let mut nz_cost = 0u32;
        let mut max_cost = 0u8;
        for c in 0..5 {
            sum_cost += card.cost[c] as u16;
            if card.cost[c] > 0 {
                nz_cost += 1;
                if card.cost[c] > max_cost {
                    max_cost = card.cost[c];
                }
            }
        }
        let (u_self, m_self, pay_self, sum_u_self, sum_m_self, d_old_self) =
            card_u_m_pay_d(card, self_pl);
        let gold_needed_self = sum_m_self.min(self_pl.chips[5] as u16);
        let total_pay_self: u16 = pay_self.iter().map(|&x| x as u16).sum::<u16>() + gold_needed_self;
        let has_buy_right_self = is_market || owner_off == 0;
        let nob_self = count_nobles_triggered(state, self_pl, card.bonus);
        let reaches_15_self = self_pl.score + card.points as u16 + if nob_self > 0 { 3 } else { 0 } >= 15;

        out_x[x_idx(ent, 15)] = (card.points as f32) / 5.0;
        out_x[x_idx(ent, 16)] = (sum_cost as f32) / 15.0;
        out_x[x_idx(ent, 17)] = (nz_cost as f32) / 5.0;
        out_x[x_idx(ent, 18)] = (max_cost as f32) / 7.0;
        out_x[x_idx(ent, 19)] = (d_old_self as f32) / 10.0; // F_nl O(1) read
        out_x[x_idx(ent, 20)] = (gold_needed_self as f32) / 5.0;
        out_x[x_idx(ent, 21)] = if has_buy_right_self && d_old_self == 0 {
            1.0
        } else {
            0.0
        }; // F_nl O(1) read
        out_x[x_idx(ent, 22)] = (total_pay_self as f32) / 13.0;
        out_x[x_idx(ent, 23)] = (nob_self as f32) / 3.0;
        out_x[x_idx(ent, 24)] = if reaches_15_self { 1.0 } else { 0.0 };

        let mut opp_can_buy = 0u32;
        let mut opp_lethal = 0u32;
        let mut min_opp_def = u16::MAX;
        let mut has_opp_threat = false;
        let mut opp_max_m = [0u8; 5];
        let mut opp_need_cnt = [0u8; 5];

        for off in 1..n {
            let has_right = is_market || owner_off == off;
            if !has_right {
                continue;
            }
            let opp = &state.players[(turn_seat + off) % n];
            let (_uo, mo, _po, _suo, _smo, def_o) = card_u_m_pay_d(card, opp);
            if def_o < min_opp_def {
                min_opp_def = def_o;
            }
            if def_o <= 2 {
                has_opp_threat = true;
            }
            if def_o == 0 {
                opp_can_buy += 1;
                let nob_o = count_nobles_triggered(state, opp, card.bonus);
                if opp.score + card.points as u16 + if nob_o > 0 { 3 } else { 0 } >= 15 {
                    opp_lethal += 1;
                }
            }
            for c in 0..5 {
                if mo[c] > opp_max_m[c] {
                    opp_max_m[c] = mo[c];
                }
                if mo[c] > 0 {
                    opp_need_cnt[c] += 1;
                }
            }
        }

        out_x[x_idx(ent, 25)] = (opp_can_buy as f32) / 3.0;
        out_x[x_idx(ent, 26)] = (opp_lethal as f32) / 3.0;
        out_x[x_idx(ent, 27)] = if min_opp_def == u16::MAX {
            1.0
        } else {
            ((min_opp_def as f32) / 10.0).min(1.0)
        };
        out_x[x_idx(ent, 28)] = if has_opp_threat { 1.0 } else { 0.0 };
        out_x[x_idx(ent, 29)] = if is_market && state.decks[card.tier as usize].len > 0 {
            1.0
        } else {
            0.0
        };
        out_x[x_idx(ent, 30)] = if is_market && self_pl.reserve_len < 3 {
            1.0
        } else {
            0.0
        };
        out_x[x_idx(ent, 31)] = (sum_u_self as f32) / 15.0; // F_nl O(1) read

        // R: Card -> Color (anchors 4..9)
        for c in 0..5 {
            let anc = 4 + c;
            out_r[r_idx(ent, anc, 0)] = (card.cost[c] as f32) / 7.0;
            out_r[r_idx(ent, anc, 1)] = if card.bonus as usize == c { 1.0 } else { 0.0 }; // F_nl
            out_r[r_idx(ent, anc, 2)] = (u_self[c] as f32) / 7.0; // F_nl
            out_r[r_idx(ent, anc, 3)] = (m_self[c] as f32) / 7.0; // F_nl
            out_r[r_idx(ent, anc, 4)] = (pay_self[c] as f32) / 7.0;
            out_r[r_idx(ent, anc, 5)] = if m_self[c] > 0 && state.bank[c] >= m_self[c] {
                1.0
            } else {
                0.0
            };
            out_r[r_idx(ent, anc, 6)] = (opp_max_m[c] as f32) / 7.0; // F_nl
            out_r[r_idx(ent, anc, 7)] = (opp_need_cnt[c] as f32) / 3.0;
        }

        // R: Card -> Player (anchors 0..n)
        for off in 0..n {
            let pl = &state.players[(turn_seat + off) % n];
            let has_right = is_market || owner_off == off;
            let (_up, _mp, _pp, sum_up, sum_mp, def_p) = card_u_m_pay_d(card, pl);
            let gn_p = sum_mp.min(pl.chips[5] as u16);
            let nob_p = count_nobles_triggered(state, pl, card.bonus);
            let r15_p = pl.score + card.points as u16 + if nob_p > 0 { 3 } else { 0 } >= 15;
            out_r[r_idx(ent, off, 0)] = if has_right { 1.0 } else { 0.0 };
            out_r[r_idx(ent, off, 1)] = (sum_up as f32) / 15.0;
            out_r[r_idx(ent, off, 2)] = (sum_mp as f32) / 15.0;
            out_r[r_idx(ent, off, 3)] = (gn_p as f32) / 5.0;
            out_r[r_idx(ent, off, 4)] = (def_p as f32) / 10.0;
            out_r[r_idx(ent, off, 5)] = if has_right && def_p == 0 { 1.0 } else { 0.0 };
            out_r[r_idx(ent, off, 6)] = if has_right && nob_p > 0 { 1.0 } else { 0.0 };
            out_r[r_idx(ent, off, 7)] = if has_right && r15_p { 1.0 } else { 0.0 };
        }
    };

    // ------------------------------------------------------------------
    // 5. Entities 10..22: Market Cards & Entities 27..39: Reserved Cards
    // ------------------------------------------------------------------
    for t in 0..3 {
        for s in 0..4 {
            if let Some(ref card) = state.market[t][s] {
                encode_card_slot(10 + t * 4 + s, card, true, 0, true);
            }
        }
    }
    for off in 0..n {
        let seat = (turn_seat + off) % n;
        let pl = &state.players[seat];
        for r in 0..(pl.reserve_len as usize) {
            let card = &pl.reserve[r];
            let is_visible = off == 0 || !card.blind;
            encode_card_slot(27 + off * 3 + r, card, false, off, is_visible);
        }
    }
    drop(encode_card_slot);

    // ------------------------------------------------------------------
    // 6. Entities 22..27: Unclaimed Nobles
    // ------------------------------------------------------------------
    for ni in 0..(state.noble_count as usize) {
        let noble = &state.nobles[ni];
        if noble.claimed_by >= 0 {
            continue;
        }
        let ent = 22 + ni;
        out_mask[ent] = 1.0;
        out_x[x_idx(ent, 4)] = 1.0; // type=Noble
        let mut sum_req = 0u16;
        let mut nz_req = 0u32;
        for c in 0..5 {
            sum_req += noble.cost[c] as u16;
            if noble.cost[c] > 0 {
                nz_req += 1;
            }
        }
        let mut min_opp_d = 12u16;
        let mut opp_within_2 = false;
        let mut seats_within_1 = 0u32;
        for off in 0..n {
            let d = noble_dist[ni][off];
            out_x[x_idx(ent, 6 + off)] = (d as f32) / 12.0;
            out_x[x_idx(ent, 10 + off)] = if d == 0 { 1.0 } else { 0.0 };
            out_x[x_idx(ent, 14 + off)] = if d == 1 { 1.0 } else { 0.0 };
            out_x[x_idx(ent, 18 + off)] = if d == 2 { 1.0 } else { 0.0 };
            if d <= 1 {
                seats_within_1 += 1;
            }
            if off > 0 {
                if d < min_opp_d {
                    min_opp_d = d;
                }
                if d <= 2 {
                    opp_within_2 = true;
                }
            }
        }
        out_x[x_idx(ent, 22)] = (sum_req as f32) / 12.0;
        out_x[x_idx(ent, 23)] = (nz_req as f32) / 5.0;
        out_x[x_idx(ent, 24)] = if n <= 1 { 1.0 } else { (min_opp_d as f32) / 12.0 };
        out_x[x_idx(ent, 25)] = if opp_within_2 { 1.0 } else { 0.0 };

        // R: Noble -> Color (anchors 4..9)
        for c in 0..5 {
            let anc = 4 + c;
            out_r[r_idx(ent, anc, 0)] = (noble.cost[c] as f32) / 4.0;
            for off in 0..n {
                out_r[r_idx(ent, anc, 1 + off)] = (noble_miss[ni][off][c] as f32) / 4.0;
            }
            let self_only = noble_miss[ni][0][c] == 1 && noble_dist[ni][0] == 1;
            let opp_only = (1..n).any(|off| noble_miss[ni][off][c] == 1 && noble_dist[ni][off] == 1);
            out_r[r_idx(ent, anc, 5)] = if self_only { 1.0 } else { 0.0 };
            out_r[r_idx(ent, anc, 6)] = if opp_only { 1.0 } else { 0.0 };
            out_r[r_idx(ent, anc, 7)] = (seats_within_1 as f32) / 4.0;
        }

        // R: Noble -> Player (anchors 0..n)
        for off in 0..n {
            let seat = (turn_seat + off) % n;
            let pl = &state.players[seat];
            let seat_rel = state.rel_turn(seat as u8) as usize;
            let can_act = if off == 0 {
                state.phase == Phase::Act
            } else {
                seat_rel > turn_rel
            };
            let d = noble_dist[ni][off];
            out_r[r_idx(ent, off, 0)] = (d as f32) / 12.0;
            out_r[r_idx(ent, off, 1)] = (noble_miss_colors[ni][off] as f32) / 5.0;
            out_r[r_idx(ent, off, 2)] = (noble_max_miss[ni][off] as f32) / 4.0;
            out_r[r_idx(ent, off, 3)] = if d == 0 { 1.0 } else { 0.0 };
            out_r[r_idx(ent, off, 4)] = if d == 1 { 1.0 } else { 0.0 };
            out_r[r_idx(ent, off, 5)] = if d == 2 { 1.0 } else { 0.0 };
            out_r[r_idx(ent, off, 6)] = if can_act { 1.0 } else { 0.0 };
            out_r[r_idx(ent, off, 7)] = if pl.score + 3 >= 15 { 1.0 } else { 0.0 };
        }
    }

    // ------------------------------------------------------------------
    // 8. Action Consequences D[72, 32] (legal actions only; illegal = 0)
    // ------------------------------------------------------------------
    // Precompute self buyable visible cards (market + own reserve) & opp lethal market cards
    struct VisCardSummary {
        u: [u8; 5],
        d_old: u16,
        points: u8,
        is_market: bool,
        slot_idx: usize,
        opp_lethal: u32,
        cost: [u8; 5],
        bonus: u8,
    }
    let mut vis_cards: Vec<VisCardSummary> = Vec::with_capacity(15);
    for t in 0..3 {
        for s in 0..4 {
            if let Some(ref card) = state.market[t][s] {
                let (u, _m, _p, _su, _sm, d_old) = card_u_m_pay_d(card, self_pl);
                let mut opp_lethal = 0u32;
                for off in 1..n {
                    let opp = &state.players[(turn_seat + off) % n];
                    let (_uo, _mo, _po, _suo, _smo, do_) = card_u_m_pay_d(card, opp);
                    if do_ == 0 {
                        let nob_o = count_nobles_triggered(state, opp, card.bonus);
                        if opp.score + card.points as u16 + if nob_o > 0 { 3 } else { 0 } >= 15 {
                            opp_lethal += 1;
                        }
                    }
                }
                vis_cards.push(VisCardSummary {
                    u,
                    d_old,
                    points: card.points,
                    is_market: true,
                    slot_idx: t * 4 + s,
                    opp_lethal,
                    cost: card.cost,
                    bonus: card.bonus,
                });
            }
        }
    }
    for r in 0..(self_pl.reserve_len as usize) {
        let card = &self_pl.reserve[r];
        let (u, _m, _p, _su, _sm, d_old) = card_u_m_pay_d(card, self_pl);
        vis_cards.push(VisCardSummary {
            u,
            d_old,
            points: card.points,
            is_market: false,
            slot_idx: r,
            opp_lethal: 0,
            cost: card.cost,
            bonus: card.bonus,
        });
    }

    let self_chips_total = self_pl.total_chips() as i32;
    let is_last_seat = turn_rel == n - 1;

    for a in 0..V3_ACTIONS {
        if legal_arr[a] == 0 {
            continue;
        }
        let fam = if a < 12 {
            0
        } else if a < 24 {
            1
        } else if a < 27 {
            2
        } else if a < 30 {
            3
        } else if a < 35 {
            4
        } else if a < 45 {
            5
        } else if a < 55 {
            6
        } else if a < 60 {
            7
        } else if a < 66 {
            8
        } else if a < 71 {
            9
        } else {
            10
        };
        out_d[d_idx(a, fam)] = 1.0;

        let mut h_after = [
            self_pl.chips[0],
            self_pl.chips[1],
            self_pl.chips[2],
            self_pl.chips[3],
            self_pl.chips[4],
        ];
        let mut g_after = self_pl.chips[5];
        let mut delta_chips_total = 0i32;
        let mut delta_gold = 0i32;
        let mut pay_total = 0u16;
        let mut delta_score = 0u16;
        let mut delta_bought = 0.0f32;
        let mut nobles_elig = 0u8;
        let mut emptied_colors = 0u32;
        let mut broke_double = 0u32;
        let mut removed_opp_lethal = 0u32;
        let mut enters_goal = false;
        let stays_same_seat: bool;
        let bought_bonus: Option<u8>;

        if a < 12 || (27..30).contains(&a) {
            let (card, skip_idx_market, skip_idx_res) = if a < 12 {
                (state.market[a / 4][a % 4].as_ref().unwrap(), Some(a), None)
            } else {
                let r = a - 27;
                (&self_pl.reserve[r], None, Some(r))
            };
            let (_u, _m, pay, _su, sum_m, _def) = card_u_m_pay_d(card, self_pl);
            let gn = sum_m.min(self_pl.chips[5] as u16) as u8;
            for c in 0..5 {
                h_after[c] = h_after[c].saturating_sub(pay[c]);
                pay_total += pay[c] as u16;
            }
            g_after = g_after.saturating_sub(gn);
            pay_total += gn as u16;
            delta_chips_total = -(pay_total as i32);
            delta_gold = -(gn as i32);
            delta_bought = 1.0;
            nobles_elig = count_nobles_triggered(state, self_pl, card.bonus);
            delta_score = card.points as u16 + if nobles_elig == 1 { 3 } else { 0 };
            enters_goal = nobles_elig >= 2;
            stays_same_seat = enters_goal;
            bought_bonus = Some(card.bonus);
            if let Some(ms) = skip_idx_market {
                if let Some(vc) = vis_cards.iter().find(|v| v.is_market && v.slot_idx == ms) {
                    removed_opp_lethal = vc.opp_lethal;
                }
            }
            // Compute new/lost buyable cards with the bonus applied & chips spent
            let mut new_buy = 0u32;
            let mut lost_buy = 0u32;
            let mut new_max_pts = 0u8;
            for vc in &vis_cards {
                if skip_idx_market == Some(vc.slot_idx) && vc.is_market {
                    continue;
                }
                if skip_idx_res == Some(vc.slot_idx) && !vc.is_market {
                    continue;
                }
                let mut u2 = vc.u;
                if let Some(bb) = bought_bonus {
                    u2[bb as usize] = u2[bb as usize].saturating_sub(1);
                }
                let d_post = closed_form_post_return_deficit(&u2, &h_after, g_after);
                if vc.d_old > 0 && d_post == 0 {
                    new_buy += 1;
                    if vc.points > new_max_pts {
                        new_max_pts = vc.points;
                    }
                } else if vc.d_old == 0 && d_post > 0 {
                    lost_buy += 1;
                }
            }
            out_d[d_idx(a, 11 + (card.tier as usize).min(2))] = 1.0;
            out_d[d_idx(a, 25)] = (new_buy as f32) / 15.0;
            out_d[d_idx(a, 26)] = (lost_buy as f32) / 15.0;
            out_d[d_idx(a, 27)] = (new_max_pts as f32) / 5.0;
        } else if (12..24).contains(&a) {
            let idx = a - 12;
            let card = state.market[idx / 4][idx % 4].as_ref().unwrap();
            let got_gold = state.bank[5] > 0;
            if got_gold {
                g_after += 1;
                delta_chips_total = 1;
                delta_gold = 1;
            }
            if self_chips_total + delta_chips_total > 10 {
                stays_same_seat = true;
            } else {
                nobles_elig = count_nobles_triggered_no_bonus(state, self_pl);
                enters_goal = nobles_elig >= 2;
                if nobles_elig == 1 {
                    delta_score = 3;
                }
                stays_same_seat = enters_goal;
            }
            if let Some(vc) = vis_cards.iter().find(|v| v.is_market && v.slot_idx == idx) {
                removed_opp_lethal = vc.opp_lethal;
            }
            let mut new_buy = 0u32;
            let mut lost_buy = 0u32;
            let mut new_max_pts = 0u8;
            for vc in &vis_cards {
                let d_post = closed_form_post_return_deficit(&vc.u, &h_after, g_after);
                if vc.d_old > 0 && d_post == 0 {
                    new_buy += 1;
                    if vc.points > new_max_pts {
                        new_max_pts = vc.points;
                    }
                } else if vc.d_old == 0 && d_post > 0 {
                    lost_buy += 1;
                }
            }
            out_d[d_idx(a, 11 + (card.tier as usize).min(2))] = 1.0;
            out_d[d_idx(a, 25)] = (new_buy as f32) / 15.0;
            out_d[d_idx(a, 26)] = (lost_buy as f32) / 15.0;
            out_d[d_idx(a, 27)] = (new_max_pts as f32) / 5.0;
        } else if (24..27).contains(&a) {
            let t = a - 24;
            let got_gold = state.bank[5] > 0;
            if got_gold {
                g_after += 1;
                delta_chips_total = 1;
                delta_gold = 1;
            }
            if self_chips_total + delta_chips_total > 10 {
                stays_same_seat = true;
            } else {
                nobles_elig = count_nobles_triggered_no_bonus(state, self_pl);
                enters_goal = nobles_elig >= 2;
                if nobles_elig == 1 {
                    delta_score = 3;
                }
                stays_same_seat = enters_goal;
            }
            let mut new_buy = 0u32;
            let mut lost_buy = 0u32;
            let mut new_max_pts = 0u8;
            for vc in &vis_cards {
                let d_post = closed_form_post_return_deficit(&vc.u, &h_after, g_after);
                if vc.d_old > 0 && d_post == 0 {
                    new_buy += 1;
                    if vc.points > new_max_pts {
                        new_max_pts = vc.points;
                    }
                } else if vc.d_old == 0 && d_post > 0 {
                    lost_buy += 1;
                }
            }
            out_d[d_idx(a, 11 + t)] = 1.0;
            out_d[d_idx(a, 25)] = (new_buy as f32) / 15.0;
            out_d[d_idx(a, 26)] = (lost_buy as f32) / 15.0;
            out_d[d_idx(a, 27)] = (new_max_pts as f32) / 5.0;
        } else if (30..66).contains(&a) {
            let delta = &V3_ACTION_DELTA[a];
            for c in 0..5 {
                let dc = delta[c];
                if dc != 0 {
                    h_after[c] = (h_after[c] as i8 + dc).max(0) as u8;
                    delta_chips_total += dc as i32;
                    if dc > 0 {
                        let before_b = state.bank[c];
                        let after_b = before_b.saturating_sub(dc as u8);
                        if before_b > 0 && after_b == 0 {
                            emptied_colors += 1;
                        }
                        if before_b >= 4 && after_b < 4 {
                            broke_double += 1;
                        }
                    }
                }
            }
            if delta[5] != 0 {
                g_after = (g_after as i8 + delta[5]).max(0) as u8;
                delta_chips_total += delta[5] as i32;
                delta_gold += delta[5] as i32;
            }
            if self_chips_total + delta_chips_total > 10 {
                stays_same_seat = true;
            } else {
                nobles_elig = count_nobles_triggered_no_bonus(state, self_pl);
                enters_goal = nobles_elig >= 2;
                if nobles_elig == 1 {
                    delta_score = 3;
                }
                stays_same_seat = enters_goal;
            }

            // Closed-form post-return buyable transitions
            let mut new_buy = 0u32;
            let mut lost_buy = 0u32;
            let mut new_max_pts = 0u8;
            for vc in &vis_cards {
                let d_post = closed_form_post_return_deficit(&vc.u, &h_after, g_after);
                if vc.d_old > 0 && d_post == 0 {
                    new_buy += 1;
                    if vc.points > new_max_pts {
                        new_max_pts = vc.points;
                    }
                } else if vc.d_old == 0 && d_post > 0 {
                    lost_buy += 1;
                }
                if vc.is_market && vc.opp_lethal > 0 && a < 60 {
                    // Check if taking these chips starves a lethal opponent
                    let mut denied = false;
                    for off in 1..n {
                        let opp = &state.players[(turn_seat + off) % n];
                        let mut sum_m = 0u16;
                        for c in 0..5 {
                            let uc = vc.cost[c].saturating_sub(opp.bonus[c]);
                            sum_m += uc.saturating_sub(opp.chips[c]) as u16;
                        }
                        if sum_m <= opp.chips[5] as u16 {
                            let nob_o = count_nobles_triggered(state, opp, vc.bonus);
                            if opp.score + vc.points as u16 + if nob_o > 0 { 3 } else { 0 } >= 15 {
                                for c in 0..5 {
                                    if delta[c] > 0 {
                                        let bank_after = state.bank[c].saturating_sub(delta[c] as u8);
                                        let opp_m = vc.cost[c].saturating_sub(opp.bonus[c]).saturating_sub(opp.chips[c]);
                                        if opp_m > 0 && bank_after < opp_m {
                                            denied = true;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if denied {
                        removed_opp_lethal += 1;
                    }
                }
            }
            out_d[d_idx(a, 25)] = (new_buy as f32) / 15.0;
            out_d[d_idx(a, 26)] = (lost_buy as f32) / 15.0;
            out_d[d_idx(a, 27)] = (new_max_pts as f32) / 5.0;
        } else if (66..71).contains(&a) {
            delta_score = 3;
            nobles_elig = 1;
            stays_same_seat = false;
        } else {
            // Pass (71)
            nobles_elig = count_nobles_triggered_no_bonus(state, self_pl);
            enters_goal = nobles_elig >= 2;
            if nobles_elig == 1 {
                delta_score = 3;
            }
            stays_same_seat = enters_goal;
        }

        let total_after = (self_chips_total + delta_chips_total).max(0);
        let overflow_after = (total_after - 10).max(0);
        out_d[d_idx(a, 14)] = (delta_chips_total as f32) / 13.0;
        out_d[d_idx(a, 15)] = (delta_gold as f32) / 5.0;
        out_d[d_idx(a, 16)] = (pay_total as f32) / 13.0;
        out_d[d_idx(a, 17)] = (delta_score as f32) / 8.0;
        out_d[d_idx(a, 18)] = delta_bought;
        out_d[d_idx(a, 19)] = (nobles_elig as f32) / 3.0;
        out_d[d_idx(a, 20)] = if self_pl.score + delta_score >= 15 {
            1.0
        } else {
            0.0
        };
        out_d[d_idx(a, 21)] = if is_last_seat && !stays_same_seat {
            1.0
        } else {
            0.0
        };
        out_d[d_idx(a, 22)] = (overflow_after as f32) / 3.0;
        out_d[d_idx(a, 23)] = (emptied_colors as f32) / 5.0;
        out_d[d_idx(a, 24)] = (broke_double as f32) / 5.0;
        out_d[d_idx(a, 28)] = ((removed_opp_lethal as f32) / 3.0).min(1.0);
        out_d[d_idx(a, 29)] = if a == 65 { 1.0 } else { 0.0 };
        out_d[d_idx(a, 30)] = if enters_goal { 1.0 } else { 0.0 };

        // Col 31: wash_surplus_colors / 5.0 when overflow > 0, else will_advance_turn
        if overflow_after > 0 {
            let mut best_d = u16::MAX;
            for vc in &vis_cards {
                let d0 = closed_form_post_return_deficit(&vc.u, &h_after, g_after);
                if d0 < best_d {
                    best_d = d0;
                }
            }
            let mut surplus = 0u32;
            if best_d < u16::MAX {
                for c in 0..5 {
                    if h_after[c] == 0 {
                        continue;
                    }
                    let mut h_drop = h_after;
                    h_drop[c] -= 1;
                    let mut d_drop_min = u16::MAX;
                    for vc in &vis_cards {
                        let dd = closed_form_post_return_deficit(&vc.u, &h_drop, g_after);
                        if dd < d_drop_min {
                            d_drop_min = dd;
                        }
                    }
                    if d_drop_min == best_d {
                        surplus += 1;
                    }
                }
            }
            out_d[d_idx(a, 31)] = (surplus as f32) / 5.0;
        } else {
            out_d[d_idx(a, 31)] = if stays_same_seat { 0.0 } else { 1.0 };
        }
    }
}

#[inline]
fn count_nobles_triggered_no_bonus(state: &GameState, pl: &PlayerState) -> u8 {
    let mut cnt = 0u8;
    for ni in 0..(state.noble_count as usize) {
        let n = &state.nobles[ni];
        if n.claimed_by >= 0 {
            continue;
        }
        if (0..5).all(|c| pl.bonus[c] >= n.cost[c]) {
            cnt += 1;
        }
    }
    cnt
}

/// Zero-bandwidth in-graph nonlinear interaction `F_nl(a, i)[0..8]`, computed purely from `(X, R, mask)`
/// matching `v3-wire-contract.md` Section 4.2 bit-for-bit with PyTorch and WASM SIMD128.
pub fn compute_fnl_v3(
    x: &[f32],
    r: &[f32],
    mask: &[f32],
    action: usize,
    entity: usize,
) -> [f32; V3_FNL_DIM] {
    let mut out = [0.0f32; V3_FNL_DIM];
    if action >= V3_ACTIONS || entity >= V3_ENTITIES || mask[entity] <= 0.5 {
        return out;
    }

    // ch6: exact single-entity self-pointer bit
    if V3_STATIC_ACT_ENTITY_IDX[action] == entity as i8 {
        out[6] = 1.0;
    }

    let x_idx = |ent: usize, col: usize| -> usize { ent * V3_X_DIM + col };
    let r_idx = |ent: usize, anc: usize, ch: usize| -> usize {
        (ent * V3_R_ANCHORS + anc) * V3_R_DIM + ch
    };

    let is_card = (10..22).contains(&entity) || (27..39).contains(&entity);
    let is_noble = (22..27).contains(&entity);

    // ch0..ch5: take/return actions (30..66) vs visible card entities
    if (30..66).contains(&action) && is_card && x[x_idx(entity, 9)] > 0.5 {
        let delta = &V3_ACTION_DELTA[action];
        let g_0 = (x[x_idx(1, 13)] * 5.0).round() as i32;
        let g_new = (g_0 + delta[5] as i32).max(0);
        let mut total_after = g_new;
        let mut u_raw = g_new;
        let mut opp_deny = 0i32;

        for c in 0..5 {
            let h_self_c = (x[x_idx(5 + c, 9)] * 7.0).round() as i32;
            let bank_c = (x[x_idx(5 + c, 6)] * 7.0).round() as i32;
            let u_c = (r[r_idx(entity, 4 + c, 2)] * 7.0).round() as i32;
            let opp_max_m_c = (r[r_idx(entity, 4 + c, 6)] * 7.0).round() as i32;
            let dc = delta[c] as i32;
            let h_new_c = (h_self_c + dc).max(0);
            total_after += h_new_c;
            u_raw += u_c.min(h_new_c);
            if dc > 0 && opp_max_m_c > 0 && (bank_c - dc) < opp_max_m_c {
                opp_deny += 1;
            }
        }

        let sum_u = (x[x_idx(entity, 31)] * 15.0).round() as i32;
        let d_old = (x[x_idx(entity, 19)] * 10.0).round() as i32;
        let u_eff = if total_after > 10 { u_raw.min(10) } else { u_raw };
        let d_post = (sum_u - u_eff).max(0);

        out[0] = ((d_old - d_post) as f32) / 6.0;
        out[1] = if d_old > 0 && d_post == 0 { 1.0 } else { 0.0 };
        out[2] = if d_old == 0 && d_post > 0 { 1.0 } else { 0.0 };
        out[3] = (d_post as f32) / 10.0;
        out[4] = (opp_deny as f32) / 3.0;
        out[5] = if (1..=3).contains(&d_post) { 1.0 } else { 0.0 };
    }

    // ch7: buy-card bonus synergy cascade
    if action < 12 || (27..30).contains(&action) {
        let src = V3_STATIC_ACT_ENTITY_IDX[action] as usize;
        if src != entity && mask[src] > 0.5 && x[x_idx(src, 9)] > 0.5 {
            if is_card && x[x_idx(entity, 9)] > 0.5 {
                let mut hit = false;
                for c in 0..5 {
                    let b_c = r[r_idx(src, 4 + c, 1)];
                    let u_pos = r[r_idx(entity, 4 + c, 2)] > 0.0;
                    if b_c > 0.5 && u_pos {
                        hit = true;
                        break;
                    }
                }
                if hit {
                    out[7] = 0.5;
                }
            } else if is_noble {
                let mut trig = 0.0f32;
                let mut miss_hit = 0.0f32;
                for c in 0..5 {
                    let b_c = r[r_idx(src, 4 + c, 1)];
                    if b_c > 0.5 {
                        if r[r_idx(entity, 4 + c, 5)] > 0.5 {
                            trig = 1.0;
                        }
                        if r[r_idx(entity, 4 + c, 1)] > 0.0 {
                            miss_hit = 0.5;
                        }
                    }
                }
                out[7] = if trig > 0.0 { 1.0 } else { miss_hit };
            }
        }
    }

    out
}

/// Permute a `v3` sample `(X[39,32], R[39,9,8], D[72,32], mask[39], legal[72])` by `perm_id ∈ 0..120`
/// purely from tensor layout (for verifying strict $S_5$ equivariance).
pub fn permute_v3_tensors(
    x: &[f32],
    r: &[f32],
    d: &[f32],
    mask: &[f32],
    legal: &[u8],
    perm_id: usize,
) -> (Vec<f32>, Vec<f32>, Vec<f32>, Vec<f32>, [u8; V3_ACTIONS]) {
    let mut xo = x.to_vec();
    let mut ro = r.to_vec();
    let mut do_ = d.to_vec();
    let mo = mask.to_vec();
    let mut lo = [0u8; V3_ACTIONS];
    if perm_id == 0 {
        lo.copy_from_slice(legal);
        return (xo, ro, do_, mo, lo);
    }
    let perm = &PERMS_120[perm_id];
    let act_map = &crate::symmetry::ACTION_PERM_120[perm_id];

    // X: permute rows 5..10 only
    for old_c in 0..5 {
        let new_c = perm[old_c] as usize;
        let src = (5 + old_c) * V3_X_DIM;
        let dst = (5 + new_c) * V3_X_DIM;
        xo[dst..dst + V3_X_DIM].copy_from_slice(&x[src..src + V3_X_DIM]);
    }
    // R: permute entity rows 5..10 AND anchor cols 4..9
    for e in 0..V3_ENTITIES {
        let new_e = if (5..10).contains(&e) {
            5 + perm[e - 5] as usize
        } else {
            e
        };
        for a in 0..V3_R_ANCHORS {
            let new_a = if (4..9).contains(&a) {
                4 + perm[a - 4] as usize
            } else {
                a
            };
            let src = (e * V3_R_ANCHORS + a) * V3_R_DIM;
            let dst = (new_e * V3_R_ANCHORS + new_a) * V3_R_DIM;
            ro[dst..dst + V3_R_DIM].copy_from_slice(&r[src..src + V3_R_DIM]);
        }
    }
    // D & legal: permute rows by ACTION_PERM_120
    for old_a in 0..V3_ACTIONS {
        let new_a = act_map[old_a] as usize;
        lo[new_a] = legal[old_a];
        let src = old_a * V3_D_DIM;
        let dst = new_a * V3_D_DIM;
        do_[dst..dst + V3_D_DIM].copy_from_slice(&d[src..src + V3_D_DIM]);
    }
    (xo, ro, do_, mo, lo)
}

//! Privacy-sanitized, S_5-equivariant entity observation encoder.
//! Outputs `[34, 32]` f32 tokens + `[34]` f32 token mask.
//! Strictly never accesses `state.decks` card contents or opponent blind reserved card internals.

use crate::catalog::CARD_CATALOG;
use crate::rules::{Card, GameState, Phase, PlayerState};
use crate::symmetry::{OBS_DIM, OBS_TOKENS, PERMS_120};

pub const ENCODER_VERSION_V1: u8 = 1;
pub const ENCODER_VERSION_V15: u8 = 15;

#[inline]
fn encode_card_features(
    dst: &mut [f32],
    card: &Card,
    ref_player: &PlayerState,
    state: &GameState,
    is_visible: bool,
) {
    // [11..14]: tier one-hot (public even for opponent blind reserves)
    dst[11 + (card.tier as usize).min(2)] = 1.0;

    if !is_visible {
        // [24]: is_blind_hidden = 1.0; all other card face features remain 0.0
        dst[24] = 1.0;
        return;
    }

    // [0..5]: cost / 7.0
    let mut shortage_sum = 0u16;
    for c in 0..5 {
        dst[c] = (card.cost[c] as f32) / 7.0;
        let discounted = card.cost[c].saturating_sub(ref_player.bonus[c]);
        let short = discounted.saturating_sub(ref_player.chips[c]);
        dst[14 + c] = (short as f32) / 7.0;
        shortage_sum += short as u16;
    }

    // [5..10]: bonus one-hot
    dst[5 + (card.bonus as usize).min(4)] = 1.0;

    // [10]: points / 5.0
    dst[10] = (card.points as f32) / 5.0;

    // [19]: total_deficit / 10.0
    let gold = ref_player.chips[5] as u16;
    let deficit = shortage_sum.saturating_sub(gold);
    dst[19] = (deficit as f32) / 10.0;

    // [20]: can_buy_now
    dst[20] = if deficit == 0 { 1.0 } else { 0.0 };

    // [21]: gold_needed / 5.0
    let gold_needed = shortage_sum.min(gold);
    dst[21] = (gold_needed as f32) / 5.0;

    // [22]: triggers_noble (buying this card satisfies at least 1 unclaimed noble)
    let mut triggers_noble = false;
    for ni in 0..(state.noble_count as usize) {
        let noble = &state.nobles[ni];
        if noble.claimed_by >= 0 {
            continue;
        }
        let mut ok = true;
        for c in 0..5 {
            let b = ref_player.bonus[c] + u8::from(c == card.bonus as usize);
            if b < noble.cost[c] {
                ok = false;
                break;
            }
        }
        if ok {
            triggers_noble = true;
            break;
        }
    }
    dst[22] = if triggers_noble { 1.0 } else { 0.0 };

    // [23]: reaches_15
    let gain = card.points as u16 + if triggers_noble { 3 } else { 0 };
    dst[23] = if ref_player.score + gain >= 15 { 1.0 } else { 0.0 };
}

#[inline]
fn player_triggers_noble(state: &GameState, pl: &PlayerState, bonus_color: u8) -> bool {
    for ni in 0..(state.noble_count as usize) {
        let noble = &state.nobles[ni];
        if noble.claimed_by >= 0 {
            continue;
        }
        let mut ok = true;
        for c in 0..5 {
            let b = pl.bonus[c] + u8::from(c == bonus_color as usize);
            if b < noble.cost[c] {
                ok = false;
                break;
            }
        }
        if ok {
            return true;
        }
    }
    false
}

#[inline]
fn player_card_deficit(card: &Card, pl: &PlayerState) -> u16 {
    let mut shortage_sum = 0u16;
    for c in 0..5 {
        let discounted = card.cost[c].saturating_sub(pl.bonus[c]);
        shortage_sum += discounted.saturating_sub(pl.chips[c]) as u16;
    }
    shortage_sum.saturating_sub(pl.chips[5] as u16)
}

/// Encode `state` from `state.turn`'s perspective into `out_obs[34*32]` and `out_mask[34]`
/// using legacy `encoder_version = 1`.
pub fn encode_state(state: &GameState, out_obs: &mut [f32], out_mask: &mut [f32]) {
    encode_state_v(state, out_obs, out_mask, ENCODER_VERSION_V1);
}

/// Encode `state` with explicit `encoder_version` (`1` for legacy v1, `15` for v1.5).
/// Strictly never accesses `state.decks` card contents or opponent blind reserved card faces.
pub fn encode_state_v(
    state: &GameState,
    out_obs: &mut [f32],
    out_mask: &mut [f32],
    encoder_version: u8,
) {
    debug_assert_eq!(out_obs.len(), OBS_TOKENS * OBS_DIM);
    debug_assert_eq!(out_mask.len(), OBS_TOKENS);
    let is_v15 = encoder_version >= ENCODER_VERSION_V15;

    out_obs.fill(0.0);
    out_mask.fill(0.0);

    let n_players = state.player_count as usize;
    let turn_seat = state.turn as usize;
    let self_player = &state.players[turn_seat];

    // --- Token 0: Global ---
    out_mask[0] = 1.0;
    for c in 0..5 {
        out_obs[c] = (state.bank[c] as f32) / 7.0;
        out_obs[16 + c] = if state.bank[c] >= 4 { 1.0 } else { 0.0 };
    }
    out_obs[5] = (state.bank[5] as f32) / 5.0;
    out_obs[6] = (state.decks[0].len as f32) / 40.0;
    out_obs[7] = (state.decks[1].len as f32) / 30.0;
    out_obs[8] = (state.decks[2].len as f32) / 20.0;
    out_obs[9 + (n_players - 2)] = 1.0;
    out_obs[12] = ((state.round.saturating_sub(1) as f32) / 30.0).min(1.0);
    out_obs[13] = if state.endgame_triggered { 1.0 } else { 0.0 };
    out_obs[14] = ((n_players - 1 - turn_seat) as f32) / 3.0;
    out_obs[15] = match state.phase {
        Phase::Act => 0.0,
        Phase::Return => 0.5,
        Phase::Goal => 1.0,
    };
    let excess = self_player.total_chips().saturating_sub(10);
    out_obs[21] = (excess as f32) / 3.0;

    if is_v15 {
        // Publicly inferable residual deck statistics (strictly NEVER reads `state.decks` cards
        // or opponent blind reserve faces). Uses public catalog minus visible market, bought cards,
        // own reserves, and opponents' public reserves.
        let mut seen_mask: u128 = 0;
        for t in 0..3 {
            for s in 0..4 {
                if let Some(card) = state.market[t][s] {
                    seen_mask |= 1u128 << card.id;
                }
            }
        }
        for p_idx in 0..n_players {
            let pl = &state.players[p_idx];
            seen_mask |= pl.bought_mask;
            for r in 0..(pl.reserve_len as usize) {
                let card = pl.reserve[r];
                if p_idx == turn_seat || !card.blind {
                    seen_mask |= 1u128 << card.id;
                }
            }
        }
        let perm = &PERMS_120[state.perm_id as usize];
        let mut rem_t0_hi = 0u32;
        let mut rem_t1_hi = 0u32;
        let mut rem_t2_hi = 0u32;
        let mut rem_big3 = 0u32;
        let mut rem_total = 0u32;
        let mut rem_bonus = [0u32; 5];
        for def in &CARD_CATALOG {
            if (seen_mask & (1u128 << def.id)) != 0 {
                continue;
            }
            rem_total += 1;
            match def.tier {
                0 => {
                    if def.points >= 1 {
                        rem_t0_hi += 1;
                    }
                }
                1 => {
                    if def.points >= 2 {
                        rem_t1_hi += 1;
                    }
                }
                _ => {
                    if def.points >= 4 {
                        rem_t2_hi += 1;
                    }
                }
            }
            if def.points >= 3 {
                rem_big3 += 1;
            }
            let b_perm = perm[def.bonus as usize] as usize;
            rem_bonus[b_perm] += 1;
        }
        // Global [22..32] (10 slots previously zero-padded in v1)
        out_obs[22] = (rem_t0_hi as f32) / 5.0;
        out_obs[23] = (rem_t1_hi as f32) / 20.0;
        out_obs[24] = (rem_t2_hi as f32) / 15.0;
        for c in 0..5 {
            out_obs[25 + c] = (rem_bonus[c] as f32) / 18.0;
        }
        out_obs[30] = (rem_big3 as f32) / 25.0;
        out_obs[31] = (rem_total as f32) / 90.0;
    }

    // --- Tokens 1..13: Market Cards ---
    for t in 0..3 {
        for s in 0..4 {
            let slot = 1 + t * 4 + s;
            if let Some(ref card) = state.market[t][s] {
                out_mask[slot] = 1.0;
                let base = slot * OBS_DIM;
                encode_card_features(
                    &mut out_obs[base..base + OBS_DIM],
                    card,
                    self_player,
                    state,
                    true,
                );
                if is_v15 {
                    // Market [25..32]: explicit opponent threat summary (all S_5-invariant)
                    let mut min_opp_def = u16::MAX;
                    let mut any_opp_can_buy = false;
                    let mut any_opp_lethal = false;
                    let mut any_opp_noble = false;
                    let mut any_opp_1away_lethal = false;
                    let mut nearest_threat_off = 0usize;
                    let mut opps_within_2 = 0u16;
                    for off in 1..n_players {
                        let opp = &state.players[(turn_seat + off) % n_players];
                        let d = player_card_deficit(card, opp);
                        let nob = player_triggers_noble(state, opp, card.bonus);
                        let gain = card.points as u16 + if nob { 3 } else { 0 };
                        let reaches_15 = opp.score + gain >= 15;
                        if d < min_opp_def {
                            min_opp_def = d;
                        }
                        if d == 0 {
                            any_opp_can_buy = true;
                            if reaches_15 {
                                any_opp_lethal = true;
                            }
                        }
                        if d <= 1 && reaches_15 {
                            any_opp_1away_lethal = true;
                        }
                        if d <= 1 && nearest_threat_off == 0 {
                            nearest_threat_off = off;
                        }
                        if d <= 2 {
                            opps_within_2 += 1;
                        }
                        if nob {
                            any_opp_noble = true;
                        }
                    }
                    let def_norm = if min_opp_def == u16::MAX {
                        1.0
                    } else {
                        ((min_opp_def as f32) / 10.0).min(1.0)
                    };
                    out_obs[base + 25] = def_norm;
                    out_obs[base + 26] = if any_opp_can_buy { 1.0 } else { 0.0 };
                    out_obs[base + 27] = if any_opp_lethal { 1.0 } else { 0.0 };
                    out_obs[base + 28] = if any_opp_noble { 1.0 } else { 0.0 };
                    out_obs[base + 29] = if nearest_threat_off > 0 {
                        1.0 - ((nearest_threat_off - 1) as f32) / 3.0
                    } else {
                        0.0
                    };
                    out_obs[base + 30] = (opps_within_2 as f32) / 3.0;
                    out_obs[base + 31] = if any_opp_1away_lethal { 1.0 } else { 0.0 };
                }
            }
        }
    }

    // --- Tokens 13..18: Unclaimed Nobles ---
    for ni in 0..(state.noble_count as usize) {
        let noble = &state.nobles[ni];
        if noble.claimed_by >= 0 {
            continue;
        }
        let slot = 13 + ni;
        out_mask[slot] = 1.0;
        let base = slot * OBS_DIM;
        let mut self_dist = 0u16;
        for c in 0..5 {
            out_obs[base + c] = (noble.cost[c] as f32) / 4.0;
            let miss = noble.cost[c].saturating_sub(self_player.bonus[c]);
            out_obs[base + 5 + c] = (miss as f32) / 4.0;
            self_dist += miss as u16;
        }
        out_obs[base + 10] = (self_dist as f32) / 9.0;

        let mut min_opp_dist = 9u16;
        for off in 1..n_players {
            let opp = &state.players[(turn_seat + off) % n_players];
            let mut d = 0u16;
            for c in 0..5 {
                d += noble.cost[c].saturating_sub(opp.bonus[c]) as u16;
            }
            if d < min_opp_dist {
                min_opp_dist = d;
            }
        }
        out_obs[base + 11] = (min_opp_dist as f32) / 9.0;
        out_obs[base + 12] = 1.0;
    }

    // --- Tokens 18..22: Players (relative order self, +1, +2, +3) ---
    let mut max_score = 0u16;
    for i in 0..n_players {
        if state.players[i].score > max_score {
            max_score = state.players[i].score;
        }
    }

    for off in 0..n_players {
        let seat = (turn_seat + off) % n_players;
        let pl = &state.players[seat];
        let slot = 18 + off;
        out_mask[slot] = 1.0;
        let base = slot * OBS_DIM;
        for c in 0..5 {
            out_obs[base + c] = (pl.chips[c] as f32) / 7.0;
            out_obs[base + 6 + c] = (pl.bonus[c] as f32) / 7.0;
        }
        out_obs[base + 5] = (pl.chips[5] as f32) / 5.0;
        out_obs[base + 11] = (pl.score as f32) / 15.0;
        out_obs[base + 12] = (pl.bought as f32) / 20.0;
        out_obs[base + 13] = (pl.honors_count as f32) / 3.0;
        let total_chips = pl.total_chips() as i32;
        out_obs[base + 14] = ((10 - total_chips) as f32) / 10.0;
        out_obs[base + 15] = (15u16.saturating_sub(pl.score) as f32) / 15.0;
        out_obs[base + 16] = (pl.reserve_len as f32) / 3.0;
        out_obs[base + 17] = (pl.total_bonus() as f32) / 20.0;
        out_obs[base + 18] = (total_chips as f32) / 10.0;
        out_obs[base + 19] = if max_score > 0 && pl.score == max_score {
            1.0
        } else {
            0.0
        };
        out_obs[base + 20 + off] = 1.0;
        if is_v15 {
            // Player [24..32]: last public action intent (buy/take/reserve one-hot + take vec)
            match pl.last_action_kind {
                1 => out_obs[base + 24] = 1.0,
                2 => out_obs[base + 25] = 1.0,
                3 => out_obs[base + 26] = 1.0,
                _ => {}
            }
            for c in 0..5 {
                out_obs[base + 27 + c] = (pl.last_take_vec[c] as f32) / 2.0;
            }
        }
    }

    // --- Tokens 22..34: Reserved Cards (4 players x 3 slots) ---
    for off in 0..n_players {
        let seat = (turn_seat + off) % n_players;
        let pl = &state.players[seat];
        for r in 0..(pl.reserve_len as usize) {
            let card = &pl.reserve[r];
            let slot = 22 + off * 3 + r;
            out_mask[slot] = 1.0;
            let base = slot * OBS_DIM;
            let is_visible = off == 0 || !card.blind;
            encode_card_features(
                &mut out_obs[base..base + OBS_DIM],
                card,
                pl,
                state,
                is_visible,
            );
            out_obs[base + 25 + off] = 1.0;
            out_obs[base + 29] = if off == 0 && card.blind { 1.0 } else { 0.0 };
        }
    }
}

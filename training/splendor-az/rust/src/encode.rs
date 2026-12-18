//! Privacy-sanitized, S_5-equivariant entity observation encoder.
//! Outputs `[34, 32]` f32 tokens + `[34]` f32 token mask.
//! Strictly never accesses `state.decks` card contents or opponent blind reserved card internals.

use crate::rules::{Card, GameState, Phase, PlayerState};
use crate::symmetry::{OBS_DIM, OBS_TOKENS};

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

/// Encode `state` from `state.turn`'s perspective into `out_obs[34*32]` and `out_mask[34]`.
pub fn encode_state(state: &GameState, out_obs: &mut [f32], out_mask: &mut [f32]) {
    debug_assert_eq!(out_obs.len(), OBS_TOKENS * OBS_DIM);
    debug_assert_eq!(out_mask.len(), OBS_TOKENS);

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

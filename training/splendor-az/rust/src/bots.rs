//! Three external examiner bots (+ RandomBot) for breaking the self-play echo chamber:
//! 1. BigCardRushBot: skips 0-pt Tier 1 cards, accumulates gems & reserves gold to rush 2/3-tier big cards.
//! 2. HateDraftBot: actively tracks opponents' 0-2 step threats and reserves/denies key cards & scarce gems.
//! 3. StrongRuleBot: balanced discount + noble + late-game pivot + opponent blocking baseline.

use crate::rng::Rng;
use crate::rules::{Card, GameState, Phase, PlayerState};
use crate::symmetry::{ACTION_SIZE, PAIR_LIST, TRIPLE_LIST};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum BotKind {
    ExternalModel = 0,
    BigCardRush = 1,
    HateDraft = 2,
    StrongRule = 3,
    Random = 4,
    FocusFire = 5,
    MinimalistRush = 6,
    ColorLock = 7,
}

impl BotKind {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::ExternalModel),
            1 => Some(Self::BigCardRush),
            2 => Some(Self::HateDraft),
            3 => Some(Self::StrongRule),
            4 => Some(Self::Random),
            5 => Some(Self::FocusFire),
            6 => Some(Self::MinimalistRush),
            7 => Some(Self::ColorLock),
            _ => None,
        }
    }
}

#[inline]
fn card_shortage(cost: &[u8; 5], bonus: &[u8; 5], chips: &[u8; 6]) -> ([u8; 5], u16) {
    let mut rem = [0u8; 5];
    let mut sum_rem = 0u16;
    for c in 0..5 {
        let need = cost[c].saturating_sub(bonus[c]);
        let miss = need.saturating_sub(chips[c]);
        rem[c] = miss;
        sum_rem += miss as u16;
    }
    (rem, sum_rem)
}

#[inline]
fn card_deficit(cost: &[u8; 5], bonus: &[u8; 5], chips: &[u8; 6]) -> u16 {
    let (_, sum_rem) = card_shortage(cost, bonus, chips);
    sum_rem.saturating_sub(chips[5] as u16)
}

#[inline]
fn triggers_noble(state: &GameState, pl: &PlayerState, bonus_color: u8) -> bool {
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
            return true;
        }
    }
    false
}

#[inline]
fn collect_visible_cards(state: &GameState, seat: usize) -> ([Option<Card>; 15], usize) {
    let mut out = [None; 15];
    let mut len = 0usize;
    for t in 0..3 {
        for s in 0..4 {
            if let Some(c) = state.market[t][s] {
                out[len] = Some(c);
                len += 1;
            }
        }
    }
    let p = &state.players[seat];
    for r in 0..(p.reserve_len as usize) {
        out[12 + r] = Some(p.reserve[r]);
    }
    (out, len)
}

#[inline]
fn action_card(state: &GameState, seat: usize, action: usize) -> Option<Card> {
    if action < 12 {
        state.market[action / 4][action % 4]
    } else if action < 24 {
        let idx = action - 12;
        state.market[idx / 4][idx % 4]
    } else if action < 30 {
        let r = action - 27;
        let p = &state.players[seat];
        if r < p.reserve_len as usize {
            Some(p.reserve[r])
        } else {
            None
        }
    } else {
        None
    }
}

#[inline]
fn apply_take_to_chips(chips: &[u8; 6], action: usize) -> Option<[u8; 6]> {
    let mut next = *chips;
    if (30..35).contains(&action) {
        next[action - 30] += 1;
    } else if (35..45).contains(&action) {
        let (a, b) = PAIR_LIST[action - 35];
        next[a as usize] += 1;
        next[b as usize] += 1;
    } else if (45..55).contains(&action) {
        let (a, b, c) = TRIPLE_LIST[action - 45];
        next[a as usize] += 1;
        next[b as usize] += 1;
        next[c as usize] += 1;
    } else if (55..60).contains(&action) {
        next[action - 55] += 2;
    } else {
        return None;
    }
    Some(next)
}

#[inline]
fn take_count(action: usize) -> f32 {
    if (30..35).contains(&action) {
        1.0
    } else if (35..45).contains(&action) || (55..60).contains(&action) {
        2.0
    } else if (45..55).contains(&action) {
        3.0
    } else {
        0.0
    }
}

pub fn choose_bot_action(bot: BotKind, state: &GameState, rng: &mut Rng) -> usize {
    choose_bot_action_with_target(bot, state, rng, None)
}

pub fn choose_bot_action_with_target(
    bot: BotKind,
    state: &GameState,
    rng: &mut Rng,
    target_seat: Option<usize>,
) -> usize {
    let mut mask = [0u8; ACTION_SIZE];
    let legal_cnt = state.legal_mask(&mut mask);
    debug_assert!(legal_cnt > 0);
    if legal_cnt == 1 {
        return mask.iter().position(|&m| m == 1).unwrap();
    }

    match bot {
        BotKind::Random => {
            let pick = rng.gen_usize(legal_cnt);
            let mut seen = 0usize;
            for a in 0..ACTION_SIZE {
                if mask[a] == 1 {
                    if seen == pick {
                        return a;
                    }
                    seen += 1;
                }
            }
            0
        }
        BotKind::BigCardRush => decide_big_card_rush(state, &mask),
        BotKind::HateDraft => decide_hate_draft(state, &mask),
        BotKind::StrongRule | BotKind::ExternalModel => decide_strong_rule(state, &mask),
        BotKind::FocusFire => decide_focus_fire(state, &mask, target_seat),
        BotKind::MinimalistRush => decide_minimalist_rush(state, &mask),
        BotKind::ColorLock => decide_color_lock(state, &mask),
    }
}

// ============================================================================
// Examiner 1: BigCardRushBot (大牌直冲速攻考官)
// ============================================================================

fn decide_big_card_rush(state: &GameState, mask: &[u8; ACTION_SIZE]) -> usize {
    let seat = state.turn as usize;
    let p = &state.players[seat];

    if state.phase == Phase::Goal {
        return mask.iter().position(|&m| m == 1).unwrap();
    }

    // Build target values across market (0..12) and own reserve (12..15)
    let mut target_cards: Vec<(usize, Card, f32, u16)> = Vec::with_capacity(15);
    for t in 0..3 {
        for s in 0..4 {
            if let Some(c) = state.market[t][s] {
                let d = card_deficit(&c.cost, &p.bonus, &p.chips);
                let val = rush_target_value(state, p, &c, d, false);
                target_cards.push((t * 4 + s, c, val, d));
            }
        }
    }
    for r in 0..(p.reserve_len as usize) {
        let c = p.reserve[r];
        let d = card_deficit(&c.cost, &p.bonus, &p.chips);
        let val = rush_target_value(state, p, &c, d, true);
        target_cards.push((27 + r, c, val, d));
    }

    let chip_progress = |chips: &[u8; 6]| -> f32 {
        let mut gains = [0.0f32; 15];
        let mut g_len = 0usize;
        for &(_, ref c, val, cur_def) in &target_cards {
            if c.points == 0 && !triggers_noble(state, p, c.bonus) {
                continue;
            }
            let next_def = card_deficit(&c.cost, &p.bonus, chips);
            let prog = val.max(1.0) * (1.0 / (1.0 + next_def as f32) - 1.0 / (1.0 + cur_def as f32));
            gains[g_len] = prog;
            g_len += 1;
        }
        if state.phase == Phase::Return {
            return gains[..g_len].iter().sum();
        }
        // Account for overflow return penalty if > 10 chips
        let total_next: u16 = chips.iter().map(|&x| x as u16).sum();
        let overflow_pen = if total_next > 10 {
            (total_next - 10) as f32 * 2.5
        } else {
            0.0
        };
        gains[..g_len].sort_by(|a, b| b.total_cmp(a));
        let top0 = if g_len > 0 { gains[0] } else { 0.0 };
        let top1 = if g_len > 1 { gains[1] } else { 0.0 };
        top0 + 0.35 * top1 - overflow_pen
    };

    let mut best_act = 0usize;
    let mut best_score = f32::NEG_INFINITY;

    for a in 0..ACTION_SIZE {
        if mask[a] == 0 {
            continue;
        }
        let s = match state.phase {
            Phase::Return => {
                let c = a - 60;
                let mut next = p.chips;
                next[c] -= 1;
                let gold_pen = if c == 5 { -200.0 } else { 0.0 };
                let keep_tie = if c < 5 { (p.chips[c] as f32) * 0.02 } else { 0.0 };
                chip_progress(&next) + gold_pen + keep_tie
            }
            Phase::Act => {
                if a < 12 || (27..30).contains(&a) {
                    let card = action_card(state, seat, a).unwrap();
                    let nob = triggers_noble(state, p, card.bonus);
                    let gained = card.points as u16 + if nob { 3 } else { 0 };
                    if p.score + gained >= 15 {
                        10_000.0 + (gained as f32) * 20.0 + if a >= 27 { 0.5 } else { 0.0 }
                    } else {
                        let pay = p.pay_amounts(&card);
                        let pay_total: u16 = pay.iter().map(|&x| x as u16).sum();
                        if card.points >= 2 || nob {
                            let res_bonus = if a >= 27 { 8.0 } else { 0.0 };
                            80.0 + (gained as f32) * 26.0 - (pay_total as f32) * 1.2 + res_bonus
                        } else if card.points == 1 {
                            let cost_sum: u16 = card.cost.iter().map(|&x| x as u16).sum();
                            if cost_sum <= 4 || p.score >= 12 {
                                42.0 - (pay_total as f32) * 1.5
                            } else {
                                20.0 - (pay_total as f32) * 1.5
                            }
                        } else {
                            // 0-point Tier 1 card: skip unless ultra cheap bridge to big card or hand is nearly full and bank-locked
                            let opens_big = opens_big_card_route(p, &card, &pay, &target_cards);
                            if opens_big && p.bought <= 3 {
                                18.0
                            } else if p.total_chips() >= 8 && pay_total <= 4 {
                                11.0 - (pay_total as f32) * 0.5
                            } else {
                                -35.0
                            }
                        }
                    }
                } else if (12..24).contains(&a) {
                    let card = action_card(state, seat, a).unwrap();
                    let buy_idx = a - 12;
                    if mask[buy_idx] == 1 {
                        -10.0
                    } else {
                        let d = card_deficit(&card.cost, &p.bonus, &p.chips);
                        let can_gold = state.bank[5] > 0 && p.total_chips() < 10;
                        let slot_pen = (p.reserve_len as f32) * 8.0;
                        if card.points >= 3 && d <= 2 && can_gold {
                            let mut next = p.chips;
                            next[5] += 1;
                            24.0 + (card.points as f32 - 2.0) * 10.0 + chip_progress(&next) * 0.6
                                - (d as f32) * 4.0
                                - slot_pen
                        } else if card.points >= 4 && d <= 3 && can_gold && p.reserve_len == 0 {
                            18.0 + (card.points as f32) * 3.0 - (d as f32) * 2.0
                        } else {
                            -12.0
                        }
                    }
                } else if (24..27).contains(&a) {
                    -40.0
                } else if let Some(next_chips) = apply_take_to_chips(&p.chips, a) {
                    let cnt = take_count(a);
                    let same2_bonus = if (55..60).contains(&a) {
                        let c = a - 55;
                        let big_needs = target_cards
                            .iter()
                            .filter(|&&(_, ref card, _, d)| card.points >= 2 && d <= 5 && card.cost[c].saturating_sub(p.bonus[c]) >= 4)
                            .count();
                        if big_needs > 0 { 2.5 } else { 0.0 }
                    } else {
                        0.0
                    };
                    10.0 + chip_progress(&next_chips) + cnt * 0.9 + same2_bonus
                } else {
                    -100.0
                }
            }
            Phase::Goal => 0.0,
        };

        if s > best_score {
            best_score = s;
            best_act = a;
        }
    }
    best_act
}

fn rush_target_value(state: &GameState, p: &PlayerState, c: &Card, deficit: u16, is_reserved: bool) -> f32 {
    if c.points == 0 && !triggers_noble(state, p, c.bonus) {
        return 0.0;
    }
    let nob = if triggers_noble(state, p, c.bonus) { 3.0 } else { 0.0 };
    let eff_pts = c.points as f32 + nob;
    let res_bonus = if is_reserved { 6.0 } else { 0.0 };
    let finish_bonus = if p.score + eff_pts as u16 >= 15 { 18.0 } else { 0.0 };
    eff_pts * 14.0 + (c.tier as f32) * 3.0 + res_bonus + finish_bonus - (deficit as f32) * 2.5
}

fn opens_big_card_route(
    p: &PlayerState,
    card: &Card,
    pay: &[u8; 6],
    targets: &[(usize, Card, f32, u16)],
) -> bool {
    let pay_sum: u16 = pay.iter().map(|&x| x as u16).sum();
    if pay_sum > 2 {
        return false;
    }
    let mut rem_chips = p.chips;
    for c in 0..6 {
        rem_chips[c] -= pay[c];
    }
    let mut next_bonus = p.bonus;
    next_bonus[card.bonus as usize] += 1;
    targets.iter().any(|&(_, ref goal, _, cur_def)| {
        goal.points >= 2
            && cur_def > 0
            && goal.cost[card.bonus as usize] > p.bonus[card.bonus as usize]
            && card_deficit(&goal.cost, &next_bonus, &rem_chips) == 0
    })
}

// ============================================================================
// Examiner 2: HateDraftBot (极限卡位预留考官)
// ============================================================================

fn decide_hate_draft(state: &GameState, mask: &[u8; ACTION_SIZE]) -> usize {
    let seat = state.turn as usize;
    let n = state.player_count as usize;
    let p = &state.players[seat];

    if state.phase == Phase::Goal {
        return mask.iter().position(|&m| m == 1).unwrap();
    }

    // Scan opponent critical threats on market cards (buyable-now big/winning cards or 1-away 4/5-pt cards)
    let mut market_threat = [0.0f32; 12];
    let mut market_critical = [false; 12];
    let mut color_block = [0.0f32; 5];

    for off in 1..n {
        let opp = &state.players[(seat + off) % n];
        for t in 0..3 {
            for s in 0..4 {
                if let Some(card) = state.market[t][s] {
                    let (rem, _) = card_shortage(&card.cost, &opp.bonus, &opp.chips);
                    let opp_def = card_deficit(&card.cost, &opp.bonus, &opp.chips);
                    let opp_nob = triggers_noble(state, opp, card.bonus);
                    let opp_wins = opp.score + card.points as u16 + if opp_nob { 3 } else { 0 } >= 15;
                    let idx = t * 4 + s;

                    let is_crit = (opp_wins && opp_def <= 1)
                        || (opp_def == 0 && (card.points >= 3 || opp_nob));
                    let is_threat = is_crit
                        || (opp_def == 0 && card.points >= 2)
                        || (opp_def == 1 && card.points >= 4)
                        || (opp_def <= 1 && opp.score >= 11 && card.points >= 2);

                    if !is_threat {
                        continue;
                    }
                    let threat = (if opp_def == 0 { 22.0 } else { 10.0 })
                        + (card.points as f32) * 5.0
                        + if opp_nob { 14.0 } else { 0.0 }
                        + if opp_wins { 48.0 } else { 0.0 };
                    if threat > market_threat[idx] {
                        market_threat[idx] = threat;
                    }
                    if is_crit {
                        market_critical[idx] = true;
                    }
                    if opp_def > 0 {
                        for c in 0..5 {
                            if rem[c] > 0 && state.bank[c] <= 2 {
                                let b = (threat * 0.15).min(6.0);
                                if b > color_block[c] {
                                    color_block[c] = b;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let (vis_cards, _) = collect_visible_cards(state, seat);
    let mut own_val = [0.0f32; 15];
    let mut own_def = [0u16; 15];
    for i in 0..15 {
        if let Some(c) = vis_cards[i] {
            own_def[i] = card_deficit(&c.cost, &p.bonus, &p.chips);
            own_val[i] = rush_target_value(state, p, &c, own_def[i], i >= 12) * 0.55
                + strong_card_value(state, p, &c, i >= 12) * 0.6;
        }
    }

    let chip_progress = |chips: &[u8; 6]| -> f32 {
        let mut gains = [0.0f32; 15];
        let mut g_len = 0usize;
        for i in 0..15 {
            if let Some(c) = vis_cards[i] {
                let next_d = card_deficit(&c.cost, &p.bonus, chips);
                gains[g_len] =
                    own_val[i].max(1.0) * (1.0 / (1.0 + next_d as f32) - 1.0 / (1.0 + own_def[i] as f32));
                g_len += 1;
            }
        }
        if state.phase == Phase::Return {
            return gains[..g_len].iter().sum();
        }
        let total_next: u16 = chips.iter().map(|&x| x as u16).sum();
        let overflow_pen = if total_next > 10 {
            (total_next - 10) as f32 * 2.0
        } else {
            0.0
        };
        gains[..g_len].sort_by(|a, b| b.total_cmp(a));
        let top0 = if g_len > 0 { gains[0] } else { 0.0 };
        let top1 = if g_len > 1 { gains[1] } else { 0.0 };
        top0 + 0.3 * top1 - overflow_pen
    };

    let mut best_act = 0usize;
    let mut best_score = f32::NEG_INFINITY;

    for a in 0..ACTION_SIZE {
        if mask[a] == 0 {
            continue;
        }
        let s = match state.phase {
            Phase::Return => {
                let c = a - 60;
                let mut next = p.chips;
                next[c] -= 1;
                chip_progress(&next) + if c == 5 { -180.0 } else { (p.chips[c] as f32) * 0.02 }
            }
            Phase::Act => {
                if a < 12 || (27..30).contains(&a) {
                    let card = action_card(state, seat, a).unwrap();
                    let nob = triggers_noble(state, p, card.bonus);
                    let gained = card.points as u16 + if nob { 3 } else { 0 };
                    if p.score + gained >= 15 {
                        10_000.0 + (gained as f32) * 20.0
                    } else {
                        let idx = if a < 12 { a } else { 12 + (a - 27) };
                        let threat = if a < 12 { market_threat[a] } else { 0.0 };
                        let pt_bias = if gained == 0 && threat == 0.0 && p.bought >= 3 {
                            -12.0
                        } else {
                            (gained as f32) * 8.0
                        };
                        32.0 + own_val[idx] + threat * 0.8 + pt_bias + if a >= 27 { 5.0 } else { 0.0 }
                    }
                } else if (12..24).contains(&a) {
                    let idx = a - 12;
                    if mask[idx] == 1 {
                        -10.0
                    } else {
                        let threat = market_threat[idx];
                        let is_crit = market_critical[idx];
                        let can_gold = state.bank[5] > 0 && p.total_chips() < 10;
                        let gold_bonus = if can_gold { 10.0 } else { 0.0 };
                        let slot_pen = (p.reserve_len as f32) * 14.0;
                        let card = action_card(state, seat, a).unwrap();
                        if is_crit && (p.reserve_len < 2 || threat >= 65.0) {
                            threat * 0.95 + gold_bonus - slot_pen - (own_def[idx] as f32) * 2.0
                        } else if threat > 0.0 && p.reserve_len == 0 && can_gold && own_def[idx] <= 4 {
                            threat * 0.7 + gold_bonus - (own_def[idx] as f32) * 2.5
                        } else if card.points >= 3 && own_def[idx] <= 3 && can_gold && p.reserve_len < 2 {
                            16.0 + (card.points as f32) * 3.0 - slot_pen * 0.5
                        } else {
                            -12.0
                        }
                    }
                } else if (24..27).contains(&a) {
                    -30.0
                } else if let Some(next_chips) = apply_take_to_chips(&p.chips, a) {
                    let block = max_take_block(&color_block, a);
                    6.0 + chip_progress(&next_chips) + take_count(a) * 0.8 + block
                } else {
                    -100.0
                }
            }
            Phase::Goal => 0.0,
        };
        if s > best_score {
            best_score = s;
            best_act = a;
        }
    }
    best_act
}

fn max_take_block(color_block: &[f32; 5], action: usize) -> f32 {
    if (30..35).contains(&action) {
        color_block[action - 30]
    } else if (35..45).contains(&action) {
        let (a, b) = PAIR_LIST[action - 35];
        color_block[a as usize].max(color_block[b as usize])
    } else if (45..55).contains(&action) {
        let (a, b, c) = TRIPLE_LIST[action - 45];
        color_block[a as usize]
            .max(color_block[b as usize])
            .max(color_block[c as usize])
    } else if (55..60).contains(&action) {
        color_block[action - 55]
    } else {
        0.0
    }
}

// ============================================================================
// Examiner 3: StrongRuleBot (全面均衡规则考官)
// ============================================================================

fn strong_card_value(state: &GameState, p: &PlayerState, card: &Card, is_reserved: bool) -> f32 {
    let n = state.player_count as usize;
    let leader_score = (0..n).map(|i| state.players[i].score).max().unwrap_or(0);
    let discounts = p.total_bonus();

    let (w_pts, w_disc, w_nob, w_eff, w_t1) = if leader_score >= 10 || p.score >= 11 {
        (9.0, 2.0, 6.0, 9.0, 0.0)
    } else if leader_score < 6 && discounts < 5 {
        (3.5, 8.0, 5.0, 4.5, 3.0)
    } else {
        (6.0, 5.0, 5.5, 6.5, 1.0)
    };

    let mut price = 0u16;
    for c in 0..5 {
        price += card.cost[c].saturating_sub(p.bonus[c]) as u16;
    }
    let nob = triggers_noble(state, p, card.bonus);

    // Closest 2 nobles progress
    let mut dists = [99u16; 5];
    let mut d_len = 0usize;
    let mut noble_prog = 0.0f32;
    for ni in 0..(state.noble_count as usize) {
        let nb = &state.nobles[ni];
        if nb.claimed_by >= 0 {
            continue;
        }
        let mut d = 0u16;
        for c in 0..5 {
            d += nb.cost[c].saturating_sub(p.bonus[c]) as u16;
        }
        dists[d_len] = d;
        d_len += 1;
        if d > 0 && d <= 4 && nb.cost[card.bonus as usize] > p.bonus[card.bonus as usize] {
            let v = 1.0 + 2.0 / (d as f32);
            if v > noble_prog {
                noble_prog = v;
            }
        }
    }

    // Future savings on Tier 1/2 market cards
    let mut future_savings = 0u32;
    for t in 1..3 {
        for s in 0..4 {
            if let Some(other) = state.market[t][s] {
                if other.id != card.id
                    && other.cost[card.bonus as usize] > p.bonus[card.bonus as usize]
                {
                    future_savings += 1;
                }
            }
        }
    }
    let disc_val = w_disc * (1.0 + (future_savings as f32) / 12.0);

    w_pts * (card.points as f32)
        + w_eff * (card.points as f32) / (price as f32 + 1.0)
        + disc_val
        + w_nob * noble_prog
        + if card.tier == 0 { w_t1 } else { 0.0 }
        + if nob { 3.0 * w_pts } else { 0.0 }
        + if is_reserved { 2.0 } else { 0.0 }
        - (price as f32) * 0.5
}

fn decide_strong_rule(state: &GameState, mask: &[u8; ACTION_SIZE]) -> usize {
    let seat = state.turn as usize;
    let n = state.player_count as usize;
    let p = &state.players[seat];

    if state.phase == Phase::Goal {
        return mask.iter().position(|&m| m == 1).unwrap();
    }

    // Mild opponent threat check for endgame denial
    let mut market_threat = [0.0f32; 12];
    for off in 1..n {
        let opp = &state.players[(seat + off) % n];
        for t in 0..3 {
            for s in 0..4 {
                if let Some(card) = state.market[t][s] {
                    let opp_def = card_deficit(&card.cost, &opp.bonus, &opp.chips);
                    let opp_nob = triggers_noble(state, opp, card.bonus);
                    let opp_wins = opp.score + card.points as u16 + if opp_nob { 3 } else { 0 } >= 15;
                    if opp_def == 0 && (opp_wins || card.points >= 3 || opp_nob) {
                        let th = 16.0 + (card.points as f32) * 5.0 + if opp_wins { 24.0 } else { 0.0 };
                        let idx = t * 4 + s;
                        if th > market_threat[idx] {
                            market_threat[idx] = th;
                        }
                    }
                }
            }
        }
    }

    let (vis_cards, _) = collect_visible_cards(state, seat);
    let mut own_val = [0.0f32; 15];
    let mut own_def = [0u16; 15];
    for i in 0..15 {
        if let Some(c) = vis_cards[i] {
            own_def[i] = card_deficit(&c.cost, &p.bonus, &p.chips);
            own_val[i] = strong_card_value(state, p, &c, i >= 12);
        }
    }

    let chip_progress = |chips: &[u8; 6]| -> f32 {
        let mut gains = [0.0f32; 15];
        let mut g_len = 0usize;
        for i in 0..15 {
            if let Some(c) = vis_cards[i] {
                let next_d = card_deficit(&c.cost, &p.bonus, chips);
                gains[g_len] =
                    own_val[i].max(1.0) * (1.0 / (1.0 + next_d as f32) - 1.0 / (1.0 + own_def[i] as f32));
                g_len += 1;
            }
        }
        if state.phase == Phase::Return {
            return gains[..g_len].iter().sum();
        }
        gains[..g_len].sort_by(|a, b| b.total_cmp(a));
        let top0 = if g_len > 0 { gains[0] } else { 0.0 };
        let top1 = if g_len > 1 { gains[1] } else { 0.0 };
        top0 + 0.25 * top1
    };

    let mut best_act = 0usize;
    let mut best_score = f32::NEG_INFINITY;

    for a in 0..ACTION_SIZE {
        if mask[a] == 0 {
            continue;
        }
        let s = match state.phase {
            Phase::Return => {
                let c = a - 60;
                let mut next = p.chips;
                next[c] -= 1;
                chip_progress(&next) + if c == 5 { -100.0 } else { (p.chips[c] as f32) * 0.01 }
            }
            Phase::Act => {
                if a < 12 || (27..30).contains(&a) {
                    let card = action_card(state, seat, a).unwrap();
                    let nob = triggers_noble(state, p, card.bonus);
                    let gained = card.points as u16 + if nob { 3 } else { 0 };
                    if p.score + gained >= 15 {
                        10_000.0 + (gained as f32) * 20.0
                    } else {
                        let idx = if a < 12 { a } else { 12 + (a - 27) };
                        let th = if a < 12 { market_threat[a] } else { 0.0 };
                        30.0 + own_val[idx] + th
                    }
                } else if (12..24).contains(&a) {
                    let idx = a - 12;
                    if mask[idx] == 1 {
                        -2.0
                    } else {
                        let can_gold = state.bank[5] > 0 && p.total_chips() < 10;
                        let th = market_threat[idx];
                        if th > 0.0 && can_gold {
                            th + 2.0
                        } else {
                            let c = action_card(state, seat, a).unwrap();
                            if c.points >= 3 && own_def[idx] <= 2 && can_gold {
                                12.0 + (c.points as f32 - 2.0) * 3.0
                            } else {
                                -3.0
                            }
                        }
                    }
                } else if (24..27).contains(&a) {
                    -10.0
                } else if let Some(next_chips) = apply_take_to_chips(&p.chips, a) {
                    chip_progress(&next_chips) + take_count(a) * 0.15
                } else {
                    -100.0
                }
            }
            Phase::Goal => 0.0,
        };
        if s > best_score {
            best_score = s;
            best_act = a;
        }
    }
    best_act
}

// ============================================================================
// Examiner 4 (Stress Test): FocusFireBot (全员集火针对考官 — 2p/3p/4p 围剿)
// ============================================================================

fn decide_focus_fire(
    state: &GameState,
    mask: &[u8; ACTION_SIZE],
    target_seat: Option<usize>,
) -> usize {
    let seat = state.turn as usize;
    let n = state.player_count as usize;
    let p = &state.players[seat];

    if state.phase == Phase::Goal {
        return mask.iter().position(|&m| m == 1).unwrap();
    }

    // Lock onto the designated target seat (role 0 = candidate AI).
    let tgt = match target_seat {
        Some(t) if t < n && t != seat => t,
        _ => {
            if seat == 0 {
                1 % n
            } else {
                0
            }
        }
    };
    let target = &state.players[tgt];

    // 1. Evaluate how valuable/urgent each market card is to `target`
    let mut target_card_threat = [0.0f32; 12];
    let mut target_card_urgent = [false; 12];
    let mut color_denial = [0.0f32; 5];

    let mut noble_color_need = [0.0f32; 5];
    for ni in 0..(state.noble_count as usize) {
        let nob = &state.nobles[ni];
        if nob.claimed_by >= 0 {
            continue;
        }
        let mut total_miss = 0u8;
        for c in 0..5 {
            total_miss = total_miss.saturating_add(nob.cost[c].saturating_sub(target.bonus[c]));
        }
        if total_miss > 0 && total_miss <= 3 {
            let w = (4 - total_miss) as f32 * 4.5;
            for c in 0..5 {
                if nob.cost[c] > target.bonus[c] {
                    noble_color_need[c] += w;
                }
            }
        }
    }

    for t in 0..3 {
        for s in 0..4 {
            if let Some(card) = state.market[t][s] {
                let (rem, _) = card_shortage(&card.cost, &target.bonus, &target.chips);
                let t_def = card_deficit(&card.cost, &target.bonus, &target.chips);
                let t_nob = triggers_noble(state, target, card.bonus);
                let t_wins =
                    target.score + card.points as u16 + if t_nob { 3 } else { 0 } >= 15;
                let idx = t * 4 + s;
                let nob_bonus = noble_color_need[card.bonus as usize];

                let is_urgent = (t_wins && t_def <= 2)
                    || (t_def == 0 && (card.points >= 2 || t_nob || nob_bonus >= 9.0))
                    || (t_def == 1 && (card.points >= 3 || t_nob));
                let is_relevant = is_urgent
                    || t_def == 0
                    || (t_def == 1 && (card.points >= 1 || nob_bonus > 0.0))
                    || (t_def == 2 && (card.points >= 3 || t_nob));

                if is_relevant {
                    let base = match t_def {
                        0 => 28.0,
                        1 => 16.0,
                        _ => 8.0,
                    };
                    let threat = base
                        + (card.points as f32) * 6.5
                        + if t_nob { 18.0 } else { 0.0 }
                        + nob_bonus * 0.65
                        + if t_wins { 65.0 } else { 0.0 };
                    target_card_threat[idx] = threat;
                    target_card_urgent[idx] = is_urgent;

                    if t_def > 0 {
                        for c in 0..5 {
                            if rem[c] > 0 {
                                let scarcity = match state.bank[c] {
                                    0 => 0.0,
                                    1 => 1.8,
                                    2 => 1.35,
                                    3 => 0.9,
                                    _ => 0.45,
                                };
                                let d_val = (threat * 0.22 * scarcity).min(11.0);
                                if d_val > color_denial[c] {
                                    color_denial[c] = d_val;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Own development progress (so FocusFire teammates also threaten to win 15 pts!)
    let (vis_cards, _) = collect_visible_cards(state, seat);
    let mut own_val = [0.0f32; 15];
    let mut own_def = [0u16; 15];
    for i in 0..15 {
        if let Some(c) = vis_cards[i] {
            own_def[i] = card_deficit(&c.cost, &p.bonus, &p.chips);
            own_val[i] = strong_card_value(state, p, &c, i >= 12) * 0.85;
        }
    }

    let chip_progress = |chips: &[u8; 6]| -> f32 {
        let mut gains = [0.0f32; 15];
        let mut g_len = 0usize;
        for i in 0..15 {
            if let Some(c) = vis_cards[i] {
                let next_d = card_deficit(&c.cost, &p.bonus, chips);
                gains[g_len] = own_val[i].max(1.0)
                    * (1.0 / (1.0 + next_d as f32) - 1.0 / (1.0 + own_def[i] as f32));
                g_len += 1;
            }
        }
        if state.phase == Phase::Return {
            return gains[..g_len].iter().sum();
        }
        let total_next: u16 = chips.iter().map(|&x| x as u16).sum();
        let overflow_pen = if total_next > 10 {
            (total_next - 10) as f32 * 1.6
        } else {
            0.0
        };
        gains[..g_len].sort_by(|a, b| b.total_cmp(a));
        let top0 = if g_len > 0 { gains[0] } else { 0.0 };
        let top1 = if g_len > 1 { gains[1] } else { 0.0 };
        top0 + 0.3 * top1 - overflow_pen
    };

    let mut best_act = 0usize;
    let mut best_score = f32::NEG_INFINITY;

    for a in 0..ACTION_SIZE {
        if mask[a] == 0 {
            continue;
        }
        let s = match state.phase {
            Phase::Return => {
                let c = a - 60;
                let mut next = p.chips;
                next[c] -= 1;
                let gold_pen = if c == 5 { -220.0 } else { 0.0 };
                let deny_keep = if c < 5 { -color_denial[c] * 1.4 } else { 0.0 };
                chip_progress(&next) + gold_pen + deny_keep
            }
            Phase::Act => {
                if a < 12 || (27..30).contains(&a) {
                    let card = action_card(state, seat, a).unwrap();
                    let nob = triggers_noble(state, p, card.bonus);
                    let gained = card.points as u16 + if nob { 3 } else { 0 };
                    if p.score + gained >= 15 {
                        10_000.0 + (gained as f32) * 20.0
                    } else {
                        let idx = if a < 12 { a } else { 12 + (a - 27) };
                        let th = if a < 12 { target_card_threat[a] } else { 0.0 };
                        30.0 + own_val[idx] + th * 1.15 + if a >= 27 { 5.0 } else { 0.0 }
                    }
                } else if (12..24).contains(&a) {
                    let idx = a - 12;
                    if mask[idx] == 1 {
                        -15.0
                    } else {
                        let th = target_card_threat[idx];
                        let urgent = target_card_urgent[idx];
                        let can_gold = state.bank[5] > 0 && p.total_chips() < 10;
                        let gold_bonus = if can_gold { 14.0 } else { 0.0 };
                        let slot_pen = (p.reserve_len as f32) * 9.0;
                        if urgent {
                            th * 1.25 + gold_bonus - slot_pen - (own_def[idx] as f32) * 1.2
                        } else if th > 16.0 && p.reserve_len < 2 && can_gold {
                            th * 0.95 + gold_bonus - slot_pen - (own_def[idx] as f32) * 1.5
                        } else {
                            -10.0
                        }
                    }
                } else if (24..27).contains(&a) {
                    -30.0
                } else if let Some(next_chips) = apply_take_to_chips(&p.chips, a) {
                    let deny_sum = sum_take_block(&color_denial, a);
                    5.0 + chip_progress(&next_chips) + take_count(a) * 0.6 + deny_sum
                } else {
                    -100.0
                }
            }
            Phase::Goal => 0.0,
        };
        if s > best_score {
            best_score = s;
            best_act = a;
        }
    }
    best_act
}

fn sum_take_block(color_block: &[f32; 5], action: usize) -> f32 {
    if (30..35).contains(&action) {
        color_block[action - 30]
    } else if (35..45).contains(&action) {
        let (a, b) = PAIR_LIST[action - 35];
        color_block[a as usize] + color_block[b as usize]
    } else if (45..55).contains(&action) {
        let (a, b, c) = TRIPLE_LIST[action - 45];
        color_block[a as usize] + color_block[b as usize] + color_block[c as usize]
    } else if (55..60).contains(&action) {
        color_block[action - 55] * 1.65
    } else {
        0.0
    }
}

// ============================================================================
// Examiner 5: MinimalistRushBot (极简大牌直冲流考官)
// ============================================================================

/// Skips low-efficiency 0-pt Tier 1 cards, rushes Tier 2/3 3-5 pt cards, and
/// actively reserves high-value targets for gold to finish in minimal card count.
fn decide_minimalist_rush(state: &GameState, mask: &[u8; ACTION_SIZE]) -> usize {
    let seat = state.turn as usize;
    let p = &state.players[seat];

    if state.phase == Phase::Goal {
        return mask.iter().position(|&m| m == 1).unwrap();
    }

    // Score visible target cards by points-per-card efficiency (strongly favoring 3-5 pt)
    let mut targets: Vec<(usize, Card, f32, u16)> = Vec::with_capacity(15);
    for t in 0..3 {
        for s in 0..4 {
            if let Some(c) = state.market[t][s] {
                if c.points >= 2 || triggers_noble(state, p, c.bonus) || (c.points == 1 && p.score >= 11) {
                    let d = card_deficit(&c.cost, &p.bonus, &p.chips);
                    let nob = if triggers_noble(state, p, c.bonus) { 3.0 } else { 0.0 };
                    let eff = (c.points as f32 + nob) * 18.0
                        + (c.tier as f32) * 5.0
                        + if c.points >= 4 { 16.0 } else if c.points == 3 { 9.0 } else { 0.0 }
                        - (d as f32) * 3.0;
                    targets.push((t * 4 + s, c, eff.max(1.0), d));
                }
            }
        }
    }
    for r in 0..(p.reserve_len as usize) {
        let c = p.reserve[r];
        let d = card_deficit(&c.cost, &p.bonus, &p.chips);
        let nob = if triggers_noble(state, p, c.bonus) { 3.0 } else { 0.0 };
        let eff = (c.points as f32 + nob) * 20.0 + (c.tier as f32) * 6.0 + 18.0 - (d as f32) * 2.5;
        targets.push((27 + r, c, eff.max(1.0), d));
    }

    let chip_progress = |chips: &[u8; 6]| -> f32 {
        let mut gains = [0.0f32; 15];
        let mut g_len = 0usize;
        for &(_, ref c, val, cur_d) in &targets {
            let next_d = card_deficit(&c.cost, &p.bonus, chips);
            gains[g_len] = val * (1.0 / (1.0 + next_d as f32) - 1.0 / (1.0 + cur_d as f32));
            g_len += 1;
        }
        if state.phase == Phase::Return {
            return gains[..g_len].iter().sum();
        }
        let total_next: u16 = chips.iter().map(|&x| x as u16).sum();
        let overflow_pen = if total_next > 10 {
            (total_next - 10) as f32 * 2.2
        } else {
            0.0
        };
        gains[..g_len].sort_by(|a, b| b.total_cmp(a));
        let top0 = if g_len > 0 { gains[0] } else { 0.0 };
        let top1 = if g_len > 1 { gains[1] } else { 0.0 };
        top0 + 0.45 * top1 - overflow_pen
    };

    let mut best_act = 0usize;
    let mut best_score = f32::NEG_INFINITY;

    for a in 0..ACTION_SIZE {
        if mask[a] == 0 {
            continue;
        }
        let s = match state.phase {
            Phase::Return => {
                let c = a - 60;
                let mut next = p.chips;
                next[c] -= 1;
                let gold_pen = if c == 5 { -250.0 } else { 0.0 };
                chip_progress(&next) + gold_pen + if c < 5 { (p.chips[c] as f32) * 0.02 } else { 0.0 }
            }
            Phase::Act => {
                if a < 12 || (27..30).contains(&a) {
                    let card = action_card(state, seat, a).unwrap();
                    let nob = triggers_noble(state, p, card.bonus);
                    let gained = card.points as u16 + if nob { 3 } else { 0 };
                    if p.score + gained >= 15 {
                        // Prefer fewer cards bought on tie-breaker (already minimal!)
                        10_000.0 + (gained as f32) * 25.0 + if a >= 27 { 2.0 } else { 0.0 }
                    } else if card.points >= 3 || nob {
                        let pay = p.pay_amounts(&card);
                        let pay_sum: u16 = pay.iter().map(|&x| x as u16).sum();
                        110.0 + (gained as f32) * 32.0 - (pay_sum as f32) * 0.8 + if a >= 27 { 12.0 } else { 0.0 }
                    } else if card.points == 2 {
                        let pay = p.pay_amounts(&card);
                        let pay_sum: u16 = pay.iter().map(|&x| x as u16).sum();
                        78.0 + (card.tier as f32) * 4.0 - (pay_sum as f32) * 1.1 + if a >= 27 { 6.0 } else { 0.0 }
                    } else if card.points == 1 {
                        // Only take 1-pt cards when very cheap or closing endgame
                        let cost_sum: u16 = card.cost.iter().map(|&x| x as u16).sum();
                        if p.score >= 12 || cost_sum <= 4 {
                            28.0 - (cost_sum as f32) * 1.5
                        } else {
                            -20.0
                        }
                    } else {
                        // Minimalist: strongly skip 0-pt Tier 1 cards unless completely stuck
                        if p.total_chips() >= 9 && card.cost.iter().sum::<u8>() <= 3 {
                            -5.0
                        } else {
                            -65.0
                        }
                    }
                } else if (12..24).contains(&a) {
                    let idx = a - 12;
                    if mask[idx] == 1 {
                        -20.0
                    } else {
                        let card = action_card(state, seat, a).unwrap();
                        let d = card_deficit(&card.cost, &p.bonus, &p.chips);
                        let can_gold = state.bank[5] > 0 && p.total_chips() < 10;
                        let gold_val = if can_gold { 14.0 } else { 0.0 };
                        let slot_pen = (p.reserve_len as f32) * 6.0;
                        if card.points >= 4 && d <= 4 {
                            34.0 + (card.points as f32) * 6.0 + gold_val - (d as f32) * 3.0 - slot_pen
                        } else if card.points == 3 && d <= 3 {
                            24.0 + gold_val - (d as f32) * 3.0 - slot_pen
                        } else if card.points == 2 && d <= 2 && can_gold && p.reserve_len == 0 {
                            16.0 + gold_val - (d as f32) * 2.5
                        } else {
                            -18.0
                        }
                    }
                } else if (24..27).contains(&a) {
                    // Occasional Tier 2/3 blind reserve when gold is available and market lacks big cards
                    let t = a - 24;
                    if t >= 1 && state.bank[5] > 0 && p.reserve_len < 2 && p.total_chips() < 10 {
                        8.0 + (t as f32) * 3.0
                    } else {
                        -35.0
                    }
                } else if let Some(next_chips) = apply_take_to_chips(&p.chips, a) {
                    let cnt = take_count(a);
                    let same2_bonus = if (55..60).contains(&a) {
                        let c = a - 55;
                        let needs_many = targets
                            .iter()
                            .filter(|&&(_, ref card, _, d)| d <= 5 && card.cost[c].saturating_sub(p.bonus[c]) >= 3)
                            .count();
                        if needs_many > 0 { 4.0 } else { 0.0 }
                    } else {
                        0.0
                    };
                    12.0 + chip_progress(&next_chips) + cnt * 1.1 + same2_bonus
                } else {
                    -100.0
                }
            }
            Phase::Goal => 0.0,
        };
        if s > best_score {
            best_score = s;
            best_act = a;
        }
    }
    best_act
}

// ============================================================================
// Examiner 6: ColorLockBot (控色锁喉流考官)
// ============================================================================

/// Tracks the leading opponent's scarce gem colors and aggressively locks the bank
/// (draining 1-2 remaining gems or taking 2-same) and reserves their key threat cards.
fn decide_color_lock(state: &GameState, mask: &[u8; ACTION_SIZE]) -> usize {
    let seat = state.turn as usize;
    let n = state.player_count as usize;
    let p = &state.players[seat];

    if state.phase == Phase::Goal {
        return mask.iter().position(|&m| m == 1).unwrap();
    }

    // Identify leading opponent (score desc, bought asc, bonus desc)
    let mut leader_seat = (seat + 1) % n;
    let mut best_key = (0u16, u16::MAX, 0u16);
    for off in 1..n {
        let s = (seat + off) % n;
        let opp = &state.players[s];
        let key = (opp.score, u16::MAX - opp.bought, opp.total_bonus());
        if key > best_key {
            best_key = key;
            leader_seat = s;
        }
    }
    let leader = &state.players[leader_seat];

    // Track leader's urgent scarce colors and lockable market cards
    let mut color_lock_val = [0.0f32; 5];
    let mut market_lock_threat = [0.0f32; 12];
    let mut market_lock_crit = [false; 12];

    for t in 0..3 {
        for s in 0..4 {
            if let Some(card) = state.market[t][s] {
                let (rem, _) = card_shortage(&card.cost, &leader.bonus, &leader.chips);
                let l_def = card_deficit(&card.cost, &leader.bonus, &leader.chips);
                let l_nob = triggers_noble(state, leader, card.bonus);
                let l_wins = leader.score + card.points as u16 + if l_nob { 3 } else { 0 } >= 15;
                let idx = t * 4 + s;
                if l_def <= 2 && (card.points >= 2 || l_nob || l_wins) {
                    let th = (if l_def == 0 { 26.0 } else if l_def == 1 { 15.0 } else { 8.0 })
                        + (card.points as f32) * 5.5
                        + if l_nob { 16.0 } else { 0.0 }
                        + if l_wins { 60.0 } else { 0.0 };
                    market_lock_threat[idx] = th;
                    market_lock_crit[idx] = l_wins || (l_def == 0 && (card.points >= 3 || l_nob));
                }
                if l_def <= 3 {
                    let urgency = (4 - l_def) as f32 * (1.0 + card.points as f32 * 0.4);
                    for c in 0..5 {
                        if rem[c] > 0 && state.bank[c] > 0 {
                            let bank_mult = match state.bank[c] {
                                1 => 2.2,
                                2 => 1.7,
                                3 => 1.1,
                                4 => 1.4, // draining from 4->2 blocks take-2-same!
                                _ => 0.6,
                            };
                            let val = (urgency * bank_mult).min(12.0);
                            if val > color_lock_val[c] {
                                color_lock_val[c] = val;
                            }
                        }
                    }
                }
            }
        }
    }
    // Also factor in leader's public reserved cards
    for r in 0..(leader.reserve_len as usize) {
        let card = leader.reserve[r];
        if card.blind {
            continue;
        }
        let (rem, _) = card_shortage(&card.cost, &leader.bonus, &leader.chips);
        let l_def = card_deficit(&card.cost, &leader.bonus, &leader.chips);
        if l_def <= 4 {
            let urgency = (5 - l_def) as f32 * (1.3 + card.points as f32 * 0.5);
            for c in 0..5 {
                if rem[c] > 0 && state.bank[c] > 0 {
                    let bank_mult = if state.bank[c] <= 2 { 2.4 } else { 1.3 };
                    let val = (urgency * bank_mult).min(14.0);
                    if val > color_lock_val[c] {
                        color_lock_val[c] = val;
                    }
                }
            }
        }
    }

    let (vis_cards, _) = collect_visible_cards(state, seat);
    let mut own_val = [0.0f32; 15];
    let mut own_def = [0u16; 15];
    for i in 0..15 {
        if let Some(c) = vis_cards[i] {
            own_def[i] = card_deficit(&c.cost, &p.bonus, &p.chips);
            own_val[i] = strong_card_value(state, p, &c, i >= 12) * 0.9;
        }
    }

    let chip_progress = |chips: &[u8; 6]| -> f32 {
        let mut gains = [0.0f32; 15];
        let mut g_len = 0usize;
        for i in 0..15 {
            if let Some(c) = vis_cards[i] {
                let next_d = card_deficit(&c.cost, &p.bonus, chips);
                gains[g_len] =
                    own_val[i].max(1.0) * (1.0 / (1.0 + next_d as f32) - 1.0 / (1.0 + own_def[i] as f32));
                g_len += 1;
            }
        }
        if state.phase == Phase::Return {
            return gains[..g_len].iter().sum();
        }
        let total_next: u16 = chips.iter().map(|&x| x as u16).sum();
        let overflow_pen = if total_next > 10 {
            (total_next - 10) as f32 * 1.8
        } else {
            0.0
        };
        gains[..g_len].sort_by(|a, b| b.total_cmp(a));
        let top0 = if g_len > 0 { gains[0] } else { 0.0 };
        let top1 = if g_len > 1 { gains[1] } else { 0.0 };
        top0 + 0.3 * top1 - overflow_pen
    };

    let mut best_act = 0usize;
    let mut best_score = f32::NEG_INFINITY;

    for a in 0..ACTION_SIZE {
        if mask[a] == 0 {
            continue;
        }
        let s = match state.phase {
            Phase::Return => {
                let c = a - 60;
                let mut next = p.chips;
                next[c] -= 1;
                let gold_pen = if c == 5 { -220.0 } else { 0.0 };
                // Avoid returning scarce colors that the leader desperately needs
                let lock_keep = if c < 5 { -color_lock_val[c] * 1.8 } else { 0.0 };
                chip_progress(&next) + gold_pen + lock_keep
            }
            Phase::Act => {
                if a < 12 || (27..30).contains(&a) {
                    let card = action_card(state, seat, a).unwrap();
                    let nob = triggers_noble(state, p, card.bonus);
                    let gained = card.points as u16 + if nob { 3 } else { 0 };
                    if p.score + gained >= 15 {
                        10_000.0 + (gained as f32) * 20.0
                    } else {
                        let idx = if a < 12 { a } else { 12 + (a - 27) };
                        let th = if a < 12 { market_lock_threat[a] } else { 0.0 };
                        // Buying a card returns chips to the bank — slightly penalize returning locked colors
                        let pay = p.pay_amounts(&card);
                        let release_pen: f32 = (0..5)
                            .map(|c| if pay[c] > 0 && state.bank[c] <= 1 { color_lock_val[c] * 0.45 } else { 0.0 })
                            .sum();
                        30.0 + own_val[idx] + th * 0.9 - release_pen + if a >= 27 { 5.0 } else { 0.0 }
                    }
                } else if (12..24).contains(&a) {
                    let idx = a - 12;
                    if mask[idx] == 1 {
                        -15.0
                    } else {
                        let th = market_lock_threat[idx];
                        let is_crit = market_lock_crit[idx];
                        let can_gold = state.bank[5] > 0 && p.total_chips() < 10;
                        let gold_val = if can_gold { 14.0 } else { 0.0 };
                        let slot_pen = (p.reserve_len as f32) * 11.0;
                        if is_crit {
                            th * 1.15 + gold_val - slot_pen - (own_def[idx] as f32) * 1.5
                        } else if th > 12.0 && p.reserve_len < 2 && can_gold {
                            th * 0.85 + gold_val - slot_pen - (own_def[idx] as f32) * 2.0
                        } else {
                            -12.0
                        }
                    }
                } else if (24..27).contains(&a) {
                    -32.0
                } else if let Some(next_chips) = apply_take_to_chips(&p.chips, a) {
                    let lock_gain = sum_take_block(&color_lock_val, a);
                    let same2_choke = if (55..60).contains(&a) {
                        let c = a - 55;
                        // Taking 2 same when bank==4 or 5 leaves <=3 and locks take-2-same for leader
                        if state.bank[c] <= 5 { color_lock_val[c] * 0.8 } else { 0.0 }
                    } else {
                        0.0
                    };
                    8.0 + chip_progress(&next_chips) + take_count(a) * 0.7 + lock_gain * 1.15 + same2_choke
                } else {
                    -100.0
                }
            }
            Phase::Goal => 0.0,
        };
        if s > best_score {
            best_score = s;
            best_act = a;
        }
    }
    best_act
}

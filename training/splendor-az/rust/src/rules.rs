//! Official 2-4 player Splendor rules, zero-allocation state machine, and privacy-preserving determinizer.

use crate::catalog::{CARD_CATALOG, NOBLE_CATALOG, TIER_COUNTS, TIER_OFFSETS, TOTAL_CARDS, TOTAL_NOBLES};
use crate::rng::Rng;
use crate::symmetry::{
    permute_vec5_u8, triple_index_sorted, ACTION_SIZE, PAIR_INDEX, PAIR_LIST, PERMS_120,
    TRIPLE_LIST,
};

pub const MAX_PLAYERS: usize = 4;
pub const MAX_NOBLES: usize = 5;
pub const SAFETY_MAX_ROUNDS: u16 = 200;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Phase {
    Act = 0,
    Return = 1,
    Goal = 2,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Card {
    pub id: u8,
    pub tier: u8,
    pub points: u8,
    pub bonus: u8,
    pub cost: [u8; 5],
    pub blind: bool,
}

impl Card {
    pub const EMPTY: Self = Self {
        id: 255,
        tier: 0,
        points: 0,
        bonus: 0,
        cost: [0; 5],
        blind: false,
    };

    #[inline]
    pub fn from_catalog(id: u8) -> Self {
        let def = &CARD_CATALOG[id as usize];
        Self {
            id: def.id,
            tier: def.tier,
            points: def.points,
            bonus: def.bonus,
            cost: def.cost,
            blind: false,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NobleSlot {
    pub id: u8,
    pub cost: [u8; 5],
    /// -1 if unclaimed; 0..player_count if claimed.
    pub claimed_by: i8,
}

impl NobleSlot {
    pub const EMPTY: Self = Self {
        id: 255,
        cost: [0; 5],
        claimed_by: -1,
    };
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PlayerState {
    pub chips: [u8; 6],
    pub bonus: [u8; 5],
    pub score: u16,
    pub bought: u16,
    pub bought_mask: u128,
    pub reserve: [Card; 3],
    pub reserve_len: u8,
    pub honors_count: u8,
    /// Last public action summary: 0=none, 1=buy, 2=take, 3=reserve.
    pub last_action_kind: u8,
    /// Public gem colors taken on the most recent `Take` action (`[0..5]`).
    pub last_take_vec: [u8; 5],
}

impl PlayerState {
    pub const EMPTY: Self = Self {
        chips: [0; 6],
        bonus: [0; 5],
        score: 0,
        bought: 0,
        bought_mask: 0,
        reserve: [Card::EMPTY; 3],
        reserve_len: 0,
        honors_count: 0,
        last_action_kind: 0,
        last_take_vec: [0; 5],
    };

    #[inline]
    pub fn total_chips(&self) -> u16 {
        self.chips[0] as u16
            + self.chips[1] as u16
            + self.chips[2] as u16
            + self.chips[3] as u16
            + self.chips[4] as u16
            + self.chips[5] as u16
    }

    #[inline]
    pub fn total_bonus(&self) -> u16 {
        self.bonus[0] as u16
            + self.bonus[1] as u16
            + self.bonus[2] as u16
            + self.bonus[3] as u16
            + self.bonus[4] as u16
    }

    #[inline]
    pub fn can_buy(&self, card: &Card) -> bool {
        let mut gold_needed = 0u16;
        for c in 0..5 {
            let discounted = card.cost[c].saturating_sub(self.bonus[c]);
            if discounted > self.chips[c] {
                gold_needed += (discounted - self.chips[c]) as u16;
            }
        }
        gold_needed <= self.chips[5] as u16
    }

    #[inline]
    pub fn pay_amounts(&self, card: &Card) -> [u8; 6] {
        let mut pay = [0u8; 6];
        let mut gold = 0u8;
        for c in 0..5 {
            let discounted = card.cost[c].saturating_sub(self.bonus[c]);
            let paid = discounted.min(self.chips[c]);
            pay[c] = paid;
            gold += discounted - paid;
        }
        pay[5] = gold;
        pay
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Deck {
    pub cards: [Card; 40],
    pub len: u8,
}

impl Deck {
    pub const EMPTY: Self = Self {
        cards: [Card::EMPTY; 40],
        len: 0,
    };

    #[inline]
    pub fn pop(&mut self) -> Option<Card> {
        if self.len == 0 {
            None
        } else {
            self.len -= 1;
            let card = self.cards[self.len as usize];
            self.cards[self.len as usize] = Card::EMPTY;
            Some(card)
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ActionOutcome {
    pub bought_tier: i8, // 0, 1, 2 if bought, else -1
    pub bought_card_id: u8, // 0..90 if bought, else 255
    pub bought_points: u8,
    pub reserved: bool,
    pub blind_reserved: bool,
    pub claimed_noble: bool,
    pub claimed_noble_slot: i8, // 0..5 if claimed, else -1
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GameState {
    pub player_count: u8,
    pub starting_seat: u8,
    pub players: [PlayerState; MAX_PLAYERS],
    pub bank: [u8; 6],
    pub market: [[Option<Card>; 4]; 3],
    pub decks: [Deck; 3],
    pub nobles: [NobleSlot; MAX_NOBLES],
    pub noble_count: u8,
    pub turn: u8,
    pub round: u16,
    pub ply: u16,
    pub phase: Phase,
    pub done: bool,
    pub passes: u8,
    pub endgame_triggered: bool,
    pub winners_mask: u8,
    pub perm_id: u8,
}

impl GameState {
    pub fn new(player_count: u8, rng: &mut Rng) -> Self {
        Self::new_with_starting_seat(player_count, 0, rng)
    }

    pub fn new_with_starting_seat(player_count: u8, starting_seat: u8, rng: &mut Rng) -> Self {
        assert!((2..=4).contains(&player_count), "player_count must be 2, 3, or 4");
        assert!(starting_seat < player_count, "starting_seat must be < player_count");
        let gem_count = match player_count {
            2 => 4,
            3 => 5,
            _ => 7,
        };

        let mut decks = [Deck::EMPTY; 3];
        let mut market = [[None; 4]; 3];
        for tier in 0..3 {
            let offset = TIER_OFFSETS[tier];
            let count = TIER_COUNTS[tier];
            let mut ids = [0u8; 40];
            for i in 0..count {
                ids[i] = (offset + i) as u8;
            }
            rng.shuffle(&mut ids[..count]);
            for i in 0..4 {
                market[tier][i] = Some(Card::from_catalog(ids[count - 1 - i]));
            }
            let rem = count - 4;
            decks[tier].len = rem as u8;
            for i in 0..rem {
                decks[tier].cards[i] = Card::from_catalog(ids[i]);
            }
        }

        let mut noble_ids = [0u8; TOTAL_NOBLES];
        for i in 0..TOTAL_NOBLES {
            noble_ids[i] = i as u8;
        }
        rng.shuffle(&mut noble_ids);
        let noble_count = player_count + 1;
        let mut nobles = [NobleSlot::EMPTY; MAX_NOBLES];
        for i in 0..(noble_count as usize) {
            let def = &NOBLE_CATALOG[noble_ids[i] as usize];
            nobles[i] = NobleSlot {
                id: def.id,
                cost: def.cost,
                claimed_by: -1,
            };
        }

        Self {
            player_count,
            starting_seat,
            players: [PlayerState::EMPTY; MAX_PLAYERS],
            bank: [gem_count, gem_count, gem_count, gem_count, gem_count, 5],
            market,
            decks,
            nobles,
            noble_count,
            turn: starting_seat,
            round: 1,
            ply: 0,
            phase: Phase::Act,
            done: false,
            passes: 0,
            endgame_triggered: false,
            winners_mask: 0,
            perm_id: 0,
        }
    }

    #[inline]
    pub fn rel_turn(&self, seat: u8) -> u8 {
        let n = self.player_count;
        (seat + n - (self.starting_seat % n)) % n
    }

    #[inline]
    pub fn current_player(&self) -> &PlayerState {
        &self.players[self.turn as usize]
    }

    /// Populate 72-dim legal action mask (`1` legal, `0` illegal). Returns count of legal actions.
    pub fn legal_mask(&self, mask: &mut [u8; ACTION_SIZE]) -> usize {
        mask.fill(0);
        if self.done {
            return 0;
        }
        let p = &self.players[self.turn as usize];
        let mut count = 0usize;

        match self.phase {
            Phase::Return => {
                for c in 0..6 {
                    if p.chips[c] > 0 {
                        mask[60 + c] = 1;
                        count += 1;
                    }
                }
                return count;
            }
            Phase::Goal => {
                for ni in 0..(self.noble_count as usize) {
                    let n = &self.nobles[ni];
                    if n.claimed_by < 0 && (0..5).all(|c| p.bonus[c] >= n.cost[c]) {
                        mask[66 + ni] = 1;
                        count += 1;
                    }
                }
                return count;
            }
            Phase::Act => {}
        }

        // Available colors in bank
        let mut avail = [0u8; 5];
        let mut avail_len = 0usize;
        for c in 0..5 {
            if self.bank[c] > 0 {
                avail[avail_len] = c as u8;
                avail_len += 1;
            }
        }
        if avail_len >= 3 {
            for (idx, &(a, b, c)) in TRIPLE_LIST.iter().enumerate() {
                if self.bank[a as usize] > 0
                    && self.bank[b as usize] > 0
                    && self.bank[c as usize] > 0
                {
                    mask[45 + idx] = 1;
                    count += 1;
                }
            }
        } else if avail_len == 2 {
            let idx = PAIR_INDEX[avail[0] as usize][avail[1] as usize] as usize;
            mask[35 + idx] = 1;
            count += 1;
        } else if avail_len == 1 {
            mask[30 + avail[0] as usize] = 1;
            count += 1;
        }

        for c in 0..5 {
            if self.bank[c] >= 4 {
                mask[55 + c] = 1;
                count += 1;
            }
        }

        let can_reserve = p.reserve_len < 3;
        for t in 0..3 {
            for s in 0..4 {
                if let Some(ref card) = self.market[t][s] {
                    if p.can_buy(card) {
                        mask[t * 4 + s] = 1;
                        count += 1;
                    }
                    if can_reserve {
                        mask[12 + t * 4 + s] = 1;
                        count += 1;
                    }
                }
            }
            if can_reserve && self.decks[t].len > 0 {
                mask[24 + t] = 1;
                count += 1;
            }
        }

        for r in 0..(p.reserve_len as usize) {
            if p.can_buy(&p.reserve[r]) {
                mask[27 + r] = 1;
                count += 1;
            }
        }

        if count == 0 {
            mask[71] = 1;
            count = 1;
        }
        count
    }

    pub fn step(&mut self, action: usize) -> ActionOutcome {
        debug_assert!(!self.done, "cannot step terminal state");
        debug_assert!(action < ACTION_SIZE);
        let seat = self.turn as usize;
        let mut outcome = ActionOutcome {
            bought_tier: -1,
            bought_card_id: 255,
            bought_points: 0,
            reserved: false,
            blind_reserved: false,
            claimed_noble: false,
            claimed_noble_slot: -1,
        };

        if action < 12 {
            // Buy market card
            let t = action / 4;
            let s = action % 4;
            let card = self.market[t][s].take().expect("empty market slot");
            self.market[t][s] = self.decks[t].pop();
            self.buy_card(seat, card);
            self.players[seat].last_action_kind = 1;
            self.players[seat].last_take_vec = [0; 5];
            outcome.bought_tier = t as i8;
            outcome.bought_card_id = card.id;
            outcome.bought_points = card.points;
        } else if action < 24 {
            // Reserve market card
            let idx = action - 12;
            let t = idx / 4;
            let s = idx % 4;
            let mut card = self.market[t][s].take().expect("empty market slot");
            card.blind = false;
            self.market[t][s] = self.decks[t].pop();
            self.reserve_card(seat, card);
            self.players[seat].last_action_kind = 3;
            self.players[seat].last_take_vec = [0; 5];
            outcome.reserved = true;
        } else if action < 27 {
            // Blind reserve
            let t = action - 24;
            let mut card = self.decks[t].pop().expect("empty deck for blind reserve");
            card.blind = true;
            self.reserve_card(seat, card);
            self.players[seat].last_action_kind = 3;
            self.players[seat].last_take_vec = [0; 5];
            outcome.reserved = true;
            outcome.blind_reserved = true;
        } else if action < 30 {
            // Buy reserved card
            let r = action - 27;
            let p = &mut self.players[seat];
            debug_assert!(r < p.reserve_len as usize);
            let card = p.reserve[r];
            for i in r..(p.reserve_len as usize - 1) {
                p.reserve[i] = p.reserve[i + 1];
            }
            p.reserve_len -= 1;
            p.reserve[p.reserve_len as usize] = Card::EMPTY;
            self.buy_card(seat, card);
            self.players[seat].last_action_kind = 1;
            self.players[seat].last_take_vec = [0; 5];
            outcome.bought_tier = card.tier as i8;
            outcome.bought_card_id = card.id;
            outcome.bought_points = card.points;
        } else if action < 35 {
            // Take 1
            let c = action - 30;
            self.transfer(seat, c, 1);
            let mut tv = [0u8; 5];
            tv[c] = 1;
            self.players[seat].last_action_kind = 2;
            self.players[seat].last_take_vec = tv;
        } else if action < 45 {
            // Take 2 distinct
            let (c0, c1) = PAIR_LIST[action - 35];
            self.transfer(seat, c0 as usize, 1);
            self.transfer(seat, c1 as usize, 1);
            let mut tv = [0u8; 5];
            tv[c0 as usize] = 1;
            tv[c1 as usize] = 1;
            self.players[seat].last_action_kind = 2;
            self.players[seat].last_take_vec = tv;
        } else if action < 55 {
            // Take 3 distinct
            let (c0, c1, c2) = TRIPLE_LIST[action - 45];
            self.transfer(seat, c0 as usize, 1);
            self.transfer(seat, c1 as usize, 1);
            self.transfer(seat, c2 as usize, 1);
            let mut tv = [0u8; 5];
            tv[c0 as usize] = 1;
            tv[c1 as usize] = 1;
            tv[c2 as usize] = 1;
            self.players[seat].last_action_kind = 2;
            self.players[seat].last_take_vec = tv;
        } else if action < 60 {
            // Take 2 same
            let c = action - 55;
            self.transfer(seat, c, 2);
            let mut tv = [0u8; 5];
            tv[c] = 2;
            self.players[seat].last_action_kind = 2;
            self.players[seat].last_take_vec = tv;
        } else if action < 66 {
            // Return 1
            let c = action - 60;
            self.transfer(seat, c, -1);
        } else if action < 71 {
            // Claim noble
            let ni = action - 66;
            self.claim_noble(seat, ni);
            outcome.claimed_noble = true;
            outcome.claimed_noble_slot = ni as i8;
            self.advance_turn();
            return outcome;
        } else if action == 71 {
            // Pass
            self.passes += 1;
            self.players[seat].last_action_kind = 4;
            self.players[seat].last_take_vec = [0; 5];
        }

        if self.phase == Phase::Act && action != 71 {
            self.passes = 0;
        }

        if self.players[seat].total_chips() > 10 {
            self.phase = Phase::Return;
            return outcome;
        }

        if self.check_nobles_after_action(seat, &mut outcome) {
            return outcome;
        }

        self.advance_turn();
        outcome
    }

    #[inline]
    fn transfer(&mut self, seat: usize, color: usize, delta: i8) {
        if delta >= 0 {
            let d = delta as u8;
            self.players[seat].chips[color] += d;
            self.bank[color] -= d;
        } else {
            let d = (-delta) as u8;
            self.players[seat].chips[color] -= d;
            self.bank[color] += d;
        }
    }

    #[inline]
    fn buy_card(&mut self, seat: usize, card: Card) {
        let pay = self.players[seat].pay_amounts(&card);
        for c in 0..6 {
            if pay[c] > 0 {
                self.players[seat].chips[c] -= pay[c];
                self.bank[c] += pay[c];
            }
        }
        let p = &mut self.players[seat];
        p.bought += 1;
        p.bought_mask |= 1u128 << card.id;
        p.score += card.points as u16;
        p.bonus[card.bonus as usize] += 1;
        if p.score >= 15 {
            self.endgame_triggered = true;
        }
    }

    #[inline]
    fn reserve_card(&mut self, seat: usize, card: Card) {
        let p = &mut self.players[seat];
        let slot = p.reserve_len as usize;
        debug_assert!(slot < 3);
        p.reserve[slot] = card;
        p.reserve_len += 1;
        if self.bank[5] > 0 {
            self.transfer(seat, 5, 1);
        }
    }

    #[inline]
    fn claim_noble(&mut self, seat: usize, ni: usize) {
        debug_assert!(self.nobles[ni].claimed_by < 0);
        self.nobles[ni].claimed_by = seat as i8;
        self.players[seat].honors_count += 1;
        self.players[seat].score += 3;
        if self.players[seat].score >= 15 {
            self.endgame_triggered = true;
        }
    }

    fn check_nobles_after_action(&mut self, seat: usize, outcome: &mut ActionOutcome) -> bool {
        let p = &self.players[seat];
        let mut eligible = [0usize; MAX_NOBLES];
        let mut elig_len = 0usize;
        for ni in 0..(self.noble_count as usize) {
            let n = &self.nobles[ni];
            if n.claimed_by < 0 && (0..5).all(|c| p.bonus[c] >= n.cost[c]) {
                eligible[elig_len] = ni;
                elig_len += 1;
            }
        }
        if elig_len == 1 {
            self.claim_noble(seat, eligible[0]);
            outcome.claimed_noble = true;
            outcome.claimed_noble_slot = eligible[0] as i8;
            false
        } else if elig_len >= 2 {
            self.phase = Phase::Goal;
            true
        } else {
            false
        }
    }

    fn advance_turn(&mut self) {
        let n = self.player_count;
        let rel = self.rel_turn(self.turn);
        if rel == n - 1
            && (self.endgame_triggered || self.passes >= n || self.round >= SAFETY_MAX_ROUNDS)
        {
            self.settle_winners();
            self.done = true;
            self.phase = Phase::Act;
            return;
        }
        let next = (self.turn + 1) % n;
        self.turn = next;
        if next == (self.starting_seat % n) {
            self.round += 1;
        }
        self.ply += 1;
        self.phase = Phase::Act;
    }

    fn settle_winners(&mut self) {
        let n = self.player_count as usize;
        let mut best_score = 0u16;
        let mut best_bought = u16::MAX;
        for i in 0..n {
            let p = &self.players[i];
            if p.score > best_score || (p.score == best_score && p.bought < best_bought) {
                best_score = p.score;
                best_bought = p.bought;
            }
        }
        let mut mask = 0u8;
        for i in 0..n {
            let p = &self.players[i];
            if p.score == best_score && p.bought == best_bought {
                mask |= 1u8 << i;
            }
        }
        self.winners_mask = mask;
    }

    /// Relative winners distribution `[self, +1, +2, +3]` summing to 1.0 (handles ties).
    pub fn winners_dist_rel(&self, ref_seat: usize) -> [f32; 4] {
        let mut dist = [0.0f32; 4];
        let count = self.winners_mask.count_ones();
        if count == 0 {
            return dist;
        }
        let w = 1.0f32 / (count as f32);
        let n = self.player_count as usize;
        for off in 0..n {
            let abs_seat = (ref_seat + off) % n;
            if (self.winners_mask & (1u8 << abs_seat)) != 0 {
                dist[off] = w;
            }
        }
        dist
    }

    /// Permute all 5 color dimensions in this state by `perm_id ∈ 0..120`.
    pub fn permute(&self, perm_id: usize) -> Self {
        if perm_id == 0 {
            return *self;
        }
        let perm = &PERMS_120[perm_id];
        let mut out = *self;
        out.perm_id = perm_id as u8;

        let b5 = permute_vec5_u8([self.bank[0], self.bank[1], self.bank[2], self.bank[3], self.bank[4]], perm);
        out.bank[..5].copy_from_slice(&b5);

        let perm_card = |c: &mut Card| {
            c.cost = permute_vec5_u8(c.cost, perm);
            c.bonus = perm[c.bonus as usize];
        };

        for p in 0..(self.player_count as usize) {
            let pl = &mut out.players[p];
            let ch5 = permute_vec5_u8([pl.chips[0], pl.chips[1], pl.chips[2], pl.chips[3], pl.chips[4]], perm);
            pl.chips[..5].copy_from_slice(&ch5);
            pl.bonus = permute_vec5_u8(pl.bonus, perm);
            pl.last_take_vec = permute_vec5_u8(pl.last_take_vec, perm);
            for r in 0..(pl.reserve_len as usize) {
                perm_card(&mut pl.reserve[r]);
            }
        }

        for t in 0..3 {
            for s in 0..4 {
                if let Some(ref mut c) = out.market[t][s] {
                    perm_card(c);
                }
            }
            for i in 0..(out.decks[t].len as usize) {
                perm_card(&mut out.decks[t].cards[i]);
            }
        }

        for ni in 0..(out.noble_count as usize) {
            out.nobles[ni].cost = permute_vec5_u8(out.nobles[ni].cost, perm);
        }

        out
    }

    /// Determinize hidden information strictly from `view(self, viewer)`.
    /// Resamples unseen cards without replacement into opponent blind reserves and decks.
    pub fn determinize(&self, viewer: usize, rng: &mut Rng) -> Self {
        let mut out = *self;
        let mut seen_mask: u128 = 0;

        for t in 0..3 {
            for s in 0..4 {
                if let Some(card) = self.market[t][s] {
                    seen_mask |= 1u128 << card.id;
                }
            }
        }

        for p in 0..(self.player_count as usize) {
            let pl = &self.players[p];
            seen_mask |= pl.bought_mask;
            for r in 0..(pl.reserve_len as usize) {
                let card = pl.reserve[r];
                if p == viewer || !card.blind {
                    seen_mask |= 1u128 << card.id;
                }
            }
        }

        let perm = &PERMS_120[self.perm_id as usize];
        let make_card = |id: u8, blind: bool| -> Card {
            let mut c = Card::from_catalog(id);
            if self.perm_id != 0 {
                c.cost = permute_vec5_u8(c.cost, perm);
                c.bonus = perm[c.bonus as usize];
            }
            c.blind = blind;
            c
        };

        for tier in 0..3 {
            let start = TIER_OFFSETS[tier];
            let count = TIER_COUNTS[tier];
            let mut pool = [0u8; 40];
            let mut pool_len = 0usize;
            for id in start..(start + count) {
                if (seen_mask & (1u128 << id)) == 0 {
                    pool[pool_len] = id as u8;
                    pool_len += 1;
                }
            }
            rng.shuffle(&mut pool[..pool_len]);
            let mut cursor = 0usize;

            for p in 0..(out.player_count as usize) {
                if p == viewer {
                    continue;
                }
                let pl = &mut out.players[p];
                for r in 0..(pl.reserve_len as usize) {
                    if pl.reserve[r].blind && pl.reserve[r].tier as usize == tier && cursor < pool_len {
                        pl.reserve[r] = make_card(pool[cursor], true);
                        cursor += 1;
                    }
                }
            }

            let deck_len = out.decks[tier].len as usize;
            let fill_len = deck_len.min(pool_len.saturating_sub(cursor));
            out.decks[tier].len = fill_len as u8;
            for i in 0..fill_len {
                out.decks[tier].cards[i] = make_card(pool[cursor], false);
                cursor += 1;
            }
        }

        out
    }

    /// Map a color-independent action index when `self` has `perm_id` vs canonical.
    #[inline]
    pub fn encode_take_action(colors: &[usize]) -> Option<usize> {
        match colors.len() {
            1 => Some(30 + colors[0]),
            2 => {
                if colors[0] == colors[1] {
                    Some(55 + colors[0])
                } else {
                    Some(35 + PAIR_INDEX[colors[0]][colors[1]] as usize)
                }
            }
            3 => Some(45 + triple_index_sorted(colors[0], colors[1], colors[2])),
            _ => None,
        }
    }
}

/// Check if an action ID is valid given `TOTAL_CARDS` sanity.
pub const fn _sanity_total_cards() -> usize {
    TOTAL_CARDS
}

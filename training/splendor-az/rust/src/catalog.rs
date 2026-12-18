//! Official 90-card Splendor deck and 10 nobles catalog.
//! Matches `server/game.js` and `server/alphazero/encode.js` 100%.

pub const NUM_COLORS: usize = 5;
pub const GOLD_COLOR: usize = 5;
pub const NUM_TIERS: usize = 3;
pub const TOTAL_CARDS: usize = 90;
pub const TOTAL_NOBLES: usize = 10;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CardDef {
    pub id: u8,
    pub tier: u8,
    pub pattern: u8,
    pub cost: [u8; 5],
    pub points: u8,
    pub bonus: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NobleDef {
    pub id: u8,
    pub cost: [u8; 5],
}

const fn rotate5(v: [u8; 5], shift: usize) -> [u8; 5] {
    [
        v[(5 - shift) % 5],
        v[(6 - shift) % 5],
        v[(7 - shift) % 5],
        v[(8 - shift) % 5],
        v[(9 - shift) % 5],
    ]
}

// Tier 0: 8 patterns * 5 colors = 40 cards (ids 0..40)
const TIER0_PATTERNS: [([u8; 5], u8); 8] = [
    ([0, 3, 0, 0, 0], 0),
    ([0, 0, 0, 2, 1], 0),
    ([0, 2, 0, 0, 2], 0),
    ([0, 2, 1, 1, 0], 0),
    ([1, 3, 0, 0, 1], 0),
    ([0, 1, 1, 1, 1], 0),
    ([0, 1, 2, 1, 1], 0),
    ([0, 0, 4, 0, 0], 1),
];

// Tier 1: 6 patterns * 5 colors = 30 cards (ids 40..70)
const TIER1_PATTERNS: [([u8; 5], u8); 6] = [
    ([0, 0, 3, 2, 2], 1),
    ([2, 3, 0, 3, 0], 1),
    ([0, 0, 0, 5, 0], 2),
    ([0, 0, 0, 5, 3], 2),
    ([0, 0, 1, 4, 2], 2),
    ([6, 0, 0, 0, 0], 3),
];

// Tier 2: 4 patterns * 5 colors = 20 cards (ids 70..90)
const TIER2_PATTERNS: [([u8; 5], u8); 4] = [
    ([0, 3, 3, 5, 3], 3),
    ([0, 0, 0, 0, 7], 4),
    ([3, 0, 0, 3, 6], 4),
    ([3, 0, 0, 0, 7], 5),
];

const fn build_card_catalog() -> [CardDef; TOTAL_CARDS] {
    let dummy = CardDef {
        id: 0,
        tier: 0,
        pattern: 0,
        cost: [0; 5],
        points: 0,
        bonus: 0,
    };
    let mut cards = [dummy; TOTAL_CARDS];
    let mut idx = 0usize;

    let mut k = 0usize;
    while k < 8 {
        let (pat_cost, pts) = TIER0_PATTERNS[k];
        let mut c = 0usize;
        while c < 5 {
            cards[idx] = CardDef {
                id: idx as u8,
                tier: 0,
                pattern: k as u8,
                cost: rotate5(pat_cost, c),
                points: pts,
                bonus: c as u8,
            };
            idx += 1;
            c += 1;
        }
        k += 1;
    }

    let mut k = 0usize;
    while k < 6 {
        let (pat_cost, pts) = TIER1_PATTERNS[k];
        let mut c = 0usize;
        while c < 5 {
            cards[idx] = CardDef {
                id: idx as u8,
                tier: 1,
                pattern: k as u8,
                cost: rotate5(pat_cost, c),
                points: pts,
                bonus: c as u8,
            };
            idx += 1;
            c += 1;
        }
        k += 1;
    }

    let mut k = 0usize;
    while k < 4 {
        let (pat_cost, pts) = TIER2_PATTERNS[k];
        let mut c = 0usize;
        while c < 5 {
            cards[idx] = CardDef {
                id: idx as u8,
                tier: 2,
                pattern: k as u8,
                cost: rotate5(pat_cost, c),
                points: pts,
                bonus: c as u8,
            };
            idx += 1;
            c += 1;
        }
        k += 1;
    }

    cards
}

const fn build_noble_catalog() -> [NobleDef; TOTAL_NOBLES] {
    let dummy = NobleDef {
        id: 0,
        cost: [0; 5],
    };
    let mut nobles = [dummy; TOTAL_NOBLES];
    let mut i = 0usize;
    while i < 10 {
        let base = if i < 5 {
            [4, 4, 0, 0, 0]
        } else {
            [3, 3, 3, 0, 0]
        };
        nobles[i] = NobleDef {
            id: i as u8,
            cost: rotate5(base, i % 5),
        };
        i += 1;
    }
    nobles
}

pub const CARD_CATALOG: [CardDef; TOTAL_CARDS] = build_card_catalog();
pub const NOBLE_CATALOG: [NobleDef; TOTAL_NOBLES] = build_noble_catalog();

pub const TIER_OFFSETS: [usize; 3] = [0, 40, 70];
pub const TIER_COUNTS: [usize; 3] = [40, 30, 20];

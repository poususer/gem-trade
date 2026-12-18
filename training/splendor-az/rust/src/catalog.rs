//! Official 90-card Space Cowboys Splendor deck and 10 nobles catalog.
//! Color indices: [0=Red, 1=Blue, 2=Green, 3=White, 4=Black/Purple].
//! Matches `SplendorLogic.py` and `server/game.js` 100%.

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

// Each entry: (cost [R, B, G, W, K], points, bonus_color, pattern_idx)
// Tier 0: 8 patterns * 5 colors = 40 cards (ids 0..40)
const TIER0_SPECS: [([u8; 5], u8, u8, u8); 40] = [
    // Pattern 0: 3 (0 pt)
    ([0, 0, 0, 3, 0], 0, 0, 0),
    ([0, 0, 0, 0, 3], 0, 1, 0),
    ([3, 0, 0, 0, 0], 0, 2, 0),
    ([0, 3, 0, 0, 0], 0, 3, 0),
    ([0, 0, 3, 0, 0], 0, 4, 0),
    // Pattern 1: 2-1 (0 pt)
    ([0, 2, 1, 0, 0], 0, 0, 1),
    ([0, 0, 0, 1, 2], 0, 1, 1),
    ([0, 1, 0, 2, 0], 0, 2, 1),
    ([2, 0, 0, 0, 1], 0, 3, 1),
    ([1, 0, 2, 0, 0], 0, 4, 1),
    // Pattern 2: 2-2 (0 pt)
    ([2, 0, 0, 2, 0], 0, 0, 2),
    ([0, 0, 2, 0, 2], 0, 1, 2),
    ([2, 2, 0, 0, 0], 0, 2, 2),
    ([0, 2, 0, 0, 2], 0, 3, 2),
    ([0, 0, 2, 2, 0], 0, 4, 2),
    // Pattern 3: 2-2-1 (0 pt)
    ([0, 0, 1, 2, 2], 0, 0, 3),
    ([2, 0, 2, 1, 0], 0, 1, 3),
    ([2, 1, 0, 0, 2], 0, 2, 3),
    ([0, 2, 2, 0, 1], 0, 3, 3),
    ([1, 2, 0, 2, 0], 0, 4, 3),
    // Pattern 4: 3-1-1 (0 pt)
    ([1, 0, 0, 1, 3], 0, 0, 4),
    ([1, 1, 3, 0, 0], 0, 1, 4),
    ([0, 3, 1, 1, 0], 0, 2, 4),
    ([0, 1, 0, 3, 1], 0, 3, 4),
    ([3, 0, 1, 0, 1], 0, 4, 4),
    // Pattern 5: 1-1-1-1 (0 pt)
    ([0, 1, 1, 1, 1], 0, 0, 5),
    ([1, 0, 1, 1, 1], 0, 1, 5),
    ([1, 1, 0, 1, 1], 0, 2, 5),
    ([1, 1, 1, 0, 1], 0, 3, 5),
    ([1, 1, 1, 1, 0], 0, 4, 5),
    // Pattern 6: 2-1-1-1 (0 pt)
    ([0, 1, 1, 2, 1], 0, 0, 6),
    ([2, 0, 1, 1, 1], 0, 1, 6),
    ([1, 1, 0, 1, 2], 0, 2, 6),
    ([1, 1, 2, 0, 1], 0, 3, 6),
    ([1, 2, 1, 1, 0], 0, 4, 6),
    // Pattern 7: 4 (1 pt)
    ([0, 0, 0, 4, 0], 1, 0, 7),
    ([4, 0, 0, 0, 0], 1, 1, 7),
    ([0, 0, 0, 0, 4], 1, 2, 7),
    ([0, 0, 4, 0, 0], 1, 3, 7),
    ([0, 4, 0, 0, 0], 1, 4, 7),
];

// Tier 1: 6 patterns * 5 colors = 30 cards (ids 40..70)
const TIER1_SPECS: [([u8; 5], u8, u8, u8); 30] = [
    // Pattern 0: 3-2-2 (1 pt)
    ([2, 0, 0, 2, 3], 1, 0, 0),
    ([3, 2, 2, 0, 0], 1, 1, 0),
    ([0, 3, 0, 2, 2], 1, 2, 0),
    ([2, 0, 3, 0, 2], 1, 3, 0),
    ([0, 2, 2, 3, 0], 1, 4, 0),
    // Pattern 1: 3-3-2 (1 pt)
    ([2, 3, 0, 0, 3], 1, 0, 1),
    ([0, 2, 3, 0, 3], 1, 1, 1),
    ([3, 0, 2, 3, 0], 1, 2, 1),
    ([3, 3, 0, 2, 0], 1, 3, 1),
    ([0, 0, 3, 3, 2], 1, 4, 1),
    // Pattern 2: 5 (2 pt)
    ([0, 0, 0, 0, 5], 2, 0, 2),
    ([0, 5, 0, 0, 0], 2, 1, 2),
    ([0, 0, 5, 0, 0], 2, 2, 2),
    ([5, 0, 0, 0, 0], 2, 3, 2),
    ([0, 0, 0, 5, 0], 2, 4, 2),
    // Pattern 3: 5-3 (2 pt)
    ([0, 0, 0, 3, 5], 2, 0, 3),
    ([0, 3, 0, 5, 0], 2, 1, 3),
    ([0, 5, 3, 0, 0], 2, 2, 3),
    ([5, 0, 0, 0, 3], 2, 3, 3),
    ([3, 0, 5, 0, 0], 2, 4, 3),
    // Pattern 4: 4-2-1 (2 pt)
    ([0, 4, 2, 1, 0], 2, 0, 4),
    ([1, 0, 0, 2, 4], 2, 1, 4),
    ([0, 2, 0, 4, 1], 2, 2, 4),
    ([4, 0, 1, 0, 2], 2, 3, 4),
    ([2, 1, 4, 0, 0], 2, 4, 4),
    // Pattern 5: 6 (3 pt)
    ([6, 0, 0, 0, 0], 3, 0, 5),
    ([0, 6, 0, 0, 0], 3, 1, 5),
    ([0, 0, 6, 0, 0], 3, 2, 5),
    ([0, 0, 0, 6, 0], 3, 3, 5),
    ([0, 0, 0, 0, 6], 3, 4, 5),
];

// Tier 2: 4 patterns * 5 colors = 20 cards (ids 70..90)
const TIER2_SPECS: [([u8; 5], u8, u8, u8); 20] = [
    // Pattern 0: 5-3-3-3 (3 pt)
    ([0, 5, 3, 3, 3], 3, 0, 0),
    ([3, 0, 3, 3, 5], 3, 1, 0),
    ([3, 3, 0, 5, 3], 3, 2, 0),
    ([5, 3, 3, 0, 3], 3, 3, 0),
    ([3, 3, 5, 3, 0], 3, 4, 0),
    // Pattern 1: 7 (4 pt)
    ([0, 0, 7, 0, 0], 4, 0, 1),
    ([0, 0, 0, 7, 0], 4, 1, 1),
    ([0, 7, 0, 0, 0], 4, 2, 1),
    ([0, 0, 0, 0, 7], 4, 3, 1),
    ([7, 0, 0, 0, 0], 4, 4, 1),
    // Pattern 2: 6-3-3 (4 pt)
    ([3, 3, 6, 0, 0], 4, 0, 2),
    ([0, 3, 0, 6, 3], 4, 1, 2),
    ([0, 6, 3, 3, 0], 4, 2, 2),
    ([3, 0, 0, 3, 6], 4, 3, 2),
    ([6, 0, 3, 0, 3], 4, 4, 2),
    // Pattern 3: 7-3 (5 pt)
    ([3, 0, 7, 0, 0], 5, 0, 3),
    ([0, 3, 0, 7, 0], 5, 1, 3),
    ([0, 7, 3, 0, 0], 5, 2, 3),
    ([0, 0, 0, 3, 7], 5, 3, 3),
    ([7, 0, 0, 0, 3], 5, 4, 3),
];

const NOBLE_COSTS: [[u8; 5]; TOTAL_NOBLES] = [
    // 4-4 nobles
    [4, 0, 4, 0, 0],
    [4, 0, 0, 0, 4],
    [0, 4, 4, 0, 0],
    [0, 0, 0, 4, 4],
    [0, 4, 0, 4, 0],
    // 3-3-3 nobles
    [3, 0, 0, 3, 3],
    [0, 3, 3, 3, 0],
    [3, 0, 3, 0, 3],
    [3, 3, 3, 0, 0],
    [0, 3, 0, 3, 3],
];

const fn fill_tier(
    cards: &mut [CardDef; TOTAL_CARDS],
    mut idx: usize,
    tier: u8,
    specs: &[([u8; 5], u8, u8, u8)],
) -> usize {
    let mut i = 0usize;
    while i < specs.len() {
        let (cost, points, bonus, pattern) = specs[i];
        cards[idx] = CardDef {
            id: idx as u8,
            tier,
            pattern,
            cost,
            points,
            bonus,
        };
        idx += 1;
        i += 1;
    }
    idx
}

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
    let idx = fill_tier(&mut cards, 0, 0, &TIER0_SPECS);
    let idx = fill_tier(&mut cards, idx, 1, &TIER1_SPECS);
    let _idx = fill_tier(&mut cards, idx, 2, &TIER2_SPECS);
    cards
}

const fn build_noble_catalog() -> [NobleDef; TOTAL_NOBLES] {
    let dummy = NobleDef {
        id: 0,
        cost: [0; 5],
    };
    let mut nobles = [dummy; TOTAL_NOBLES];
    let mut i = 0usize;
    while i < TOTAL_NOBLES {
        nobles[i] = NobleDef {
            id: i as u8,
            cost: NOBLE_COSTS[i],
        };
        i += 1;
    }
    nobles
}

pub const CARD_CATALOG: [CardDef; TOTAL_CARDS] = build_card_catalog();
pub const NOBLE_CATALOG: [NobleDef; TOTAL_NOBLES] = build_noble_catalog();

pub const TIER_OFFSETS: [usize; 3] = [0, 40, 70];
pub const TIER_COUNTS: [usize; 3] = [40, 30, 20];

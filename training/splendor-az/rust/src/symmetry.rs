//! 120x S_5 color permutation equivariance tables and observation/policy/mask helpers.

pub const NUM_PERMS: usize = 120;
pub const ACTION_SIZE: usize = 72;
pub const OBS_TOKENS: usize = 34;
pub const OBS_DIM: usize = 32;

pub const PAIR_LIST: [(u8, u8); 10] = [
    (0, 1),
    (0, 2),
    (0, 3),
    (0, 4),
    (1, 2),
    (1, 3),
    (1, 4),
    (2, 3),
    (2, 4),
    (3, 4),
];

pub const TRIPLE_LIST: [(u8, u8, u8); 10] = [
    (0, 1, 2),
    (0, 1, 3),
    (0, 1, 4),
    (0, 2, 3),
    (0, 2, 4),
    (0, 3, 4),
    (1, 2, 3),
    (1, 2, 4),
    (1, 3, 4),
    (2, 3, 4),
];

const fn build_pair_index() -> [[u8; 5]; 5] {
    let mut t = [[255u8; 5]; 5];
    let mut idx = 0u8;
    let mut a = 0usize;
    while a < 5 {
        let mut b = a + 1;
        while b < 5 {
            t[a][b] = idx;
            t[b][a] = idx;
            idx += 1;
            b += 1;
        }
        a += 1;
    }
    t
}

const fn build_triple_index() -> [[[u8; 5]; 5]; 5] {
    let mut t = [[[255u8; 5]; 5]; 5];
    let mut idx = 0u8;
    let mut a = 0usize;
    while a < 5 {
        let mut b = a + 1;
        while b < 5 {
            let mut c = b + 1;
            while c < 5 {
                t[a][b][c] = idx;
                idx += 1;
                c += 1;
            }
            b += 1;
        }
        a += 1;
    }
    t
}

pub const PAIR_INDEX: [[u8; 5]; 5] = build_pair_index();
pub const TRIPLE_INDEX: [[[u8; 5]; 5]; 5] = build_triple_index();

#[inline]
pub const fn triple_index_sorted(a: usize, b: usize, c: usize) -> usize {
    let (x, y) = if a < b { (a, b) } else { (b, a) };
    let (x, y, z) = if c < x {
        (c, x, y)
    } else if c < y {
        (x, c, y)
    } else {
        (x, y, c)
    };
    TRIPLE_INDEX[x][y][z] as usize
}

const fn build_perms_120() -> [[u8; 5]; NUM_PERMS] {
    let mut perms = [[0u8; 5]; NUM_PERMS];
    let mut count = 0usize;
    let mut a = 0u8;
    while a < 5 {
        let mut b = 0u8;
        while b < 5 {
            if b != a {
                let mut c = 0u8;
                while c < 5 {
                    if c != a && c != b {
                        let mut d = 0u8;
                        while d < 5 {
                            if d != a && d != b && d != c {
                                let e = 10 - a - b - c - d;
                                perms[count] = [a, b, c, d, e];
                                count += 1;
                            }
                            d += 1;
                        }
                    }
                    c += 1;
                }
            }
            b += 1;
        }
        a += 1;
    }
    perms
}

const fn build_inv_perms_120(perms: &[[u8; 5]; NUM_PERMS]) -> [[u8; 5]; NUM_PERMS] {
    let mut inv = [[0u8; 5]; NUM_PERMS];
    let mut p = 0usize;
    while p < NUM_PERMS {
        let mut c = 0usize;
        while c < 5 {
            inv[p][perms[p][c] as usize] = c as u8;
            c += 1;
        }
        p += 1;
    }
    inv
}

const fn build_action_perm_table(perms: &[[u8; 5]; NUM_PERMS]) -> [[u8; ACTION_SIZE]; NUM_PERMS] {
    let mut table = [[0u8; ACTION_SIZE]; NUM_PERMS];
    let mut p = 0usize;
    while p < NUM_PERMS {
        let perm = perms[p];
        let mut a = 0usize;
        while a < ACTION_SIZE {
            let mapped = if a < 30 {
                a
            } else if a < 35 {
                let c = a - 30;
                30 + perm[c] as usize
            } else if a < 45 {
                let (c0, c1) = PAIR_LIST[a - 35];
                let nc0 = perm[c0 as usize] as usize;
                let nc1 = perm[c1 as usize] as usize;
                35 + PAIR_INDEX[nc0][nc1] as usize
            } else if a < 55 {
                let (c0, c1, c2) = TRIPLE_LIST[a - 45];
                let nc0 = perm[c0 as usize] as usize;
                let nc1 = perm[c1 as usize] as usize;
                let nc2 = perm[c2 as usize] as usize;
                45 + triple_index_sorted(nc0, nc1, nc2)
            } else if a < 60 {
                let c = a - 55;
                55 + perm[c] as usize
            } else if a < 65 {
                let c = a - 60;
                60 + perm[c] as usize
            } else {
                // 65 (Return Gold), 66..71 (ClaimNoble), 71 (Pass)
                a
            };
            table[p][a] = mapped as u8;
            a += 1;
        }
        p += 1;
    }
    table
}

pub const PERMS_120: [[u8; 5]; NUM_PERMS] = build_perms_120();
pub const INV_PERMS_120: [[u8; 5]; NUM_PERMS] = build_inv_perms_120(&PERMS_120);
pub const ACTION_PERM_120: [[u8; ACTION_SIZE]; NUM_PERMS] = build_action_perm_table(&PERMS_120);

#[inline]
pub fn permute_vec5_f32(slice: &mut [f32], perm: &[u8; 5]) {
    let tmp = [slice[0], slice[1], slice[2], slice[3], slice[4]];
    for old_c in 0..5 {
        slice[perm[old_c] as usize] = tmp[old_c];
    }
}

#[inline]
pub fn permute_vec5_u8(arr: [u8; 5], perm: &[u8; 5]) -> [u8; 5] {
    let mut out = [0u8; 5];
    for old_c in 0..5 {
        out[perm[old_c] as usize] = arr[old_c];
    }
    out
}

/// Permute a single `[34, 32]` encoded observation tensor in place by `perm_id ∈ 0..120`.
pub fn permute_obs_in_place(obs: &mut [f32], perm_id: usize) {
    debug_assert!(obs.len() == OBS_TOKENS * OBS_DIM);
    if perm_id == 0 {
        return;
    }
    let perm = &PERMS_120[perm_id];

    // Token 0: Global [0..5] bank, [16..21] bank >= 4, [25..30] v1.5 remaining bonus counts
    permute_vec5_f32(&mut obs[0..5], perm);
    permute_vec5_f32(&mut obs[16..21], perm);
    permute_vec5_f32(&mut obs[25..30], perm);

    // Tokens 1..13: Market cards [0..5] cost, [5..10] bonus, [14..19] shortage
    for slot in 1..13 {
        let base = slot * OBS_DIM;
        permute_vec5_f32(&mut obs[base..base + 5], perm);
        permute_vec5_f32(&mut obs[base + 5..base + 10], perm);
        permute_vec5_f32(&mut obs[base + 14..base + 19], perm);
    }

    // Tokens 13..18: Nobles [0..5] cost, [5..10] self_missing
    for slot in 13..18 {
        let base = slot * OBS_DIM;
        permute_vec5_f32(&mut obs[base..base + 5], perm);
        permute_vec5_f32(&mut obs[base + 5..base + 10], perm);
    }

    // Tokens 18..22: Players [0..5] chips, [6..11] bonus, [27..32] v1.5 last_take_vec
    for slot in 18..22 {
        let base = slot * OBS_DIM;
        permute_vec5_f32(&mut obs[base..base + 5], perm);
        permute_vec5_f32(&mut obs[base + 6..base + 11], perm);
        permute_vec5_f32(&mut obs[base + 27..base + 32], perm);
    }

    // Tokens 22..34: Reserved cards [0..5] cost, [5..10] bonus, [14..19] shortage
    for slot in 22..34 {
        let base = slot * OBS_DIM;
        permute_vec5_f32(&mut obs[base..base + 5], perm);
        permute_vec5_f32(&mut obs[base + 5..base + 10], perm);
        permute_vec5_f32(&mut obs[base + 14..base + 19], perm);
    }
}

pub fn permute_legal_mask(mask: &[u8; ACTION_SIZE], perm_id: usize) -> [u8; ACTION_SIZE] {
    if perm_id == 0 {
        return *mask;
    }
    let map = &ACTION_PERM_120[perm_id];
    let mut out = [0u8; ACTION_SIZE];
    for a in 0..ACTION_SIZE {
        out[map[a] as usize] = mask[a];
    }
    out
}

pub fn permute_policy(policy: &[f32; ACTION_SIZE], perm_id: usize) -> [f32; ACTION_SIZE] {
    if perm_id == 0 {
        return *policy;
    }
    let map = &ACTION_PERM_120[perm_id];
    let mut out = [0.0f32; ACTION_SIZE];
    for a in 0..ACTION_SIZE {
        out[map[a] as usize] = policy[a];
    }
    out
}

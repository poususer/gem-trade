//! Zero-dependency deterministic PRNGs: SplitMix64 (seeder) and Xoshiro256++ (fast generator).

#[derive(Clone, Debug)]
pub struct Rng {
    s: [u64; 4],
}

#[inline]
pub fn splitmix64(state: &mut u64) -> u64 {
    *state = state.wrapping_add(0x9e37_79b9_7f4a_7c15);
    let mut z = *state;
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

impl Rng {
    pub fn from_seed(seed: u64) -> Self {
        let mut sm = seed ^ 0x517c_c1b7_2722_0a95;
        let s = [
            splitmix64(&mut sm),
            splitmix64(&mut sm),
            splitmix64(&mut sm),
            splitmix64(&mut sm),
        ];
        // Ensure non-zero state
        if s == [0; 4] {
            Self {
                s: [1, 2, 3, 4],
            }
        } else {
            Self { s }
        }
    }

    #[inline]
    pub fn next_u64(&mut self) -> u64 {
        let result = (self.s[0].wrapping_add(self.s[3]))
            .rotate_left(23)
            .wrapping_add(self.s[0]);
        let t = self.s[1] << 17;

        self.s[2] ^= self.s[0];
        self.s[3] ^= self.s[1];
        self.s[1] ^= self.s[2];
        self.s[0] ^= self.s[3];

        self.s[2] ^= t;
        self.s[3] = self.s[3].rotate_left(45);
        result
    }

    #[inline]
    pub fn gen_usize(&mut self, bound: usize) -> usize {
        debug_assert!(bound > 0);
        // Lemire's fast unbiased range reduction
        let x = self.next_u64();
        let m = (x as u128) * (bound as u128);
        (m >> 64) as usize
    }

    #[inline]
    pub fn gen_f32(&mut self) -> f32 {
        // Uniform in [0, 1) with 24 bits of precision
        ((self.next_u64() >> 40) as f32) * (1.0 / ((1u64 << 24) as f32))
    }

    #[inline]
    pub fn gen_f32_open01(&mut self) -> f32 {
        // Strictly in (0, 1)
        let u = ((self.next_u64() >> 40) as f32) + 0.5;
        u * (1.0 / ((1u64 << 24) as f32))
    }

    #[inline]
    pub fn gen_gumbel(&mut self) -> f32 {
        let u = self.gen_f32_open01();
        -(-u.ln()).ln()
    }

    pub fn shuffle<T>(&mut self, slice: &mut [T]) {
        let len = slice.len();
        for i in (1..len).rev() {
            let j = self.gen_usize(i + 1);
            slice.swap(i, j);
        }
    }
}

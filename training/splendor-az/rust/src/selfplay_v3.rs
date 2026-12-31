//! Multi-threaded double-buffered (Bank A / Bank B) self-play manager for UniGER-Net v3-Extreme.
//!
//! Features:
//! - Zero external dependencies: parallelizes tree descent & `encode_uniger_v3` across CPU cores via `std::thread::scope`.
//! - Bank A / Bank B double-buffering so GPU infers Bank A while Rust prepares Bank B.
//! - `K=2` multi-particle Gumbel MCTS for deep searches (`full_sims`), `K=1` for fast searches (`fast_sims`).
//! - Blunder / Swing / Clutch restart anchor pool & continuation sampling with strict `is_restart` flag.
//! - Dense training-only auxiliary targets: `owner_targets[17]`, `next_opp_family`, `future4_flags[2]`.

use std::collections::VecDeque;

use crate::encode_v3::{
    encode_uniger_v3, V3_ACTIONS, V3_D_LEN, V3_ENTITIES, V3_R_LEN, V3_X_LEN,
};
use crate::mcts::SearchStep;
use crate::mcts_v3::{MctsV3Params, MctsV3Search};
use crate::rng::Rng;
use crate::rules::{GameState, Phase};

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct SelfPlayV3Config {
    pub num_envs: u32,        // Total envs split evenly into Bank A & Bank B
    pub full_sims: u32,       // e.g. 64 -> 160 -> 256
    pub fast_sims: u32,       // e.g. 12 -> 16
    pub full_prob: f32,       // e.g. 0.25
    pub max_considered: u32,  // e.g. 8
    pub num_particles_full: u8, // 2
    pub num_threads: u8,      // 0 = auto (available_parallelism capped at 8)
    pub _pad0: [u8; 2],
    pub c_visit: f32,
    pub c_scale: f32,
    pub gumbel_scale: f32,
    pub forced_explore_frac: f32, // 0.15
    pub restart_prob: f32,        // 0.0 in Stage 1 & final 1.5M, 0.12-0.15 in Stage 2-3
    pub temp_threshold_ply: u32,
    pub high_temp: f32,
    pub low_temp: f32,
    pub prob_2p: f32,
    pub prob_3p: f32,
    pub prob_4p: f32,
    pub seed: u64,
}

impl Default for SelfPlayV3Config {
    fn default() -> Self {
        Self {
            num_envs: 64,
            full_sims: 64,
            fast_sims: 12,
            full_prob: 0.25,
            max_considered: 8,
            num_particles_full: 2,
            num_threads: 0,
            _pad0: [0; 2],
            c_visit: 50.0,
            c_scale: 0.5,
            gumbel_scale: 1.0,
            forced_explore_frac: 0.15,
            restart_prob: 0.0,
            temp_threshold_ply: 16,
            high_temp: 1.15,
            low_temp: 0.40,
            prob_2p: 0.30,
            prob_3p: 0.20,
            prob_4p: 0.50,
            seed: 42,
        }
    }
}

/// Fixed-layout C-ABI metadata emitted per completed turn sample (120 bytes, 4-byte aligned).
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct SampleV3Meta {
    pub player_count: u8,
    pub turn_seat: u8,
    pub starting_seat: u8,
    pub is_full_search: u8,
    pub is_restart: u8,
    pub env_mod12: u8,
    pub next_opp_family: u8,   // 0..9, or 255 if none before endgame
    pub future4_high_card: u8, // 0/1
    pub future4_noble: u8,     // 0/1
    pub action_taken: u8,      // 0..72
    pub round: u16,
    pub total_rounds: u16,
    /// Relative owner of each visible market slot (0..12) and noble slot (12..17) at decision time:
    /// `0..4` = relative seat `[self, +1, +2, +3]` who acquired it by endgame, `4` = unowned/empty.
    pub owner_targets: [u8; 17],
    pub _pad: [u8; 1],
    pub winners_dist: [f32; 4],
    pub score_diff: [f32; 4],
    pub bought_diff: [f32; 4],
    pub root_mcts_win_probs: [f32; 4],
    pub turns_left: f32,
}

impl Default for SampleV3Meta {
    fn default() -> Self {
        Self {
            player_count: 4,
            turn_seat: 0,
            starting_seat: 0,
            is_full_search: 0,
            is_restart: 0,
            env_mod12: 0,
            next_opp_family: 255,
            future4_high_card: 0,
            future4_noble: 0,
            action_taken: 0,
            round: 1,
            total_rounds: 1,
            owner_targets: [4; 17],
            _pad: [0; 1],
            winners_dist: [0.0; 4],
            score_diff: [0.0; 4],
            bought_diff: [0.0; 4],
            root_mcts_win_probs: [0.0; 4],
            turns_left: 0.0,
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct SelfPlayV3Stats {
    pub games_finished: u64,
    pub restart_games_finished: u64,
    pub anchor_pool_size: u64,
    pub total_samples_emitted: u64,
    pub total_leaves_evaluated: u64,
    pub games_2p: u64,
    pub games_3p: u64,
    pub games_4p: u64,
    pub avg_rounds_2p: f64,
    pub avg_rounds_3p: f64,
    pub avg_rounds_4p: f64,
}

#[inline]
pub fn action_to_opp_family9(action: usize) -> u8 {
    if action < 12 {
        0 // buy_mkt
    } else if action < 24 {
        1 // res_mkt
    } else if action < 27 {
        2 // blind
    } else if action < 30 {
        3 // buy_res
    } else if action < 35 {
        4 // take1
    } else if action < 45 {
        5 // take2diff
    } else if action < 55 {
        6 // take3diff
    } else if action < 60 {
        7 // take2same
    } else {
        8 // noble / pass (return is same-seat)
    }
}

struct PendingTurnV3 {
    x: Box<[f32]>,
    r: Box<[f32]>,
    d: Box<[f32]>,
    mask: [f32; V3_ENTITIES],
    legal: [u8; V3_ACTIONS],
    policy: [f32; V3_ACTIONS],
    root_mcts_win_probs: [f32; 4],
    root_evaluated: bool,
    turn_seat: u8,
    starting_seat: u8,
    is_full_search: u8,
    is_restart: u8,
    round: u16,
    ply: u16,
    phase: Phase,
    action_taken: u8,
    market_card_ids: [u8; 12],
    noble_ids: [u8; 5],
    /// Event flags occurring during THIS step (used for `future4_flags` lookahead).
    step_high_card: bool,
    step_noble: bool,
}

struct ReadySampleV3 {
    x: Box<[f32]>,
    r: Box<[f32]>,
    d: Box<[f32]>,
    mask: [f32; V3_ENTITIES],
    legal: [u8; V3_ACTIONS],
    policy: [f32; V3_ACTIONS],
    meta: SampleV3Meta,
}

struct EnvSlotV3 {
    real_state: GameState,
    mcts: MctsV3Search,
    rng: Rng,
    turn_buffer: Vec<PendingTurnV3>,
    current_is_full: bool,
    current_is_restart: bool,
    awaiting_leaf: bool,
    prev_root_win_probs: [f32; 4],
    has_prev_root_wp: bool,
    /// Anchor candidates discovered during this game (Blunder/Swing/Clutch).
    local_anchors: Vec<GameState>,
    /// Tracks which absolute seat eventually bought each card_id (`0..90`, `255` = unbought).
    final_card_owner: [u8; 90],
}

const ANCHOR_POOL_CAP: usize = 2048;

pub struct SelfPlayV3Manager {
    cfg: SelfPlayV3Config,
    banks: [Vec<EnvSlotV3>; 2],
    pending_eval_envs: [Vec<usize>; 2],
    ready_samples: VecDeque<ReadySampleV3>,
    anchor_pool: VecDeque<GameState>,
    master_rng: Rng,
    stats: SelfPlayV3Stats,
    rounds_sum_2p: u64,
    rounds_sum_3p: u64,
    rounds_sum_4p: u64,
    num_threads: usize,
}

impl SelfPlayV3Manager {
    pub fn new(cfg: SelfPlayV3Config) -> Self {
        let mut master_rng = Rng::from_seed(cfg.seed);
        let total = cfg.num_envs.max(2) as usize;
        let n0 = (total + 1) / 2;
        let n1 = total - n0;
        let threads = if cfg.num_threads > 0 {
            cfg.num_threads as usize
        } else {
            std::thread::available_parallelism()
                .map(|p| p.get().clamp(1, 8))
                .unwrap_or(1)
        };

        let make_env = |idx: usize, master: &mut Rng| -> EnvSlotV3 {
            let mut env_rng = Rng::from_seed(master.next_u64() ^ ((idx as u64 + 1) * 0x9e37_79b9));
            let pc = sample_player_count(&cfg, &mut env_rng);
            let ss = (env_rng.next_u64() as u8) % pc;
            let real_state = GameState::new_with_starting_seat(pc, ss, &mut env_rng);
            let mut slot = EnvSlotV3 {
                real_state,
                mcts: MctsV3Search::new(),
                rng: env_rng,
                turn_buffer: Vec::with_capacity(96),
                current_is_full: false,
                current_is_restart: false,
                awaiting_leaf: false,
                prev_root_win_probs: [0.0; 4],
                has_prev_root_wp: false,
                local_anchors: Vec::with_capacity(8),
                final_card_owner: [255; 90],
            };
            start_turn_search_v3(&cfg, &mut slot);
            slot
        };

        let mut b0 = Vec::with_capacity(n0);
        for i in 0..n0 {
            b0.push(make_env(i, &mut master_rng));
        }
        let mut b1 = Vec::with_capacity(n1);
        for i in 0..n1 {
            b1.push(make_env(n0 + i, &mut master_rng));
        }

        Self {
            cfg,
            banks: [b0, b1],
            pending_eval_envs: [Vec::with_capacity(n0), Vec::with_capacity(n1)],
            ready_samples: VecDeque::with_capacity(4096),
            anchor_pool: VecDeque::with_capacity(ANCHOR_POOL_CAP),
            master_rng,
            stats: SelfPlayV3Stats::default(),
            rounds_sum_2p: 0,
            rounds_sum_3p: 0,
            rounds_sum_4p: 0,
            num_threads: threads,
        }
    }

    /// Update dynamic curriculum parameters (e.g. `full_sims`, `fast_sims`, `restart_prob`) on the fly.
    pub fn set_curriculum(&mut self, full_sims: u32, fast_sims: u32, restart_prob: f32) {
        self.cfg.full_sims = full_sims.max(1);
        self.cfg.fast_sims = fast_sims.max(1);
        self.cfg.restart_prob = restart_prob.clamp(0.0, 0.5);
    }

    pub fn collect_leaves_bank(
        &mut self,
        bank_id: usize,
        out_x: &mut [f32],
        out_r: &mut [f32],
        out_d: &mut [f32],
        out_mask: &mut [f32],
        out_legal: &mut [u8],
        out_leaf_seats: Option<&mut [u8]>,
        out_env_ids: Option<&mut [u32]>,
        max_batch: usize,
    ) -> usize {
        let bank = bank_id & 1;
        let n_envs = self.banks[bank].len();
        // Refuse to silently discard un-applied leaves (which would orphan awaiting_leaf envs).
        if !self.pending_eval_envs[bank].is_empty() {
            return 0;
        }

        let cap = max_batch.min(n_envs);
        if cap == 0 {
            return 0;
        }

        // First advance any Ready/Done turns serially (fast & handles game flush/anchor pool).
        let mut active_indices: Vec<usize> = Vec::with_capacity(cap);
        for env_idx in 0..n_envs {
            if active_indices.len() >= cap {
                break;
            }
            if self.banks[bank][env_idx].awaiting_leaf {
                continue;
            }
            loop {
                match self.banks[bank][env_idx].mcts.step_if_ready() {
                    SearchStep::NeedLeaf => {
                        active_indices.push(env_idx);
                        break;
                    }
                    SearchStep::Done(action) => {
                        finish_turn_and_advance_v3(
                            &self.cfg,
                            &mut self.banks[bank][env_idx],
                            env_idx + bank * 1024,
                            action,
                            &mut self.ready_samples,
                            &mut self.anchor_pool,
                            &mut self.master_rng,
                            &mut self.stats,
                            &mut self.rounds_sum_2p,
                            &mut self.rounds_sum_3p,
                            &mut self.rounds_sum_4p,
                        );
                    }
                }
            }
        }
        let pending = &mut self.pending_eval_envs[bank];

        let n = active_indices.len();
        if n == 0 {
            return 0;
        }

        // Parallelize leaf encoding across CPU cores using zero-dependency `std::thread::scope`.
        // We map `active_indices` to disjoint mutable slice chunks when n >= 8 && num_threads > 1.
        let envs = &mut self.banks[bank];
        if self.num_threads <= 1 || n < 8 {
            for (slot_pos, &env_idx) in active_indices.iter().enumerate() {
                envs[env_idx].mcts.write_pending_leaf_v3(
                    &mut out_x[slot_pos * V3_X_LEN..(slot_pos + 1) * V3_X_LEN],
                    &mut out_r[slot_pos * V3_R_LEN..(slot_pos + 1) * V3_R_LEN],
                    &mut out_d[slot_pos * V3_D_LEN..(slot_pos + 1) * V3_D_LEN],
                    &mut out_mask[slot_pos * V3_ENTITIES..(slot_pos + 1) * V3_ENTITIES],
                    &mut out_legal[slot_pos * V3_ACTIONS..(slot_pos + 1) * V3_ACTIONS],
                );
                envs[env_idx].awaiting_leaf = true;
            }
        } else {
            let chunk_size = (n + self.num_threads - 1) / self.num_threads;
            let envs_ref: &[EnvSlotV3] = envs;
            std::thread::scope(|s| {
                let mut x_rem = &mut out_x[..n * V3_X_LEN];
                let mut r_rem = &mut out_r[..n * V3_R_LEN];
                let mut d_rem = &mut out_d[..n * V3_D_LEN];
                let mut m_rem = &mut out_mask[..n * V3_ENTITIES];
                let mut l_rem = &mut out_legal[..n * V3_ACTIONS];
                let mut idx_rem = &active_indices[..n];

                while !idx_rem.is_empty() {
                    let take = chunk_size.min(idx_rem.len());
                    let (xc, xr) = x_rem.split_at_mut(take * V3_X_LEN);
                    let (rc, rr) = r_rem.split_at_mut(take * V3_R_LEN);
                    let (dc, dr) = d_rem.split_at_mut(take * V3_D_LEN);
                    let (mc, mr) = m_rem.split_at_mut(take * V3_ENTITIES);
                    let (lc, lr) = l_rem.split_at_mut(take * V3_ACTIONS);
                    let (ic, ir) = idx_rem.split_at(take);
                    x_rem = xr;
                    r_rem = rr;
                    d_rem = dr;
                    m_rem = mr;
                    l_rem = lr;
                    idx_rem = ir;

                    s.spawn(move || {
                        for (j, &env_idx) in ic.iter().enumerate() {
                            envs_ref[env_idx].mcts.write_pending_leaf_v3(
                                &mut xc[j * V3_X_LEN..(j + 1) * V3_X_LEN],
                                &mut rc[j * V3_R_LEN..(j + 1) * V3_R_LEN],
                                &mut dc[j * V3_D_LEN..(j + 1) * V3_D_LEN],
                                &mut mc[j * V3_ENTITIES..(j + 1) * V3_ENTITIES],
                                &mut lc[j * V3_ACTIONS..(j + 1) * V3_ACTIONS],
                            );
                        }
                    });
                }
            });
            for &env_idx in &active_indices {
                envs[env_idx].awaiting_leaf = true;
            }
        }

        if let Some(seats_out) = out_leaf_seats {
            for (slot_pos, &env_idx) in active_indices.iter().enumerate() {
                seats_out[slot_pos] = envs[env_idx].mcts.pending_leaf_turn_seat();
            }
        }
        if let Some(ids_out) = out_env_ids {
            for (slot_pos, &env_idx) in active_indices.iter().enumerate() {
                ids_out[slot_pos] = (env_idx + bank * 1024) as u32;
            }
        }
        pending.extend_from_slice(&active_indices);
        n
    }

    pub fn apply_evals_bank(
        &mut self,
        bank_id: usize,
        policy_logits: &[f32],
        values_rel: &[f32],
        n_leaves: usize,
    ) -> Result<(), &'static str> {
        let bank = bank_id & 1;
        let pending = &mut self.pending_eval_envs[bank];
        if n_leaves != pending.len() {
            return Err("n_leaves mismatch with pending bank batch");
        }
        if policy_logits.len() < n_leaves * V3_ACTIONS || values_rel.len() < n_leaves * 4 {
            return Err("input buffer too small");
        }
        self.stats.total_leaves_evaluated += n_leaves as u64;

        let finished_actions: Vec<(usize, usize)> = {
            let envs = &mut self.banks[bank];
            let mut done_list = Vec::new();
            for i in 0..n_leaves {
                let env_idx = pending[i];
                let p_slice = &policy_logits[i * V3_ACTIONS..(i + 1) * V3_ACTIONS];
                let v_slice = &values_rel[i * 4..(i + 1) * 4];
                let slot = &mut envs[env_idx];
                slot.awaiting_leaf = false;
                if let SearchStep::Done(action) = slot.mcts.apply_eval(p_slice, v_slice, &mut slot.rng) {
                    done_list.push((env_idx, action));
                }
            }
            done_list
        };
        pending.clear();

        for (env_idx, action) in finished_actions {
            finish_turn_and_advance_v3(
                &self.cfg,
                &mut self.banks[bank][env_idx],
                env_idx + bank * 1024,
                action,
                &mut self.ready_samples,
                &mut self.anchor_pool,
                &mut self.master_rng,
                &mut self.stats,
                &mut self.rounds_sum_2p,
                &mut self.rounds_sum_3p,
                &mut self.rounds_sum_4p,
            );
        }
        Ok(())
    }

    pub fn pending_samples(&self) -> usize {
        self.ready_samples.len()
    }

    pub fn pop_samples(
        &mut self,
        out_x: &mut [f32],
        out_r: &mut [f32],
        out_d: &mut [f32],
        out_mask: &mut [f32],
        out_legal: &mut [u8],
        out_policy: &mut [f32],
        out_meta: &mut [SampleV3Meta],
        max_samples: usize,
    ) -> usize {
        let n = max_samples.min(self.ready_samples.len());
        for i in 0..n {
            let s = self.ready_samples.pop_front().unwrap();
            out_x[i * V3_X_LEN..(i + 1) * V3_X_LEN].copy_from_slice(&s.x);
            out_r[i * V3_R_LEN..(i + 1) * V3_R_LEN].copy_from_slice(&s.r);
            out_d[i * V3_D_LEN..(i + 1) * V3_D_LEN].copy_from_slice(&s.d);
            out_mask[i * V3_ENTITIES..(i + 1) * V3_ENTITIES].copy_from_slice(&s.mask);
            out_legal[i * V3_ACTIONS..(i + 1) * V3_ACTIONS].copy_from_slice(&s.legal);
            out_policy[i * V3_ACTIONS..(i + 1) * V3_ACTIONS].copy_from_slice(&s.policy);
            out_meta[i] = s.meta;
        }
        n
    }

    pub fn stats(&self) -> SelfPlayV3Stats {
        let mut st = self.stats;
        st.anchor_pool_size = self.anchor_pool.len() as u64;
        st
    }
}

fn finish_turn_and_advance_v3(
    cfg: &SelfPlayV3Config,
    slot: &mut EnvSlotV3,
    global_env_idx: usize,
    action: usize,
    ready_samples: &mut VecDeque<ReadySampleV3>,
    anchor_pool: &mut VecDeque<GameState>,
    master_rng: &mut Rng,
    stats: &mut SelfPlayV3Stats,
    rounds_sum_2p: &mut u64,
    rounds_sum_3p: &mut u64,
    rounds_sum_4p: &mut u64,
) {
    let n = slot.real_state.player_count as usize;
    let turn_seat = slot.real_state.turn;
    let root_evaluated = slot.mcts.was_root_evaluated();
    let root_mcts_win_probs = if root_evaluated {
        slot.mcts.root_mcts_win_probs_rel()
    } else {
        [0.0; 4]
    };

    // Detect Blunder / Swing / Clutch anchor positions from complete (non-restart) games
    if !slot.current_is_restart && root_evaluated && slot.real_state.phase == Phase::Act {
        let mut abs_wp = [0.0f32; 4];
        for off in 0..n {
            abs_wp[(turn_seat as usize + off) % n] = root_mcts_win_probs[off];
        }
        let mut is_anchor = false;
        if slot.has_prev_root_wp {
            let max_swing = (0..n)
                .map(|s| (abs_wp[s] - slot.prev_root_win_probs[s]).abs())
                .fold(0.0f32, f32::max);
            let self_drop = slot.prev_root_win_probs[turn_seat as usize] - abs_wp[turn_seat as usize];
            if max_swing >= 0.20 || self_drop >= 0.15 {
                is_anchor = true;
            }
        }
        let mut scores: [u16; 4] = [0; 4];
        for s in 0..n {
            scores[s] = slot.real_state.players[s].score;
        }
        let mut sorted = scores[..n].to_vec();
        sorted.sort_unstable_by(|a, b| b.cmp(a));
        if sorted[0] >= 12 && (sorted[0] - sorted[1]) <= 3 {
            is_anchor = true;
        }
        if is_anchor && slot.local_anchors.len() < 4 {
            slot.local_anchors.push(slot.real_state);
        }
        slot.prev_root_win_probs = abs_wp;
        slot.has_prev_root_wp = true;
    }

    // Encode decision-time v3 observation tensors
    let mut x = vec![0.0f32; V3_X_LEN].into_boxed_slice();
    let mut r = vec![0.0f32; V3_R_LEN].into_boxed_slice();
    let mut d = vec![0.0f32; V3_D_LEN].into_boxed_slice();
    let mut mask = [0.0f32; V3_ENTITIES];
    let mut legal = [0u8; V3_ACTIONS];
    encode_uniger_v3(&slot.real_state, &mut x, &mut r, &mut d, &mut mask, &mut legal);

    let mut market_card_ids = [255u8; 12];
    for t in 0..3 {
        for s in 0..4 {
            if let Some(ref c) = slot.real_state.market[t][s] {
                market_card_ids[t * 4 + s] = c.id;
            }
        }
    }
    let mut noble_ids = [255u8; 5];
    for ni in 0..(slot.real_state.noble_count as usize) {
        if slot.real_state.nobles[ni].claimed_by < 0 {
            noble_ids[ni] = slot.real_state.nobles[ni].id;
        }
    }

    let phase_before = slot.real_state.phase;
    let round_before = slot.real_state.round;
    let ply_before = slot.real_state.ply;
    let starting_seat = slot.real_state.starting_seat;

    let outcome = slot.real_state.step(action);
    if outcome.bought_card_id < 90 {
        slot.final_card_owner[outcome.bought_card_id as usize] = turn_seat;
    }
    let step_high_card = outcome.bought_points >= 3 || (outcome.bought_tier >= 1 && outcome.bought_points >= 2);
    let step_noble = outcome.claimed_noble;

    slot.turn_buffer.push(PendingTurnV3 {
        x,
        r,
        d,
        mask,
        legal,
        policy: *slot.mcts.improved_policy(),
        root_mcts_win_probs,
        root_evaluated,
        turn_seat,
        starting_seat,
        is_full_search: u8::from(slot.current_is_full),
        is_restart: u8::from(slot.current_is_restart),
        round: round_before,
        ply: ply_before,
        phase: phase_before,
        action_taken: action as u8,
        market_card_ids,
        noble_ids,
        step_high_card,
        step_noble,
    });

    if slot.real_state.done {
        flush_finished_game_v3(
            slot,
            global_env_idx,
            ready_samples,
            anchor_pool,
            stats,
            rounds_sum_2p,
            rounds_sum_3p,
            rounds_sum_4p,
        );
        // Decide whether next game is a Blunder/Swing/Clutch restart
        let do_restart = cfg.restart_prob > 0.0
            && !anchor_pool.is_empty()
            && slot.rng.gen_f32() < cfg.restart_prob;
        if do_restart {
            let pick = slot.rng.gen_usize(anchor_pool.len());
            let mut anchor_st = anchor_pool[pick];
            // Re-determinize hidden info slightly so restarted continuation doesn't leak old deck order
            let viewer = anchor_st.turn as usize;
            anchor_st = anchor_st.determinize(viewer, &mut slot.rng);
            slot.real_state = anchor_st;
            slot.current_is_restart = true;
        } else {
            let pc = sample_player_count(cfg, master_rng);
            let ss = (master_rng.next_u64() as u8) % pc;
            slot.real_state = GameState::new_with_starting_seat(pc, ss, &mut slot.rng);
            slot.current_is_restart = false;
        }
        slot.prev_root_win_probs = [0.0; 4];
        slot.has_prev_root_wp = false;
        slot.local_anchors.clear();
        slot.final_card_owner = [255; 90];
    }

    start_turn_search_v3(cfg, slot);
}

fn flush_finished_game_v3(
    slot: &mut EnvSlotV3,
    global_env_idx: usize,
    ready_samples: &mut VecDeque<ReadySampleV3>,
    anchor_pool: &mut VecDeque<GameState>,
    stats: &mut SelfPlayV3Stats,
    rounds_sum_2p: &mut u64,
    rounds_sum_3p: &mut u64,
    rounds_sum_4p: &mut u64,
) {
    let st = &slot.real_state;
    let n = st.player_count as usize;
    let total_rounds = st.round;
    let total_plies = st.ply;

    // Push newly discovered anchors into global ring pool (only from complete games)
    if !slot.current_is_restart {
        for anc in slot.local_anchors.drain(..) {
            if anchor_pool.len() >= ANCHOR_POOL_CAP {
                anchor_pool.pop_front();
            }
            anchor_pool.push_back(anc);
        }
    } else {
        slot.local_anchors.clear();
        stats.restart_games_finished += 1;
    }

    stats.games_finished += 1;
    match st.player_count {
        2 => {
            stats.games_2p += 1;
            *rounds_sum_2p += total_rounds as u64;
            stats.avg_rounds_2p = *rounds_sum_2p as f64 / stats.games_2p as f64;
        }
        3 => {
            stats.games_3p += 1;
            *rounds_sum_3p += total_rounds as u64;
            stats.avg_rounds_3p = *rounds_sum_3p as f64 / stats.games_3p as f64;
        }
        _ => {
            stats.games_4p += 1;
            *rounds_sum_4p += total_rounds as u64;
            stats.avg_rounds_4p = *rounds_sum_4p as f64 / stats.games_4p as f64;
        }
    }

    let mut max_score = 0u16;
    let mut min_bought = u16::MAX;
    for i in 0..n {
        if st.players[i].score > max_score {
            max_score = st.players[i].score;
        }
        if st.players[i].bought < min_bought {
            min_bought = st.players[i].bought;
        }
    }

    // Build noble_id -> final claiming seat table
    let mut final_noble_owner = [255u8; 10];
    for ni in 0..(st.noble_count as usize) {
        let nb = &st.nobles[ni];
        if nb.id < 10 && nb.claimed_by >= 0 {
            final_noble_owner[nb.id as usize] = nb.claimed_by as u8;
        }
    }

    let buf_len = slot.turn_buffer.len();
    // Precompute next_opp_family & future4_flags for every buffered turn
    let mut next_opp = vec![255u8; buf_len];
    let mut fut4_hi = vec![0u8; buf_len];
    let mut fut4_nob = vec![0u8; buf_len];
    for i in 0..buf_len {
        let my_seat = slot.turn_buffer[i].turn_seat;
        for j in (i + 1)..buf_len {
            let nxt = &slot.turn_buffer[j];
            if nxt.turn_seat != my_seat && nxt.phase == Phase::Act {
                next_opp[i] = action_to_opp_family9(nxt.action_taken as usize);
                break;
            }
        }
        let end_j = (i + 5).min(buf_len);
        for j in (i + 1)..end_j {
            if slot.turn_buffer[j].step_high_card {
                fut4_hi[i] = 1;
            }
            if slot.turn_buffer[j].step_noble {
                fut4_nob[i] = 1;
            }
        }
    }

    let card_owners = slot.final_card_owner;
    for (i, sample) in slot.turn_buffer.drain(..).enumerate() {
        let ref_seat = sample.turn_seat as usize;
        let winners_dist = st.winners_dist_rel(ref_seat);
        let mut score_diff = [0.0f32; 4];
        let mut bought_diff = [0.0f32; 4];
        for off in 0..n {
            let s = (ref_seat + off) % n;
            score_diff[off] = (st.players[s].score as f32) - (max_score as f32);
            bought_diff[off] = (st.players[s].bought as f32) - (min_bought as f32);
        }
        let turns_left = (total_plies.saturating_sub(sample.ply) as f32) / (n as f32);
        let root_mcts_win_probs = if sample.root_evaluated {
            sample.root_mcts_win_probs
        } else {
            winners_dist
        };

        let mut owner_targets = [4u8; 17];
        for ms in 0..12 {
            let cid = sample.market_card_ids[ms];
            if cid < 90 && card_owners[cid as usize] < n as u8 {
                let abs_owner = card_owners[cid as usize] as usize;
                owner_targets[ms] = ((abs_owner + n - ref_seat) % n) as u8;
            }
        }
        for ni in 0..5 {
            let nid = sample.noble_ids[ni];
            if nid < 10 && final_noble_owner[nid as usize] < n as u8 {
                let abs_owner = final_noble_owner[nid as usize] as usize;
                owner_targets[12 + ni] = ((abs_owner + n - ref_seat) % n) as u8;
            }
        }

        ready_samples.push_back(ReadySampleV3 {
            x: sample.x,
            r: sample.r,
            d: sample.d,
            mask: sample.mask,
            legal: sample.legal,
            policy: sample.policy,
            meta: SampleV3Meta {
                player_count: st.player_count,
                turn_seat: sample.turn_seat,
                starting_seat: sample.starting_seat,
                is_full_search: sample.is_full_search,
                is_restart: sample.is_restart,
                env_mod12: (global_env_idx % 12) as u8,
                next_opp_family: next_opp[i],
                future4_high_card: fut4_hi[i],
                future4_noble: fut4_nob[i],
                action_taken: sample.action_taken,
                round: sample.round,
                total_rounds,
                owner_targets,
                _pad: [0; 1],
                winners_dist,
                score_diff,
                bought_diff,
                root_mcts_win_probs,
                turns_left,
            },
        });
        stats.total_samples_emitted += 1;
    }
}

fn sample_player_count(cfg: &SelfPlayV3Config, rng: &mut Rng) -> u8 {
    let w2 = cfg.prob_2p.max(0.0);
    let w3 = cfg.prob_3p.max(0.0);
    let w4 = cfg.prob_4p.max(0.0);
    let total = w2 + w3 + w4;
    if total <= 0.0 {
        return 4;
    }
    let u = rng.gen_f32() * total;
    if u < w2 {
        2
    } else if u < w2 + w3 {
        3
    } else {
        4
    }
}

fn start_turn_search_v3(cfg: &SelfPlayV3Config, slot: &mut EnvSlotV3) {
    let is_full = slot.rng.gen_f32() < cfg.full_prob;
    slot.current_is_full = is_full;
    let sims = if is_full { cfg.full_sims } else { cfg.fast_sims }.max(1);
    let particles = if is_full {
        cfg.num_particles_full.clamp(1, 2)
    } else {
        1
    };
    let temp = if (slot.real_state.ply as u32) < cfg.temp_threshold_ply {
        cfg.high_temp
    } else {
        cfg.low_temp
    };
    let adaptive_considered = cfg.max_considered.min((sims / 4).max(4)).max(2);
    let params = MctsV3Params {
        num_sims: sims,
        max_considered: adaptive_considered,
        num_particles: particles,
        c_visit: cfg.c_visit,
        c_scale: cfg.c_scale,
        gumbel_scale: cfg.gumbel_scale * temp,
        forced_explore_frac: cfg.forced_explore_frac,
    };
    slot.mcts.reset_from_real(&slot.real_state, params, &mut slot.rng);
}

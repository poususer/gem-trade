//! Multi-game batched self-play manager with Playout Cap Randomization and replay sample emission.

use std::collections::VecDeque;

use crate::encode::{encode_state_v, ENCODER_VERSION_V1};
use crate::mcts::{MctsParams, MctsSearch, SearchStep};
use crate::rng::Rng;
use crate::rules::GameState;
use crate::symmetry::{ACTION_SIZE, OBS_DIM, OBS_TOKENS};

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct SelfPlayConfig {
    pub num_envs: u32,
    pub full_sims: u32,
    pub fast_sims: u32,
    pub full_prob: f32,
    pub max_considered: u32,
    pub c_visit: f32,
    pub c_scale: f32,
    pub gumbel_scale: f32,
    pub temp_threshold_ply: u32,
    pub high_temp: f32,
    pub low_temp: f32,
    pub prob_2p: f32,
    pub prob_3p: f32,
    pub prob_4p: f32,
    pub seed: u64,
    /// Encoder version: `1` (legacy v1) or `15` (v1.5 zero-slot enriched features).
    pub encoder_version: u8,
    pub _pad: [u8; 7],
}

impl Default for SelfPlayConfig {
    fn default() -> Self {
        Self {
            num_envs: 256,
            full_sims: 192,
            fast_sims: 32,
            full_prob: 0.25,
            max_considered: 16,
            c_visit: 50.0,
            c_scale: 0.1,
            gumbel_scale: 1.0,
            temp_threshold_ply: 24,
            high_temp: 1.0,
            low_temp: 0.25,
            prob_2p: 0.2,
            prob_3p: 0.1,
            prob_4p: 0.7,
            seed: 42,
            encoder_version: ENCODER_VERSION_V1,
            _pad: [0; 7],
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct SampleMeta {
    pub player_count: u8,
    pub turn_seat: u8,
    pub is_full_search: u8,
    /// `env_idx % 12` (`lcm(2,3,4) = 12`) so Python recovers `env_idx % player_count` identically for 2p/3p/4p.
    pub env_mod12: u8,
    pub round: u16,
    pub total_rounds: u16,
    /// Relative win distribution `[self, +1, +2, +3]` summing to 1.0.
    pub winners_dist: [f32; 4],
    /// Relative `(final_score[seat] - max_final_score)` in `[self, +1, +2, +3]`.
    pub score_diff: [f32; 4],
    /// Remaining full rounds from this decision point to endgame.
    pub turns_left: f32,
    /// Relative final bought cards count in `[self, +1, +2, +3]`.
    pub final_bought: [f32; 4],
    /// Root MCTS improved win probability distribution `[self, +1, +2, +3]` summing to 1.0.
    pub root_mcts_win_probs: [f32; 4],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct SelfPlayStats {
    pub games_finished: u64,
    pub total_samples_emitted: u64,
    pub total_leaves_evaluated: u64,
    pub games_2p: u64,
    pub games_3p: u64,
    pub games_4p: u64,
    pub avg_rounds_2p: f64,
    pub avg_rounds_3p: f64,
    pub avg_rounds_4p: f64,
}

struct PendingTurnSample {
    obs: Vec<f32>,
    token_mask: [f32; OBS_TOKENS],
    legal_mask: [u8; ACTION_SIZE],
    policy: [f32; ACTION_SIZE],
    root_mcts_win_probs: [f32; 4],
    root_evaluated: bool,
    turn_seat: u8,
    is_full_search: u8,
    round: u16,
    ply: u16,
}

pub struct ReadySample {
    pub obs: Vec<f32>,
    pub token_mask: [f32; OBS_TOKENS],
    pub legal_mask: [u8; ACTION_SIZE],
    pub policy: [f32; ACTION_SIZE],
    pub meta: SampleMeta,
}

struct EnvSlot {
    real_state: GameState,
    mcts: MctsSearch,
    rng: Rng,
    turn_buffer: Vec<PendingTurnSample>,
    current_is_full: bool,
    awaiting_leaf: bool,
}

pub struct SelfPlayManager {
    cfg: SelfPlayConfig,
    envs: Vec<EnvSlot>,
    pending_eval_envs: Vec<usize>,
    ready_samples: VecDeque<ReadySample>,
    master_rng: Rng,
    cursor: usize,
    stats: SelfPlayStats,
    rounds_sum_2p: u64,
    rounds_sum_3p: u64,
    rounds_sum_4p: u64,
}

impl SelfPlayManager {
    pub fn new(cfg: SelfPlayConfig) -> Self {
        let mut master_rng = Rng::from_seed(cfg.seed);
        let n = cfg.num_envs.max(1) as usize;
        let mut envs = Vec::with_capacity(n);

        for i in 0..n {
            let mut env_rng = Rng::from_seed(master_rng.next_u64() ^ ((i as u64 + 1) * 0x9e37));
            let pc = sample_player_count(&cfg, &mut env_rng);
            let real_state = GameState::new(pc, &mut env_rng);
            let mut slot = EnvSlot {
                real_state,
                mcts: MctsSearch::new(),
                rng: env_rng,
                turn_buffer: Vec::with_capacity(128),
                current_is_full: false,
                awaiting_leaf: false,
            };
            start_turn_search(&cfg, &mut slot);
            envs.push(slot);
        }

        Self {
            cfg,
            envs,
            pending_eval_envs: Vec::with_capacity(n),
            ready_samples: VecDeque::with_capacity(4096),
            master_rng,
            cursor: 0,
            stats: SelfPlayStats::default(),
            rounds_sum_2p: 0,
            rounds_sum_3p: 0,
            rounds_sum_4p: 0,
        }
    }

    pub fn collect_leaves(
        &mut self,
        out_obs: &mut [f32],
        out_token_mask: &mut [f32],
        out_legal_mask: &mut [u8],
        max_batch: usize,
    ) -> usize {
        self.collect_leaves_internal(
            out_obs,
            out_token_mask,
            out_legal_mask,
            None,
            None,
            max_batch,
        )
    }

    pub fn collect_leaves_ex(
        &mut self,
        out_obs: &mut [f32],
        out_token_mask: &mut [f32],
        out_legal_mask: &mut [u8],
        out_env_ids: &mut [u32],
        out_root_seats: &mut [u8],
        max_batch: usize,
    ) -> usize {
        self.collect_leaves_internal(
            out_obs,
            out_token_mask,
            out_legal_mask,
            Some(out_env_ids),
            Some(out_root_seats),
            max_batch,
        )
    }

    fn collect_leaves_internal(
        &mut self,
        out_obs: &mut [f32],
        out_token_mask: &mut [f32],
        out_legal_mask: &mut [u8],
        mut out_env_ids: Option<&mut [u32]>,
        mut out_root_seats: Option<&mut [u8]>,
        max_batch: usize,
    ) -> usize {
        self.pending_eval_envs.clear();
        let n_envs = self.envs.len();
        let cap = max_batch.min(n_envs);
        let mut count = 0usize;

        for offset in 0..n_envs {
            if count >= cap {
                self.cursor = (self.cursor + offset) % n_envs;
                break;
            }
            let env_idx = (self.cursor + offset) % n_envs;
            if self.envs[env_idx].awaiting_leaf {
                continue;
            }
            loop {
                let slot = &mut self.envs[env_idx];
                match slot.mcts.step_if_ready() {
                    SearchStep::NeedLeaf => {
                        let o_off = count * OBS_TOKENS * OBS_DIM;
                        let m_off = count * OBS_TOKENS;
                        let l_off = count * ACTION_SIZE;
                        slot.mcts.write_pending_leaf(
                            &mut out_obs[o_off..o_off + OBS_TOKENS * OBS_DIM],
                            &mut out_token_mask[m_off..m_off + OBS_TOKENS],
                            &mut out_legal_mask[l_off..l_off + ACTION_SIZE],
                        );
                        if let Some(ref mut ids) = out_env_ids {
                            ids[count] = env_idx as u32;
                        }
                        if let Some(ref mut seats) = out_root_seats {
                            seats[count] = slot.real_state.turn;
                        }
                        slot.awaiting_leaf = true;
                        self.pending_eval_envs.push(env_idx);
                        count += 1;
                        break;
                    }
                    SearchStep::Done(action) => {
                        self.finish_turn_and_advance(env_idx, action);
                    }
                }
            }
        }
        count
    }

    pub fn apply_evals(
        &mut self,
        policy_logits: &[f32],
        values_rel: &[f32],
        n_leaves: usize,
    ) -> Result<(), &'static str> {
        if n_leaves != self.pending_eval_envs.len() {
            return Err("n_leaves mismatch with pending batch");
        }
        if policy_logits.len() < n_leaves * ACTION_SIZE || values_rel.len() < n_leaves * 4 {
            return Err("input buffer too small");
        }
        self.stats.total_leaves_evaluated += n_leaves as u64;

        for i in 0..n_leaves {
            let env_idx = self.pending_eval_envs[i];
            let p_slice = &policy_logits[i * ACTION_SIZE..(i + 1) * ACTION_SIZE];
            let v_slice = &values_rel[i * 4..(i + 1) * 4];
            let slot = &mut self.envs[env_idx];
            slot.awaiting_leaf = false;
            if let SearchStep::Done(action) = slot.mcts.apply_eval(p_slice, v_slice, &mut slot.rng) {
                self.finish_turn_and_advance(env_idx, action);
            }
        }
        self.pending_eval_envs.clear();
        Ok(())
    }

    fn finish_turn_and_advance(&mut self, env_idx: usize, action: usize) {
        let slot = &mut self.envs[env_idx];
        let mut obs = vec![0.0f32; OBS_TOKENS * OBS_DIM];
        let mut token_mask = [0.0f32; OBS_TOKENS];
        encode_state_v(&slot.real_state, &mut obs, &mut token_mask, self.cfg.encoder_version);
        let root_evaluated = slot.mcts.was_root_evaluated();
        let root_mcts_win_probs = if root_evaluated {
            slot.mcts.root_mcts_win_probs_rel()
        } else {
            [0.0; 4]
        };

        slot.turn_buffer.push(PendingTurnSample {
            obs,
            token_mask,
            legal_mask: *slot.mcts.root_legal_mask(),
            policy: *slot.mcts.improved_policy(),
            root_mcts_win_probs,
            root_evaluated,
            turn_seat: slot.real_state.turn,
            is_full_search: u8::from(slot.current_is_full),
            round: slot.real_state.round,
            ply: slot.real_state.ply,
        });

        slot.real_state.step(action);

        if slot.real_state.done {
            self.flush_finished_game(env_idx);
            let pc = sample_player_count(&self.cfg, &mut self.master_rng);
            let slot = &mut self.envs[env_idx];
            slot.real_state = GameState::new(pc, &mut slot.rng);
        }

        let slot = &mut self.envs[env_idx];
        start_turn_search(&self.cfg, slot);
    }

    fn flush_finished_game(&mut self, env_idx: usize) {
        let slot = &mut self.envs[env_idx];
        let st = &slot.real_state;
        let n = st.player_count as usize;
        let total_rounds = st.round;
        let total_plies = st.ply;

        let mut max_score = 0u16;
        for i in 0..n {
            if st.players[i].score > max_score {
                max_score = st.players[i].score;
            }
        }

        self.stats.games_finished += 1;
        match st.player_count {
            2 => {
                self.stats.games_2p += 1;
                self.rounds_sum_2p += total_rounds as u64;
                self.stats.avg_rounds_2p = self.rounds_sum_2p as f64 / self.stats.games_2p as f64;
            }
            3 => {
                self.stats.games_3p += 1;
                self.rounds_sum_3p += total_rounds as u64;
                self.stats.avg_rounds_3p = self.rounds_sum_3p as f64 / self.stats.games_3p as f64;
            }
            _ => {
                self.stats.games_4p += 1;
                self.rounds_sum_4p += total_rounds as u64;
                self.stats.avg_rounds_4p = self.rounds_sum_4p as f64 / self.stats.games_4p as f64;
            }
        }

        for sample in slot.turn_buffer.drain(..) {
            let ref_seat = sample.turn_seat as usize;
            let winners_dist = st.winners_dist_rel(ref_seat);
            let mut score_diff = [0.0f32; 4];
            let mut final_bought = [0.0f32; 4];
            for off in 0..n {
                let s = (ref_seat + off) % n;
                score_diff[off] = (st.players[s].score as f32) - (max_score as f32);
                final_bought[off] = st.players[s].bought as f32;
            }
            let turns_left = (total_plies.saturating_sub(sample.ply) as f32) / (n as f32);
            let root_mcts_win_probs = if sample.root_evaluated {
                sample.root_mcts_win_probs
            } else {
                winners_dist
            };

            self.ready_samples.push_back(ReadySample {
                obs: sample.obs,
                token_mask: sample.token_mask,
                legal_mask: sample.legal_mask,
                policy: sample.policy,
                meta: SampleMeta {
                    player_count: st.player_count,
                    turn_seat: sample.turn_seat,
                    is_full_search: sample.is_full_search,
                    env_mod12: (env_idx % 12) as u8,
                    round: sample.round,
                    total_rounds,
                    winners_dist,
                    score_diff,
                    turns_left,
                    final_bought,
                    root_mcts_win_probs,
                },
            });
            self.stats.total_samples_emitted += 1;
        }
    }

    pub fn pending_samples(&self) -> usize {
        self.ready_samples.len()
    }

    pub fn pop_samples(
        &mut self,
        out_obs: &mut [f32],
        out_token_mask: &mut [f32],
        out_legal_mask: &mut [u8],
        out_policy: &mut [f32],
        out_meta: &mut [SampleMeta],
        max_samples: usize,
    ) -> usize {
        let n = max_samples.min(self.ready_samples.len());
        for i in 0..n {
            let s = self.ready_samples.pop_front().unwrap();
            let o_off = i * OBS_TOKENS * OBS_DIM;
            let m_off = i * OBS_TOKENS;
            let a_off = i * ACTION_SIZE;
            out_obs[o_off..o_off + OBS_TOKENS * OBS_DIM].copy_from_slice(&s.obs);
            out_token_mask[m_off..m_off + OBS_TOKENS].copy_from_slice(&s.token_mask);
            out_legal_mask[a_off..a_off + ACTION_SIZE].copy_from_slice(&s.legal_mask);
            out_policy[a_off..a_off + ACTION_SIZE].copy_from_slice(&s.policy);
            out_meta[i] = s.meta;
        }
        n
    }

    pub fn stats(&self) -> SelfPlayStats {
        self.stats
    }
}

fn sample_player_count(cfg: &SelfPlayConfig, rng: &mut Rng) -> u8 {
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

fn start_turn_search(cfg: &SelfPlayConfig, slot: &mut EnvSlot) {
    let is_full = slot.rng.gen_f32() < cfg.full_prob;
    slot.current_is_full = is_full;
    let sims = if is_full { cfg.full_sims } else { cfg.fast_sims };
    let temp = if (slot.real_state.ply as u32) < cfg.temp_threshold_ply {
        cfg.high_temp
    } else {
        cfg.low_temp
    };
    let det_state = slot.real_state.determinize(slot.real_state.turn as usize, &mut slot.rng);
    let sims_clamped = sims.max(1);
    let adaptive_considered = cfg
        .max_considered
        .min((sims_clamped / 4).max(4))
        .max(2);
    let params = MctsParams {
        num_sims: sims_clamped,
        max_considered: adaptive_considered,
        c_visit: cfg.c_visit,
        c_scale: cfg.c_scale,
        gumbel_scale: cfg.gumbel_scale * temp,
        encoder_version: cfg.encoder_version,
    };
    slot.mcts.reset(det_state, params);
}

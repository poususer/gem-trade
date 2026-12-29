//! Batched evaluation Arena: runs ExternalModel (via MCTS + GPU callbacks) against
//! examiner bots, tracking win rates, tier buy ratios, reserve rates, rounds, and calibration samples.

use std::collections::VecDeque;

use crate::bots::{choose_bot_action_with_target, BotKind};
use crate::encode::ENCODER_VERSION_V1;
use crate::mcts::{MctsParams, MctsSearch, SearchStep};
use crate::rng::Rng;
use crate::rules::{ActionOutcome, GameState};
use crate::symmetry::{ACTION_SIZE, OBS_DIM, OBS_TOKENS};

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct ArenaConfig {
    pub player_count: u8,
    pub seat_kinds: [u8; 4],
    pub rotate_seats: u8,
    pub record_calib: u8,
    pub num_games: u32,
    pub max_parallel: u32,
    pub model_sims: u32,
    pub max_considered: u32,
    pub c_visit: f32,
    pub c_scale: f32,
    pub gumbel_scale: f32,
    pub seed: u64,
    /// Encoder version: `1` (legacy v1) or `15` (v1.5).
    pub encoder_version: u8,
    pub _pad: [u8; 7],
}

impl Default for ArenaConfig {
    fn default() -> Self {
        Self {
            player_count: 4,
            seat_kinds: [0, 1, 1, 1],
            rotate_seats: 1,
            record_calib: 1,
            num_games: 200,
            max_parallel: 64,
            model_sims: 128,
            max_considered: 16,
            c_visit: 50.0,
            c_scale: 0.1,
            gumbel_scale: 0.0,
            seed: 12345,
            encoder_version: ENCODER_VERSION_V1,
            _pad: [0; 7],
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct SeatMetrics {
    pub wins: f64,
    pub games: u64,
    pub total_score: f64,
    pub tier1_buys: u64,
    pub tier2_buys: u64,
    pub tier3_buys: u64,
    pub reserves: u64,
    pub blind_reserves: u64,
    pub nobles: u64,
    pub total_actions: u64,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct ArenaSummary {
    pub player_count: u8,
    pub _pad: [u8; 7],
    pub games_completed: u64,
    pub total_rounds_sum: f64,
    pub seats: [SeatMetrics; 4],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct CalibSample {
    pub pred_win_prob: f32,
    pub actual_win: f32,
    pub round: u16,
    pub self_score: u16,
    pub opp_max_score: u16,
    pub player_count: u8,
    pub role_idx: u8,
}

struct PendingCalib {
    pred_win_prob: f32,
    round: u16,
    self_score: u16,
    opp_max_score: u16,
    abs_seat: u8,
    role_idx: u8,
}

struct GameSlot {
    game_idx: u32,
    seat_offset: usize,
    state: GameState,
    mcts: MctsSearch,
    rng: Rng,
    slot_metrics: [SeatMetrics; 4], // indexed by logical role `0..n`
    calib_buf: Vec<PendingCalib>,
    active: bool,
}

pub struct ArenaManager {
    cfg: ArenaConfig,
    slots: Vec<GameSlot>,
    next_game_idx: u32,
    pending_eval_slots: Vec<usize>,
    summary: ArenaSummary,
    calib_queue: VecDeque<CalibSample>,
    master_rng: Rng,
}

impl ArenaManager {
    pub fn new(cfg: ArenaConfig) -> Self {
        let n = cfg.player_count.clamp(2, 4);
        let parallel = (cfg.max_parallel.max(1)).min(cfg.num_games.max(1)) as usize;
        let mut master_rng = Rng::from_seed(cfg.seed);

        let mut summary = ArenaSummary::default();
        summary.player_count = n;

        let mut mgr = Self {
            cfg: ArenaConfig {
                player_count: n,
                ..cfg
            },
            slots: Vec::with_capacity(parallel),
            next_game_idx: 0,
            pending_eval_slots: Vec::with_capacity(parallel),
            summary,
            calib_queue: VecDeque::with_capacity(2048),
            master_rng: Rng::from_seed(master_rng.next_u64()),
        };

        for _ in 0..parallel {
            let mut slot = GameSlot {
                game_idx: 0,
                seat_offset: 0,
                state: GameState::new(n, &mut mgr.master_rng),
                mcts: MctsSearch::new(),
                rng: Rng::from_seed(mgr.master_rng.next_u64()),
                slot_metrics: [SeatMetrics::default(); 4],
                calib_buf: Vec::with_capacity(64),
                active: false,
            };
            mgr.init_slot(&mut slot);
            mgr.slots.push(slot);
        }

        mgr
    }

    fn init_slot(&mut self, slot: &mut GameSlot) {
        if self.next_game_idx >= self.cfg.num_games {
            slot.active = false;
            return;
        }
        let g_idx = self.next_game_idx;
        self.next_game_idx += 1;
        let n = self.cfg.player_count as usize;
        slot.game_idx = g_idx;
        slot.seat_offset = if self.cfg.rotate_seats != 0 {
            (g_idx as usize) % n
        } else {
            0
        };
        slot.rng = Rng::from_seed(self.cfg.seed ^ ((g_idx as u64 + 1).wrapping_mul(0x9e37_79b9_7f4a_7c15)));
        slot.state = GameState::new(self.cfg.player_count, &mut slot.rng);
        slot.slot_metrics = [SeatMetrics::default(); 4];
        slot.calib_buf.clear();
        slot.active = true;
        prepare_turn_for_cfg(&self.cfg, slot);
    }

    #[inline]
    fn role_for_abs_seat(&self, slot: &GameSlot, abs_seat: usize) -> usize {
        let n = self.cfg.player_count as usize;
        (abs_seat + n - slot.seat_offset) % n
    }

    pub fn is_done(&self) -> bool {
        self.slots.iter().all(|s| !s.active)
    }

    pub fn collect_leaves(
        &mut self,
        out_obs: &mut [f32],
        out_token_mask: &mut [f32],
        out_legal_mask: &mut [u8],
        max_batch: usize,
    ) -> usize {
        self.collect_leaves_internal(out_obs, out_token_mask, out_legal_mask, None, max_batch)
    }

    pub fn collect_leaves_ex(
        &mut self,
        out_obs: &mut [f32],
        out_token_mask: &mut [f32],
        out_legal_mask: &mut [u8],
        out_roles: &mut [u8],
        max_batch: usize,
    ) -> usize {
        self.collect_leaves_internal(
            out_obs,
            out_token_mask,
            out_legal_mask,
            Some(out_roles),
            max_batch,
        )
    }

    fn collect_leaves_internal(
        &mut self,
        out_obs: &mut [f32],
        out_token_mask: &mut [f32],
        out_legal_mask: &mut [u8],
        mut out_roles: Option<&mut [u8]>,
        max_batch: usize,
    ) -> usize {
        self.pending_eval_slots.clear();
        let cap = max_batch.min(self.slots.len());
        let mut count = 0usize;

        for slot_idx in 0..self.slots.len() {
            if count >= cap {
                break;
            }
            loop {
                if !self.slots[slot_idx].active {
                    break;
                }
                let abs_seat = self.slots[slot_idx].state.turn as usize;
                let role = self.role_for_abs_seat(&self.slots[slot_idx], abs_seat);
                let kind = BotKind::from_u8(self.cfg.seat_kinds[role]).unwrap_or(BotKind::StrongRule);

                if kind != BotKind::ExternalModel {
                    let act = {
                        let slot = &mut self.slots[slot_idx];
                        let target_abs = Some(slot.seat_offset);
                        choose_bot_action_with_target(kind, &slot.state, &mut slot.rng, target_abs)
                    };
                    self.apply_action_and_advance(slot_idx, role, act, false);
                    continue;
                }

                let step_res = self.slots[slot_idx].mcts.step_if_ready();
                match step_res {
                    SearchStep::NeedLeaf => {
                        let o_off = count * OBS_TOKENS * OBS_DIM;
                        let m_off = count * OBS_TOKENS;
                        let l_off = count * ACTION_SIZE;
                        self.slots[slot_idx].mcts.write_pending_leaf(
                            &mut out_obs[o_off..o_off + OBS_TOKENS * OBS_DIM],
                            &mut out_token_mask[m_off..m_off + OBS_TOKENS],
                            &mut out_legal_mask[l_off..l_off + ACTION_SIZE],
                        );
                        if let Some(ref mut roles) = out_roles {
                            roles[count] = role as u8;
                        }
                        self.pending_eval_slots.push(slot_idx);
                        count += 1;
                        break;
                    }
                    SearchStep::Done(act) => {
                        self.apply_action_and_advance(slot_idx, role, act, true);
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
        if n_leaves != self.pending_eval_slots.len() {
            return Err("n_leaves mismatch with pending arena batch");
        }
        if policy_logits.len() < n_leaves * ACTION_SIZE || values_rel.len() < n_leaves * 4 {
            return Err("input buffer too small");
        }

        for i in 0..n_leaves {
            let slot_idx = self.pending_eval_slots[i];
            let p_slice = &policy_logits[i * ACTION_SIZE..(i + 1) * ACTION_SIZE];
            let v_slice = &values_rel[i * 4..(i + 1) * 4];
            let step_res = {
                let slot = &mut self.slots[slot_idx];
                slot.mcts.apply_eval(p_slice, v_slice, &mut slot.rng)
            };
            if let SearchStep::Done(act) = step_res {
                let abs_seat = self.slots[slot_idx].state.turn as usize;
                let role = self.role_for_abs_seat(&self.slots[slot_idx], abs_seat);
                self.apply_action_and_advance(slot_idx, role, act, true);
            }
        }
        self.pending_eval_slots.clear();
        Ok(())
    }

    fn apply_action_and_advance(
        &mut self,
        slot_idx: usize,
        role: usize,
        action: usize,
        is_model: bool,
    ) {
        let record_calib = self.cfg.record_calib != 0 && is_model;
        let slot = &mut self.slots[slot_idx];
        let abs_seat = slot.state.turn as usize;

        if record_calib && slot.mcts.was_root_evaluated() {
            let n = slot.state.player_count as usize;
            let self_score = slot.state.players[abs_seat].score;
            let opp_max_score = (0..n)
                .filter(|&i| i != abs_seat)
                .map(|i| slot.state.players[i].score)
                .max()
                .unwrap_or(0);
            let pred_win_prob = slot.mcts.root_value_rel()[0];
            slot.calib_buf.push(PendingCalib {
                pred_win_prob,
                round: slot.state.round,
                self_score,
                opp_max_score,
                abs_seat: abs_seat as u8,
                role_idx: role as u8,
            });
        }

        let outcome: ActionOutcome = slot.state.step(action);
        let rm = &mut slot.slot_metrics[role];
        rm.total_actions += 1;
        match outcome.bought_tier {
            0 => rm.tier1_buys += 1,
            1 => rm.tier2_buys += 1,
            2 => rm.tier3_buys += 1,
            _ => {}
        }
        if outcome.reserved {
            rm.reserves += 1;
        }
        if outcome.blind_reserved {
            rm.blind_reserves += 1;
        }
        if outcome.claimed_noble {
            rm.nobles += 1;
        }

        if slot.state.done {
            self.finalize_slot_game(slot_idx);
        } else {
            let slot = &mut self.slots[slot_idx];
            prepare_turn_for_cfg(&self.cfg, slot);
        }
    }

    fn finalize_slot_game(&mut self, slot_idx: usize) {
        let n = self.cfg.player_count as usize;
        let (winners_dist_abs, scores, rounds, seat_offset) = {
            let slot = &self.slots[slot_idx];
            let w_dist = slot.state.winners_dist_rel(0);
            let mut sc = [0u16; 4];
            for i in 0..n {
                sc[i] = slot.state.players[i].score;
            }
            (w_dist, sc, slot.state.round, slot.seat_offset)
        };

        self.summary.games_completed += 1;
        self.summary.total_rounds_sum += rounds as f64;

        {
            let slot = &mut self.slots[slot_idx];
            for role in 0..n {
                let abs_seat = (seat_offset + role) % n;
                let dst = &mut self.summary.seats[role];
                let src = &slot.slot_metrics[role];
                dst.games += 1;
                dst.wins += winners_dist_abs[abs_seat] as f64;
                dst.total_score += scores[abs_seat] as f64;
                dst.tier1_buys += src.tier1_buys;
                dst.tier2_buys += src.tier2_buys;
                dst.tier3_buys += src.tier3_buys;
                dst.reserves += src.reserves;
                dst.blind_reserves += src.blind_reserves;
                dst.nobles += src.nobles;
                dst.total_actions += src.total_actions;
            }

            for c in slot.calib_buf.drain(..) {
                self.calib_queue.push_back(CalibSample {
                    pred_win_prob: c.pred_win_prob,
                    actual_win: winners_dist_abs[c.abs_seat as usize],
                    round: c.round,
                    self_score: c.self_score,
                    opp_max_score: c.opp_max_score,
                    player_count: self.cfg.player_count,
                    role_idx: c.role_idx,
                });
            }
        }

        if self.next_game_idx >= self.cfg.num_games {
            self.slots[slot_idx].active = false;
        } else {
            let g_idx = self.next_game_idx;
            self.next_game_idx += 1;
            let slot = &mut self.slots[slot_idx];
            slot.game_idx = g_idx;
            slot.seat_offset = if self.cfg.rotate_seats != 0 {
                (g_idx as usize) % n
            } else {
                0
            };
            slot.rng = Rng::from_seed(
                self.cfg.seed ^ ((g_idx as u64 + 1).wrapping_mul(0x9e37_79b9_7f4a_7c15)),
            );
            slot.state = GameState::new(self.cfg.player_count, &mut slot.rng);
            slot.slot_metrics = [SeatMetrics::default(); 4];
            slot.calib_buf.clear();
            slot.active = true;
            prepare_turn_for_cfg(&self.cfg, slot);
        }
    }

    pub fn summary(&self) -> ArenaSummary {
        self.summary
    }

    pub fn pop_calib(&mut self, out: &mut [CalibSample], max_samples: usize) -> usize {
        let n = max_samples.min(self.calib_queue.len()).min(out.len());
        for i in 0..n {
            out[i] = self.calib_queue.pop_front().unwrap();
        }
        n
    }
}

fn prepare_turn_for_cfg(cfg: &ArenaConfig, slot: &mut GameSlot) {
    if !slot.active || slot.state.done {
        return;
    }
    let abs_seat = slot.state.turn as usize;
    let n = cfg.player_count as usize;
    let role = (abs_seat + n - slot.seat_offset) % n;
    let kind = BotKind::from_u8(cfg.seat_kinds[role]).unwrap_or(BotKind::StrongRule);
    if kind == BotKind::ExternalModel {
        let det = slot.state.determinize(abs_seat, &mut slot.rng);
        let params = MctsParams {
            num_sims: cfg.model_sims.max(1),
            max_considered: cfg.max_considered.max(2),
            c_visit: cfg.c_visit,
            c_scale: cfg.c_scale,
            gumbel_scale: cfg.gumbel_scale,
            encoder_version: cfg.encoder_version,
        };
        slot.mcts.reset(det, params);
    }
}

/// Synchronous pure-bot benchmark (no external model seats).
pub fn run_pure_bot_arena(
    player_count: u8,
    seat_kinds: [BotKind; 4],
    num_games: u32,
    seed: u64,
    rotate_seats: bool,
) -> ArenaSummary {
    let cfg = ArenaConfig {
        player_count,
        seat_kinds: [
            seat_kinds[0] as u8,
            seat_kinds[1] as u8,
            seat_kinds[2] as u8,
            seat_kinds[3] as u8,
        ],
        rotate_seats: u8::from(rotate_seats),
        record_calib: 0,
        num_games,
        max_parallel: 1,
        model_sims: 1,
        max_considered: 2,
        c_visit: 50.0,
        c_scale: 0.1,
        gumbel_scale: 0.0,
        seed,
        encoder_version: ENCODER_VERSION_V1,
        _pad: [0; 7],
    };
    let mut arena = ArenaManager::new(cfg);
    let mut dummy_obs = vec![0.0f32; OBS_TOKENS * OBS_DIM];
    let mut dummy_tm = vec![0.0f32; OBS_TOKENS];
    let mut dummy_lm = vec![0u8; ACTION_SIZE];
    while !arena.is_done() {
        let n = arena.collect_leaves(&mut dummy_obs, &mut dummy_tm, &mut dummy_lm, 1);
        assert_eq!(n, 0, "pure bot arena must not emit NN leaves");
    }
    arena.summary()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rules::Phase;

    #[test]
    fn single_legal_action_does_not_record_zero_calib() {
        let cfg = ArenaConfig {
            player_count: 2,
            seat_kinds: [0, 0, 0, 0],
            rotate_seats: 0,
            record_calib: 1,
            num_games: 1,
            max_parallel: 1,
            model_sims: 2,
            max_considered: 2,
            c_visit: 50.0,
            c_scale: 0.1,
            gumbel_scale: 0.0,
            seed: 123,
            encoder_version: ENCODER_VERSION_V1,
            _pad: [0; 7],
        };
        let mut arena = ArenaManager::new(cfg);

        // Force slot 0 into a single-legal-action Phase::Return state (only red chips > 10)
        {
            let slot = &mut arena.slots[0];
            slot.state.phase = Phase::Return;
            slot.state.turn = 0;
            slot.state.players[0].chips = [11, 0, 0, 0, 0, 0];
            prepare_turn_for_cfg(&arena.cfg, slot);
            assert!(!slot.mcts.was_root_evaluated());
        }

        let mut obs = vec![0.0f32; OBS_TOKENS * OBS_DIM];
        let mut tm = vec![0.0f32; OBS_TOKENS];
        let mut lm = vec![0u8; ACTION_SIZE];

        // collect_leaves executes the forced Return(0) without NN eval, then pauses on Seat 1's multi-action turn.
        let n = arena.collect_leaves(&mut obs, &mut tm, &mut lm, 1);
        assert_eq!(n, 1);
        // Crucial: the forced single-action turn must NOT have pushed a fake 0.0 PendingCalib!
        assert_eq!(arena.slots[0].calib_buf.len(), 0);

        // Now evaluate Seat 1's multi-action root with [0.6, 0.4, 0, 0] and verify it DOES record 0.6.
        let mut logits = vec![-1e9f32; ACTION_SIZE];
        for a in 0..ACTION_SIZE {
            if lm[a] == 1 {
                logits[a] = 0.0;
            }
        }
        let vals = [0.6f32, 0.4, 0.0, 0.0];
        arena.apply_evals(&logits, &vals, 1).unwrap();
        // Run remaining sim (model_sims = 2) until Seat 1 finishes its turn
        let n2 = arena.collect_leaves(&mut obs, &mut tm, &mut lm, 1);
        if n2 == 1 {
            for a in 0..ACTION_SIZE {
                logits[a] = if lm[a] == 1 { 0.0 } else { -1e9 };
            }
            arena.apply_evals(&logits, &vals, 1).unwrap();
        }
        assert_eq!(arena.slots[0].calib_buf.len(), 1);
        assert!((arena.slots[0].calib_buf[0].pred_win_prob - 0.6).abs() < 1e-6);
    }
}

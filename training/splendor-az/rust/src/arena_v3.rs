//! Batched evaluation Arena for UniGER-Net v3-Extreme with `starting_seat` rotation,
//! `K=1/K=2` multi-particle MCTS, and calibration output.

use std::collections::VecDeque;

use crate::arena::{ArenaSummary, CalibSample, SeatMetrics};
use crate::bots::{choose_bot_action_with_target, BotKind};
use crate::encode_v3::{V3_ACTIONS, V3_D_LEN, V3_ENTITIES, V3_R_LEN, V3_X_LEN};
use crate::mcts::SearchStep;
use crate::mcts_v3::{MctsV3Params, MctsV3Search};
use crate::rng::Rng;
use crate::rules::{ActionOutcome, GameState};

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct ArenaV3Config {
    pub player_count: u8,
    pub seat_kinds: [u8; 4],
    pub rotate_seats: u8,
    pub record_calib: u8,
    pub num_particles: u8, // 1 or 2
    pub num_games: u32,
    pub max_parallel: u32,
    pub model_sims: u32,
    pub max_considered: u32,
    pub c_visit: f32,
    pub c_scale: f32,
    pub gumbel_scale: f32,
    pub forced_explore_frac: f32,
    pub seed: u64,
}

impl Default for ArenaV3Config {
    fn default() -> Self {
        Self {
            player_count: 4,
            seat_kinds: [0, 1, 1, 1],
            rotate_seats: 1,
            record_calib: 1,
            num_particles: 1,
            num_games: 80,
            max_parallel: 32,
            model_sims: 64,
            max_considered: 8,
            c_visit: 50.0,
            c_scale: 0.5,
            gumbel_scale: 0.0,
            forced_explore_frac: 0.15,
            seed: 12345,
        }
    }
}

struct PendingCalib {
    pred_win_prob: f32,
    round: u16,
    self_score: u16,
    opp_max_score: u16,
    abs_seat: u8,
    role_idx: u8,
}

struct GameSlotV3 {
    seat_offset: usize,
    state: GameState,
    mcts: MctsV3Search,
    rng: Rng,
    slot_metrics: [SeatMetrics; 4],
    calib_buf: Vec<PendingCalib>,
    active: bool,
}

pub struct ArenaV3Manager {
    cfg: ArenaV3Config,
    slots: Vec<GameSlotV3>,
    next_game_idx: u32,
    pending_eval_slots: Vec<usize>,
    summary: ArenaSummary,
    calib_queue: VecDeque<CalibSample>,
    master_rng: Rng,
}

impl ArenaV3Manager {
    pub fn new(cfg: ArenaV3Config) -> Self {
        let n = cfg.player_count.clamp(2, 4);
        let parallel = (cfg.max_parallel.max(1)).min(cfg.num_games.max(1)) as usize;
        let mut master_rng = Rng::from_seed(cfg.seed);

        let mut summary = ArenaSummary::default();
        summary.player_count = n;

        let mut mgr = Self {
            cfg: ArenaV3Config {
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
            let mut slot = GameSlotV3 {
                seat_offset: 0,
                state: GameState::new(n, &mut mgr.master_rng),
                mcts: MctsV3Search::new(),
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

    fn init_slot(&mut self, slot: &mut GameSlotV3) {
        if self.next_game_idx >= self.cfg.num_games {
            slot.active = false;
            return;
        }
        let g_idx = self.next_game_idx;
        self.next_game_idx += 1;
        let n = self.cfg.player_count as usize;
        slot.seat_offset = if self.cfg.rotate_seats != 0 {
            (g_idx as usize) % n
        } else {
            0
        };
        let ss = (g_idx as usize) % n;
        slot.rng = Rng::from_seed(
            self.cfg.seed ^ ((g_idx as u64 + 1).wrapping_mul(0x9e37_79b9_7f4a_7c15)),
        );
        slot.state = GameState::new_with_starting_seat(self.cfg.player_count, ss as u8, &mut slot.rng);
        slot.slot_metrics = [SeatMetrics::default(); 4];
        slot.calib_buf.clear();
        slot.active = true;
        prepare_turn_v3(&self.cfg, slot);
    }

    #[inline]
    fn role_for_abs_seat(&self, slot: &GameSlotV3, abs_seat: usize) -> usize {
        let n = self.cfg.player_count as usize;
        (abs_seat + n - slot.seat_offset) % n
    }

    pub fn is_done(&self) -> bool {
        self.slots.iter().all(|s| !s.active)
    }

    pub fn collect_leaves(
        &mut self,
        out_x: &mut [f32],
        out_r: &mut [f32],
        out_d: &mut [f32],
        out_mask: &mut [f32],
        out_legal: &mut [u8],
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
                        choose_bot_action_with_target(kind, &slot.state, &mut slot.rng, Some(slot.seat_offset))
                    };
                    self.apply_action_and_advance(slot_idx, role, act, false);
                    continue;
                }

                match self.slots[slot_idx].mcts.step_if_ready() {
                    SearchStep::NeedLeaf => {
                        self.slots[slot_idx].mcts.write_pending_leaf_v3(
                            &mut out_x[count * V3_X_LEN..(count + 1) * V3_X_LEN],
                            &mut out_r[count * V3_R_LEN..(count + 1) * V3_R_LEN],
                            &mut out_d[count * V3_D_LEN..(count + 1) * V3_D_LEN],
                            &mut out_mask[count * V3_ENTITIES..(count + 1) * V3_ENTITIES],
                            &mut out_legal[count * V3_ACTIONS..(count + 1) * V3_ACTIONS],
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
            return Err("n_leaves mismatch with pending arena_v3 batch");
        }
        for i in 0..n_leaves {
            let slot_idx = self.pending_eval_slots[i];
            let p_slice = &policy_logits[i * V3_ACTIONS..(i + 1) * V3_ACTIONS];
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
            slot.calib_buf.push(PendingCalib {
                pred_win_prob: slot.mcts.root_value_rel()[0],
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
            prepare_turn_v3(&self.cfg, slot);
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
            slot.seat_offset = if self.cfg.rotate_seats != 0 {
                (g_idx as usize) % n
            } else {
                0
            };
            let ss = (g_idx as usize) % n;
            slot.rng = Rng::from_seed(
                self.cfg.seed ^ ((g_idx as u64 + 1).wrapping_mul(0x9e37_79b9_7f4a_7c15)),
            );
            slot.state = GameState::new_with_starting_seat(self.cfg.player_count, ss as u8, &mut slot.rng);
            slot.slot_metrics = [SeatMetrics::default(); 4];
            slot.calib_buf.clear();
            slot.active = true;
            prepare_turn_v3(&self.cfg, slot);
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

fn prepare_turn_v3(cfg: &ArenaV3Config, slot: &mut GameSlotV3) {
    if !slot.active || slot.state.done {
        return;
    }
    let abs_seat = slot.state.turn as usize;
    let n = cfg.player_count as usize;
    let role = (abs_seat + n - slot.seat_offset) % n;
    let kind = BotKind::from_u8(cfg.seat_kinds[role]).unwrap_or(BotKind::StrongRule);
    if kind == BotKind::ExternalModel {
        let params = MctsV3Params {
            num_sims: cfg.model_sims.max(1),
            max_considered: cfg.max_considered.max(2),
            num_particles: cfg.num_particles.clamp(1, 2),
            c_visit: cfg.c_visit,
            c_scale: cfg.c_scale,
            gumbel_scale: cfg.gumbel_scale,
            forced_explore_frac: cfg.forced_explore_frac,
        };
        slot.mcts.reset_from_real(&slot.state, params, &mut slot.rng);
    }
}

//! Multi-particle (`K=1` fast / `K=2` deep) shared-root Gumbel MCTS for UniGER-Net v3-Extreme.
//!
//! Key guarantees matching `neon-extreme-opt.md` and M0 gate I5:
//! - Shared root prior across all `K` determinized particles (same root `SeatView`).
//! - Balanced Sequential Halving visit allocation: `|N_{a,0} - N_{a,1}| <= 1` per particle.
//! - Equal-weight aggregation of `Q_a` across particles at the root.
//! - Forced exploration 15%: deep search protects candidates with consistent cross-world
//!   improvement from premature pruning and keeps `sigma=0` exploration during the opening 15% budget.
//! - Interior opponent nodes search strictly inside their own particle world (zero root private-card leak).
//! - Non-alternating turns (`Phase::Return`, `Phase::Goal`) backprop absolute seat values with zero sign flip.

use crate::encode_v3::{
    encode_uniger_v3, V3_ACTIONS, V3_D_LEN, V3_ENTITIES, V3_R_LEN, V3_X_LEN,
};
use crate::mcts::SearchStep;
use crate::rng::Rng;
use crate::rules::GameState;

#[derive(Clone, Copy, Debug)]
pub struct MctsV3Params {
    pub num_sims: u32,
    pub max_considered: u32,
    pub num_particles: u8, // 1 for fast search, 2 for deep search
    pub c_visit: f32,
    pub c_scale: f32,
    pub gumbel_scale: f32,
    pub forced_explore_frac: f32, // default 0.15
}

impl Default for MctsV3Params {
    fn default() -> Self {
        Self {
            num_sims: 64,
            max_considered: 8,
            num_particles: 2,
            c_visit: 50.0,
            c_scale: 0.5,
            gumbel_scale: 1.0,
            forced_explore_frac: 0.15,
        }
    }
}

#[derive(Clone, Debug)]
struct Edge {
    action: u8,
    prior_logit: f32,
    prior_prob: f32,
    visits: u32,
    /// Sum of backed-up win distributions in ABSOLUTE seat order `[0..4]`.
    value_sum: [f32; 4],
    child_node: u32,
}

#[derive(Clone, Debug)]
struct Node {
    state: GameState,
    value_est: [f32; 4],
    edge_start: u32,
    edge_len: u16,
    expanded: bool,
}

struct ParticleTree {
    nodes: Vec<Node>,
    edges: Vec<Edge>,
    pending_path: Vec<(u32, u32)>,
    pending_leaf_node: Option<u32>,
}

impl ParticleTree {
    fn new() -> Self {
        Self {
            nodes: Vec::with_capacity(128),
            edges: Vec::with_capacity(1024),
            pending_path: Vec::with_capacity(32),
            pending_leaf_node: None,
        }
    }

    fn reset(&mut self, root_state: GameState) {
        self.nodes.clear();
        self.edges.clear();
        self.pending_path.clear();
        self.pending_leaf_node = None;
        self.nodes.push(Node {
            state: root_state,
            value_est: [0.0; 4],
            edge_start: 0,
            edge_len: 0,
            expanded: false,
        });
    }

    fn expand_node(
        &mut self,
        node_idx: usize,
        policy_logits: &[f32],
        values_rel: &[f32],
    ) -> [f32; 4] {
        let state = self.nodes[node_idx].state;
        let turn = state.turn as usize;
        let n = state.player_count as usize;

        let mut values_abs = [0.0f32; 4];
        let mut sum_v = 0.0f32;
        for off in 0..n {
            let v = if values_rel[off].is_finite() {
                values_rel[off].max(0.0)
            } else {
                0.0
            };
            values_abs[(turn + off) % n] = v;
            sum_v += v;
        }
        if sum_v > 1e-6 {
            let inv = 1.0 / sum_v;
            for v in values_abs.iter_mut().take(n) {
                *v *= inv;
            }
        } else {
            let u = 1.0 / (n as f32);
            for v in values_abs.iter_mut().take(n) {
                *v = u;
            }
        }

        let mut mask = [0u8; V3_ACTIONS];
        let legal_cnt = state.legal_mask(&mut mask);
        let edge_start = self.edges.len() as u32;

        let mut max_logit = f32::NEG_INFINITY;
        for a in 0..V3_ACTIONS {
            if mask[a] == 1 {
                let l = if policy_logits[a].is_finite() {
                    policy_logits[a]
                } else {
                    0.0
                };
                if l > max_logit {
                    max_logit = l;
                }
            }
        }
        let mut exp_sum = 0.0f32;
        let mut probs = [0.0f32; V3_ACTIONS];
        for a in 0..V3_ACTIONS {
            if mask[a] == 1 {
                let l = if policy_logits[a].is_finite() {
                    policy_logits[a]
                } else {
                    0.0
                };
                let e = (l - max_logit).exp();
                probs[a] = e;
                exp_sum += e;
            }
        }
        let inv_exp = if exp_sum > 0.0 { 1.0 / exp_sum } else { 1.0 };

        for a in 0..V3_ACTIONS {
            if mask[a] == 1 {
                let l = if policy_logits[a].is_finite() {
                    policy_logits[a]
                } else {
                    0.0
                };
                self.edges.push(Edge {
                    action: a as u8,
                    prior_logit: l,
                    prior_prob: probs[a] * inv_exp,
                    visits: 0,
                    value_sum: [0.0; 4],
                    child_node: u32::MAX,
                });
            }
        }

        let node = &mut self.nodes[node_idx];
        node.value_est = values_abs;
        node.edge_start = edge_start;
        node.edge_len = legal_cnt as u16;
        node.expanded = true;
        values_abs
    }

    fn compute_v_mix_and_max_n(&self, node_idx: usize) -> (f32, u32) {
        let node = &self.nodes[node_idx];
        let seat = node.state.turn as usize;
        let start = node.edge_start as usize;
        let len = node.edge_len as usize;

        let mut total_n = 0u32;
        let mut max_n = 0u32;
        let mut sum_pi = 0.0f32;
        let mut sum_pi_q = 0.0f32;

        for e in &self.edges[start..start + len] {
            if e.visits > 0 {
                total_n += e.visits;
                if e.visits > max_n {
                    max_n = e.visits;
                }
                let q = e.value_sum[seat] / (e.visits as f32);
                sum_pi += e.prior_prob;
                sum_pi_q += e.prior_prob * q;
            }
        }

        let v_node = node.value_est[seat];
        let v_mix = if total_n == 0 || sum_pi <= 1e-8 {
            v_node
        } else {
            let weighted_q = sum_pi_q / sum_pi;
            (v_node + (total_n as f32) * weighted_q) / (1.0 + total_n as f32)
        };
        (v_mix, max_n)
    }

    fn select_interior_edge(&self, node_idx: usize, params: &MctsV3Params, use_sigma: bool) -> usize {
        let node = &self.nodes[node_idx];
        let seat = node.state.turn as usize;
        let start = node.edge_start as usize;
        let len = node.edge_len as usize;
        debug_assert!(len > 0);
        if len == 1 {
            return start;
        }

        let (v_mix, max_n) = self.compute_v_mix_and_max_n(node_idx);
        let sigma_scale = if use_sigma {
            let pc_scale = (node.state.player_count as f32) * 0.5;
            (params.c_visit + max_n as f32) * params.c_scale * pc_scale
        } else {
            0.0
        };

        let mut total_n = 0u32;
        let mut max_score = f32::NEG_INFINITY;
        for e in &self.edges[start..start + len] {
            total_n += e.visits;
            let q = if e.visits > 0 {
                e.value_sum[seat] / (e.visits as f32)
            } else {
                v_mix
            };
            let s = e.prior_logit + sigma_scale * q;
            if s > max_score {
                max_score = s;
            }
        }

        let mut exp_sum = 0.0f32;
        for e in &self.edges[start..start + len] {
            let q = if e.visits > 0 {
                e.value_sum[seat] / (e.visits as f32)
            } else {
                v_mix
            };
            exp_sum += ((e.prior_logit + sigma_scale * q) - max_score).exp();
        }
        let inv_exp = if exp_sum > 0.0 { 1.0 / exp_sum } else { 1.0 };
        let denom = 1.0 + total_n as f32;

        let mut best_idx = start;
        let mut best_val = f32::NEG_INFINITY;
        for i in 0..len {
            let e = &self.edges[start + i];
            let q = if e.visits > 0 {
                e.value_sum[seat] / (e.visits as f32)
            } else {
                v_mix
            };
            let pi_prime = ((e.prior_logit + sigma_scale * q) - max_score).exp() * inv_exp;
            let score = pi_prime - (e.visits as f32) / denom;
            if score > best_val {
                best_val = score;
                best_idx = start + i;
            }
        }
        best_idx
    }

    fn backprop(&mut self, values_abs: [f32; 4]) {
        for &(_node_idx, edge_idx) in &self.pending_path {
            let e = &mut self.edges[edge_idx as usize];
            e.visits += 1;
            for s in 0..4 {
                e.value_sum[s] += values_abs[s];
            }
        }
    }
}

#[derive(Clone, Debug)]
struct ActiveCand {
    /// Root edge offset relative to `root.edge_start` (identical across all particles).
    rel_edge_idx: usize,
    gumbel: f32,
}

pub struct MctsV3Search {
    trees: Vec<ParticleTree>,
    active_particles: usize,
    params: MctsV3Params,
    awaiting_root_eval: bool,
    pending_particle: Option<usize>,
    active: Vec<ActiveCand>,
    sims_done: u32,
    forced_explore_budget: u32,
    remaining_budget: u32,
    phase_target_visits: u32,
    phase_cursor: usize,
    phase_particle_cursor: usize,
    phase_round_visits: u32,
    num_phases: u32,
    current_phase: u32,
    root_legal_mask: [u8; V3_ACTIONS],
    root_legal_count: usize,
    root_turn: u8,
    root_player_count: u8,
    finished_action: Option<usize>,
    improved_policy: [f32; V3_ACTIONS],
}

impl MctsV3Search {
    pub fn new() -> Self {
        Self {
            trees: vec![ParticleTree::new(), ParticleTree::new()],
            active_particles: 1,
            params: MctsV3Params::default(),
            awaiting_root_eval: false,
            pending_particle: None,
            active: Vec::with_capacity(32),
            sims_done: 0,
            forced_explore_budget: 0,
            remaining_budget: 0,
            phase_target_visits: 0,
            phase_cursor: 0,
            phase_particle_cursor: 0,
            phase_round_visits: 0,
            num_phases: 0,
            current_phase: 0,
            root_legal_mask: [0; V3_ACTIONS],
            root_legal_count: 0,
            root_turn: 0,
            root_player_count: 4,
            finished_action: None,
            improved_policy: [0.0; V3_ACTIONS],
        }
    }

    /// Reset search from the real state by determinizing `params.num_particles` independent worlds
    /// strictly from `real_state.turn`'s `SeatView`.
    pub fn reset_from_real(
        &mut self,
        real_state: &GameState,
        params: MctsV3Params,
        rng: &mut Rng,
    ) {
        let k = (params.num_particles as usize).clamp(1, 2);
        while self.trees.len() < k {
            self.trees.push(ParticleTree::new());
        }
        self.active_particles = k;
        self.params = params;
        self.active.clear();
        self.sims_done = 0;
        self.forced_explore_budget = ((params.num_sims as f32) * params.forced_explore_frac).ceil() as u32;
        self.pending_particle = None;
        self.finished_action = None;
        self.improved_policy.fill(0.0);
        self.root_turn = real_state.turn;
        self.root_player_count = real_state.player_count;
        self.root_legal_count = real_state.legal_mask(&mut self.root_legal_mask);
        debug_assert!(self.root_legal_count > 0);

        let viewer = real_state.turn as usize;
        for p in 0..k {
            let det = real_state.determinize(viewer, rng);
            self.trees[p].reset(det);
        }

        if self.root_legal_count == 1 {
            let only_act = self.root_legal_mask.iter().position(|&x| x == 1).unwrap();
            self.improved_policy[only_act] = 1.0;
            self.finished_action = Some(only_act);
            self.awaiting_root_eval = false;
            return;
        }

        self.awaiting_root_eval = true;
        self.pending_particle = Some(0);
        self.trees[0].pending_leaf_node = Some(0);
    }

    /// Reset directly from pre-determinized states (used by deterministic unit tests).
    pub fn reset_from_determinized(&mut self, states: &[GameState], params: MctsV3Params) {
        assert!(!states.is_empty() && states.len() <= 2);
        let k = states.len();
        while self.trees.len() < k {
            self.trees.push(ParticleTree::new());
        }
        self.active_particles = k;
        self.params = MctsV3Params {
            num_particles: k as u8,
            ..params
        };
        self.active.clear();
        self.sims_done = 0;
        self.forced_explore_budget = ((params.num_sims as f32) * params.forced_explore_frac).ceil() as u32;
        self.pending_particle = None;
        self.finished_action = None;
        self.improved_policy.fill(0.0);
        self.root_turn = states[0].turn;
        self.root_player_count = states[0].player_count;
        self.root_legal_count = states[0].legal_mask(&mut self.root_legal_mask);
        for p in 0..k {
            self.trees[p].reset(states[p]);
        }
        if self.root_legal_count == 1 {
            let only_act = self.root_legal_mask.iter().position(|&x| x == 1).unwrap();
            self.improved_policy[only_act] = 1.0;
            self.finished_action = Some(only_act);
            self.awaiting_root_eval = false;
            return;
        }
        self.awaiting_root_eval = true;
        self.pending_particle = Some(0);
        self.trees[0].pending_leaf_node = Some(0);
    }

    #[inline]
    pub fn improved_policy(&self) -> &[f32; V3_ACTIONS] {
        &self.improved_policy
    }

    #[inline]
    pub fn root_legal_mask(&self) -> &[u8; V3_ACTIONS] {
        &self.root_legal_mask
    }

    #[inline]
    pub fn was_root_evaluated(&self) -> bool {
        self.trees[0].nodes.first().map_or(false, |n| n.expanded)
    }

    #[inline]
    pub fn root_value_rel(&self) -> [f32; 4] {
        let root = &self.trees[0].nodes[0];
        let turn = self.root_turn as usize;
        let n = self.root_player_count as usize;
        let mut rel = [0.0f32; 4];
        for off in 0..n {
            rel[off] = root.value_est[(turn + off) % n];
        }
        rel
    }

    /// Equal-weight aggregated MCTS win probabilities across all active particles `[self, +1, +2, +3]`.
    pub fn root_mcts_win_probs_rel(&self) -> [f32; 4] {
        if !self.was_root_evaluated() {
            return [0.0; 4];
        }
        let turn = self.root_turn as usize;
        let n = self.root_player_count as usize;
        let mut sum = [0.0f32; 4];
        let mut denom_total = 0.0f32;
        for p in 0..self.active_particles {
            let t = &self.trees[p];
            let root = &t.nodes[0];
            let mut p_sum = root.value_est;
            let mut visits = 0u32;
            let start = root.edge_start as usize;
            let len = root.edge_len as usize;
            for e in &t.edges[start..start + len] {
                visits += e.visits;
                for s in 0..n {
                    p_sum[s] += e.value_sum[s];
                }
            }
            let d = (1.0 + visits as f32).max(1.0);
            for s in 0..n {
                sum[s] += p_sum[s] / d;
            }
            denom_total += 1.0;
        }
        let mut rel = [0.0f32; 4];
        let mut norm = 0.0f32;
        for off in 0..n {
            let v = (sum[(turn + off) % n] / denom_total.max(1.0)).max(0.0);
            rel[off] = v;
            norm += v;
        }
        if norm > 1e-6 {
            let inv = 1.0 / norm;
            for v in rel.iter_mut().take(n) {
                *v *= inv;
            }
        } else {
            let u = 1.0 / (n as f32);
            for v in rel.iter_mut().take(n) {
                *v = u;
            }
        }
        rel
    }

    /// Maximum visit count difference between particles for any root candidate (M0 gate I5 check).
    pub fn max_particle_visit_diff(&self) -> u32 {
        if self.active_particles < 2 || !self.was_root_evaluated() {
            return 0;
        }
        let len = self.trees[0].nodes[0].edge_len as usize;
        let mut max_diff = 0u32;
        for i in 0..len {
            let v0 = self.trees[0].edges[self.trees[0].nodes[0].edge_start as usize + i].visits;
            let v1 = self.trees[1].edges[self.trees[1].nodes[0].edge_start as usize + i].visits;
            let diff = v0.abs_diff(v1);
            if diff > max_diff {
                max_diff = diff;
            }
        }
        max_diff
    }

    /// Aggregated root visit counts per action `0..72` summed across all active particles.
    pub fn root_action_visits(&self) -> [u32; V3_ACTIONS] {
        let mut out = [0u32; V3_ACTIONS];
        if !self.was_root_evaluated() {
            return out;
        }
        for p in 0..self.active_particles {
            let t = &self.trees[p];
            let root = &t.nodes[0];
            let start = root.edge_start as usize;
            let len = root.edge_len as usize;
            for e in &t.edges[start..start + len] {
                out[e.action as usize] += e.visits;
            }
        }
        out
    }

    /// Total root edge visits summed across all active particles.
    pub fn root_total_visits(&self) -> u32 {
        self.root_action_visits().iter().sum()
    }

    #[inline]
    pub fn finished_action(&self) -> Option<usize> {
        self.finished_action
    }

    /// Root value conservation check across particles (for unit testing non-alternating backups).
    pub fn max_abs_value_sum_err(&self) -> f32 {
        let n = self.root_player_count as usize;
        let mut max_err = 0.0f32;
        for p in 0..self.active_particles {
            let t = &self.trees[p];
            if !t.nodes[0].expanded {
                continue;
            }
            let root = &t.nodes[0];
            let s_root: f32 = root.value_est[..n].iter().sum();
            max_err = max_err.max((s_root - 1.0).abs());
            let start = root.edge_start as usize;
            let len = root.edge_len as usize;
            for e in &t.edges[start..start + len] {
                if e.visits > 0 {
                    let sv: f32 = e.value_sum[..n].iter().sum::<f32>() / (e.visits as f32);
                    max_err = max_err.max((sv - 1.0).abs());
                }
            }
        }
        max_err
    }

    pub fn write_pending_leaf_v3(
        &self,
        out_x: &mut [f32],
        out_r: &mut [f32],
        out_d: &mut [f32],
        out_mask: &mut [f32],
        out_legal: &mut [u8],
    ) {
        debug_assert_eq!(out_x.len(), V3_X_LEN);
        debug_assert_eq!(out_r.len(), V3_R_LEN);
        debug_assert_eq!(out_d.len(), V3_D_LEN);
        debug_assert_eq!(out_mask.len(), V3_ENTITIES);
        debug_assert_eq!(out_legal.len(), V3_ACTIONS);

        let p = self.pending_particle.expect("no pending particle");
        let leaf_idx = self.trees[p].pending_leaf_node.expect("no pending leaf") as usize;
        let state = &self.trees[p].nodes[leaf_idx].state;
        encode_uniger_v3(state, out_x, out_r, out_d, out_mask, out_legal);
    }

    pub fn pending_leaf_turn_seat(&self) -> u8 {
        let p = self.pending_particle.expect("no pending particle");
        let leaf_idx = self.trees[p].pending_leaf_node.expect("no pending leaf") as usize;
        self.trees[p].nodes[leaf_idx].state.turn
    }

    pub fn step_if_ready(&mut self) -> SearchStep {
        if let Some(act) = self.finished_action {
            return SearchStep::Done(act);
        }
        if self.pending_particle.is_some() {
            return SearchStep::NeedLeaf;
        }
        self.advance_until_leaf_or_done()
    }

    pub fn apply_eval(
        &mut self,
        policy_logits: &[f32],
        values_rel: &[f32],
        rng: &mut Rng,
    ) -> SearchStep {
        let p = self.pending_particle.take().expect("apply_eval with no pending particle");
        let leaf_idx = self.trees[p]
            .pending_leaf_node
            .take()
            .expect("apply_eval with no pending leaf") as usize;

        if self.awaiting_root_eval {
            // Shared root prior: expand ALL particles identically with the exact same root evaluation!
            self.awaiting_root_eval = false;
            for k in 0..self.active_particles {
                self.trees[k].expand_node(0, policy_logits, values_rel);
            }
            self.init_root_halving(rng);
            return self.advance_until_leaf_or_done();
        }

        let values_abs = self.trees[p].expand_node(leaf_idx, policy_logits, values_rel);
        self.trees[p].backprop(values_abs);
        self.on_root_sim_finished();
        self.advance_until_leaf_or_done()
    }

    fn init_root_halving(&mut self, rng: &mut Rng) {
        let len = self.trees[0].nodes[0].edge_len as usize;
        let start0 = self.trees[0].nodes[0].edge_start as usize;

        let mut cands: Vec<ActiveCand> = (0..len)
            .map(|i| {
                let g = if self.params.gumbel_scale > 0.0 {
                    self.params.gumbel_scale * rng.gen_gumbel()
                } else {
                    0.0
                };
                ActiveCand {
                    rel_edge_idx: i,
                    gumbel: g,
                }
            })
            .collect();

        cands.sort_by(|a, b| {
            let sa = a.gumbel + self.trees[0].edges[start0 + a.rel_edge_idx].prior_logit;
            let sb = b.gumbel + self.trees[0].edges[start0 + b.rel_edge_idx].prior_logit;
            sb.total_cmp(&sa)
        });

        let m = len.min(self.params.max_considered.max(2) as usize);
        cands.truncate(m);
        self.active = cands;

        self.remaining_budget = self.params.num_sims.saturating_sub(1);
        let mut phases = 0u32;
        let mut cur = m;
        while cur > 1 {
            phases += 1;
            cur = (cur + 1) / 2;
        }
        self.num_phases = phases.max(1);
        self.current_phase = 0;
        self.setup_phase_schedule();
    }

    fn setup_phase_schedule(&mut self) {
        if self.remaining_budget == 0 || self.active.len() <= 1 {
            self.phase_target_visits = 0;
            return;
        }
        let phases_left = self.num_phases.saturating_sub(self.current_phase).max(1);
        let n_cand = self.active.len() as u32;
        let k = self.active_particles as u32;
        // Visits per (candidate, particle) round so all particles remain balanced within <= 1
        let per_cand_per_p = (self.remaining_budget / (phases_left * n_cand * k)).max(1);
        self.phase_target_visits = per_cand_per_p;
        self.phase_cursor = 0;
        self.phase_particle_cursor = 0;
        self.phase_round_visits = 0;
    }

    fn advance_until_leaf_or_done(&mut self) -> SearchStep {
        loop {
            if self.remaining_budget == 0 || self.active.len() <= 1 {
                return self.finalize_search();
            }

            if self.phase_round_visits >= self.phase_target_visits {
                self.halve_active_candidates();
                if self.active.len() <= 1 || self.remaining_budget == 0 {
                    return self.finalize_search();
                }
                self.setup_phase_schedule();
                if self.phase_target_visits == 0 {
                    return self.finalize_search();
                }
            }

            let rel_edge = self.active[self.phase_cursor].rel_edge_idx;
            let p = self.phase_particle_cursor;
            self.remaining_budget -= 1;
            self.sims_done += 1;
            let use_sigma = self.sims_done > self.forced_explore_budget;

            let tree = &mut self.trees[p];
            let root_edge_idx = (tree.nodes[0].edge_start as usize + rel_edge) as u32;
            tree.pending_path.clear();
            tree.pending_path.push((0, root_edge_idx));

            let mut cur_node_idx = 0u32;
            let mut cur_edge_idx = root_edge_idx;

            loop {
                let child_node = tree.edges[cur_edge_idx as usize].child_node;
                if child_node == u32::MAX {
                    let mut child_state = tree.nodes[cur_node_idx as usize].state;
                    let act = tree.edges[cur_edge_idx as usize].action as usize;
                    child_state.step(act);

                    if child_state.done {
                        let winners = child_state.winners_dist_rel(0);
                        tree.backprop(winners);
                        self.on_root_sim_finished();
                        break;
                    }

                    let new_idx = tree.nodes.len() as u32;
                    tree.nodes.push(Node {
                        state: child_state,
                        value_est: [0.0; 4],
                        edge_start: 0,
                        edge_len: 0,
                        expanded: false,
                    });
                    tree.edges[cur_edge_idx as usize].child_node = new_idx;
                    tree.pending_leaf_node = Some(new_idx);
                    self.pending_particle = Some(p);
                    return SearchStep::NeedLeaf;
                } else {
                    cur_node_idx = child_node;
                    let next_edge_idx = tree.select_interior_edge(cur_node_idx as usize, &self.params, use_sigma);
                    tree.pending_path.push((cur_node_idx, next_edge_idx as u32));
                    cur_edge_idx = next_edge_idx as u32;
                }
            }
        }
    }

    fn on_root_sim_finished(&mut self) {
        self.phase_particle_cursor += 1;
        if self.phase_particle_cursor >= self.active_particles {
            self.phase_particle_cursor = 0;
            self.phase_cursor += 1;
            if self.phase_cursor >= self.active.len() {
                self.phase_cursor = 0;
                self.phase_round_visits += 1;
            }
        }
    }

    fn agg_q_and_consistent(&self, rel_edge_idx: usize) -> (f32, bool, u32) {
        let seat = self.root_turn as usize;
        let mut q_sum = 0.0f32;
        let mut count = 0u32;
        let mut max_n = 0u32;
        let mut consistent = self.active_particles >= 2;
        for p in 0..self.active_particles {
            let t = &self.trees[p];
            let (v_mix, mn) = t.compute_v_mix_and_max_n(0);
            if mn > max_n {
                max_n = mn;
            }
            let e = &t.edges[t.nodes[0].edge_start as usize + rel_edge_idx];
            let q = if e.visits > 0 {
                e.value_sum[seat] / (e.visits as f32)
            } else {
                v_mix
            };
            if q <= v_mix + 1e-4 {
                consistent = false;
            }
            q_sum += q;
            count += 1;
        }
        (q_sum / (count.max(1) as f32), consistent, max_n)
    }

    fn halve_active_candidates(&mut self) {
        let start0 = self.trees[0].nodes[0].edge_start as usize;
        let mut max_n = 0u32;
        for p in 0..self.active_particles {
            let (_, mn) = self.trees[p].compute_v_mix_and_max_n(0);
            if mn > max_n {
                max_n = mn;
            }
        }
        let pc_scale = (self.root_player_count as f32) * 0.5;
        let sigma_scale = (self.params.c_visit + max_n as f32) * self.params.c_scale * pc_scale;

        let prev_active = std::mem::take(&mut self.active);
        let mut scored: Vec<(ActiveCand, f32, bool)> = prev_active
            .into_iter()
            .map(|cand| {
                let (q_mean, consistent, _) = self.agg_q_and_consistent(cand.rel_edge_idx);
                let logit = self.trees[0].edges[start0 + cand.rel_edge_idx].prior_logit;
                let score = cand.gumbel + logit + sigma_scale * q_mean;
                (cand, score, consistent)
            })
            .collect();

        // Protect cross-world consistently improving candidates from premature pruning when K >= 2
        scored.sort_by(|a, b| {
            b.2.cmp(&a.2).then_with(|| b.1.total_cmp(&a.1))
        });

        let keep = (scored.len() / 2).max(1);
        let consistent_cnt = scored.iter().filter(|x| x.2).count();
        let final_keep = if self.active_particles >= 2 && self.current_phase + 1 < self.num_phases {
            keep.max(consistent_cnt.min(scored.len().saturating_sub(1)).max(1))
        } else {
            keep
        };
        scored.truncate(final_keep);
        self.active = scored.into_iter().map(|(c, _, _)| c).collect();
        self.current_phase += 1;
    }

    fn finalize_search(&mut self) -> SearchStep {
        let start0 = self.trees[0].nodes[0].edge_start as usize;
        let len = self.trees[0].nodes[0].edge_len as usize;
        let mut max_n = 0u32;
        for p in 0..self.active_particles {
            let (_, mn) = self.trees[p].compute_v_mix_and_max_n(0);
            if mn > max_n {
                max_n = mn;
            }
        }
        let pc_scale = (self.root_player_count as f32) * 0.5;
        let sigma_scale = (self.params.c_visit + max_n as f32) * self.params.c_scale * pc_scale;

        let mut max_logit = f32::NEG_INFINITY;
        let mut logits_buf = [0.0f32; V3_ACTIONS];
        for i in 0..len {
            let e = &self.trees[0].edges[start0 + i];
            let (q_mean, _, _) = self.agg_q_and_consistent(i);
            let l = e.prior_logit + sigma_scale * q_mean;
            logits_buf[i] = l;
            if l > max_logit {
                max_logit = l;
            }
        }

        let mut exp_sum = 0.0f32;
        for i in 0..len {
            let act = self.trees[0].edges[start0 + i].action as usize;
            let prob = (logits_buf[i] - max_logit).exp();
            self.improved_policy[act] = prob;
            exp_sum += prob;
        }
        if exp_sum > 0.0 {
            let inv = 1.0 / exp_sum;
            for i in 0..len {
                let act = self.trees[0].edges[start0 + i].action as usize;
                self.improved_policy[act] *= inv;
            }
        }

        let chosen = if !self.active.is_empty() {
            let mut best_act = self.trees[0].edges[start0 + self.active[0].rel_edge_idx].action as usize;
            let mut best_score = f32::NEG_INFINITY;
            for cand in &self.active {
                let (q_mean, _, _) = self.agg_q_and_consistent(cand.rel_edge_idx);
                let e = &self.trees[0].edges[start0 + cand.rel_edge_idx];
                let s = cand.gumbel + e.prior_logit + sigma_scale * q_mean;
                if s > best_score {
                    best_score = s;
                    best_act = e.action as usize;
                }
            }
            best_act
        } else {
            let mut best_act = self.trees[0].edges[start0].action as usize;
            let mut best_p = -1.0f32;
            for i in 0..len {
                let act = self.trees[0].edges[start0 + i].action as usize;
                if self.improved_policy[act] > best_p {
                    best_p = self.improved_policy[act];
                    best_act = act;
                }
            }
            best_act
        };

        self.finished_action = Some(chosen);
        SearchStep::Done(chosen)
    }
}

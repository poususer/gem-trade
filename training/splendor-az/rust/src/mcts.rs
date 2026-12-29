//! Gumbel AlphaZero (Sequential Halving + Completed-Q Interior Selection) MCTS engine.
//! Supports non-blocking step-by-step batched leaf collection for GPU inference.

use crate::encode::{encode_state_v, ENCODER_VERSION_V1};
use crate::rng::Rng;
use crate::rules::GameState;
use crate::symmetry::{ACTION_SIZE, OBS_DIM, OBS_TOKENS};

#[derive(Clone, Copy, Debug)]
pub struct MctsParams {
    pub num_sims: u32,
    pub max_considered: u32,
    pub c_visit: f32,
    pub c_scale: f32,
    pub gumbel_scale: f32,
    pub encoder_version: u8,
}

impl Default for MctsParams {
    fn default() -> Self {
        Self {
            num_sims: 128,
            max_considered: 16,
            c_visit: 50.0,
            c_scale: 0.1,
            gumbel_scale: 1.0,
            encoder_version: ENCODER_VERSION_V1,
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

#[derive(Clone, Debug)]
struct ActiveCand {
    edge_idx: usize,
    gumbel: f32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SearchStep {
    NeedLeaf,
    Done(usize), // chosen action index in 0..72
}

pub struct MctsSearch {
    nodes: Vec<Node>,
    edges: Vec<Edge>,
    params: MctsParams,
    /// Pending path of `(node_idx, edge_idx)` from root to `pending_leaf_node`.
    pending_path: Vec<(u32, u32)>,
    pending_leaf_node: Option<u32>,
    awaiting_root_eval: bool,
    /// Sequential halving state at root
    active: Vec<ActiveCand>,
    remaining_budget: u32,
    phase_target_visits: u32,
    phase_cursor: usize,
    phase_round_visits: u32,
    num_phases: u32,
    current_phase: u32,
    root_legal_mask: [u8; ACTION_SIZE],
    root_legal_count: usize,
    finished_action: Option<usize>,
    improved_policy: [f32; ACTION_SIZE],
}

impl MctsSearch {
    pub fn new() -> Self {
        Self {
            nodes: Vec::with_capacity(256),
            edges: Vec::with_capacity(2048),
            params: MctsParams::default(),
            pending_path: Vec::with_capacity(32),
            pending_leaf_node: None,
            awaiting_root_eval: false,
            active: Vec::with_capacity(32),
            remaining_budget: 0,
            phase_target_visits: 0,
            phase_cursor: 0,
            phase_round_visits: 0,
            num_phases: 0,
            current_phase: 0,
            root_legal_mask: [0; ACTION_SIZE],
            root_legal_count: 0,
            finished_action: None,
            improved_policy: [0.0; ACTION_SIZE],
        }
    }

    pub fn reset(&mut self, root_state: GameState, params: MctsParams) {
        self.nodes.clear();
        self.edges.clear();
        self.pending_path.clear();
        self.pending_leaf_node = None;
        self.active.clear();
        self.params = params;
        self.finished_action = None;
        self.improved_policy.fill(0.0);

        self.root_legal_count = root_state.legal_mask(&mut self.root_legal_mask);
        debug_assert!(self.root_legal_count > 0);

        self.nodes.push(Node {
            state: root_state,
            value_est: [0.0; 4],
            edge_start: 0,
            edge_len: 0,
            expanded: false,
        });

        if self.root_legal_count == 1 {
            // Single forced legal action: skip NN search unless caller wants root eval
            let only_act = self
                .root_legal_mask
                .iter()
                .position(|&x| x == 1)
                .unwrap();
            self.improved_policy[only_act] = 1.0;
            self.finished_action = Some(only_act);
            self.awaiting_root_eval = false;
            return;
        }

        self.awaiting_root_eval = true;
        self.pending_leaf_node = Some(0);
    }

    #[inline]
    pub fn improved_policy(&self) -> &[f32; ACTION_SIZE] {
        &self.improved_policy
    }

    #[inline]
    pub fn root_legal_mask(&self) -> &[u8; ACTION_SIZE] {
        &self.root_legal_mask
    }

    #[inline]
    pub fn was_root_evaluated(&self) -> bool {
        self.nodes.first().map_or(false, |n| n.expanded)
    }

    #[inline]
    pub fn root_value_rel(&self) -> [f32; 4] {
        let root = &self.nodes[0];
        let turn = root.state.turn as usize;
        let n = root.state.player_count as usize;
        let mut rel = [0.0f32; 4];
        for off in 0..n {
            rel[off] = root.value_est[(turn + off) % n];
        }
        rel
    }

    /// Root MCTS improved win probability distribution in relative seat order `[self, +1, +2, +3]`.
    /// Combines the root NN estimate with all backed-up edge values so it always sums to 1.0.
    #[inline]
    pub fn root_mcts_win_probs_rel(&self) -> [f32; 4] {
        let root = &self.nodes[0];
        if !root.expanded {
            return [0.0; 4];
        }
        let turn = root.state.turn as usize;
        let n = root.state.player_count as usize;
        let start = root.edge_start as usize;
        let len = root.edge_len as usize;

        let mut sum = [0.0f32; 4];
        for s in 0..n {
            sum[s] = root.value_est[s];
        }
        let mut total_visits = 0u32;
        for e in &self.edges[start..start + len] {
            total_visits += e.visits;
            for s in 0..n {
                sum[s] += e.value_sum[s];
            }
        }
        let denom = (1.0f32 + total_visits as f32).max(1.0);
        let mut rel = [0.0f32; 4];
        let mut norm_sum = 0.0f32;
        for off in 0..n {
            let v = (sum[(turn + off) % n] / denom).max(0.0);
            rel[off] = v;
            norm_sum += v;
        }
        if norm_sum > 1e-6 {
            let inv = 1.0 / norm_sum;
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

    /// Encode the currently pending leaf into `obs[34*32]`, `token_mask[34]`, `legal_mask[72]`.
    pub fn write_pending_leaf(
        &self,
        out_obs: &mut [f32],
        out_token_mask: &mut [f32],
        out_legal_mask: &mut [u8],
    ) {
        debug_assert_eq!(out_obs.len(), OBS_TOKENS * OBS_DIM);
        debug_assert_eq!(out_token_mask.len(), OBS_TOKENS);
        debug_assert_eq!(out_legal_mask.len(), ACTION_SIZE);

        let leaf_idx = self.pending_leaf_node.expect("no pending leaf") as usize;
        let state = &self.nodes[leaf_idx].state;
        encode_state_v(state, out_obs, out_token_mask, self.params.encoder_version);
        let mut mask = [0u8; ACTION_SIZE];
        state.legal_mask(&mut mask);
        out_legal_mask.copy_from_slice(&mask);
    }

    /// Apply NN evaluation (`policy_logits[72]`, `values_rel[4]`) to the pending leaf,
    /// backpropagate, and advance simulations until the next leaf or completion.
    pub fn apply_eval(
        &mut self,
        policy_logits: &[f32],
        values_rel: &[f32],
        rng: &mut Rng,
    ) -> SearchStep {
        let leaf_idx = self.pending_leaf_node.take().expect("apply_eval with no pending leaf");
        let values_abs = self.expand_node(leaf_idx as usize, policy_logits, values_rel);

        if self.awaiting_root_eval {
            self.awaiting_root_eval = false;
            self.init_root_halving(rng);
            return self.advance_until_leaf_or_done();
        }

        self.backprop(values_abs);
        self.on_root_sim_finished();
        self.advance_until_leaf_or_done()
    }

    /// Advance search if it hasn't needed an eval yet (e.g. single forced action).
    pub fn step_if_ready(&mut self) -> SearchStep {
        if let Some(act) = self.finished_action {
            return SearchStep::Done(act);
        }
        if self.pending_leaf_node.is_some() {
            return SearchStep::NeedLeaf;
        }
        self.advance_until_leaf_or_done()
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

        let mut mask = [0u8; ACTION_SIZE];
        let legal_cnt = state.legal_mask(&mut mask);
        let edge_start = self.edges.len() as u32;

        let mut max_logit = f32::NEG_INFINITY;
        for a in 0..ACTION_SIZE {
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
        let mut temp_probs = [0.0f32; ACTION_SIZE];
        for a in 0..ACTION_SIZE {
            if mask[a] == 1 {
                let l = if policy_logits[a].is_finite() {
                    policy_logits[a]
                } else {
                    0.0
                };
                let e = (l - max_logit).exp();
                temp_probs[a] = e;
                exp_sum += e;
            }
        }
        let inv_exp = if exp_sum > 0.0 { 1.0 / exp_sum } else { 1.0 };

        for a in 0..ACTION_SIZE {
            if mask[a] == 1 {
                let l = if policy_logits[a].is_finite() {
                    policy_logits[a]
                } else {
                    0.0
                };
                self.edges.push(Edge {
                    action: a as u8,
                    prior_logit: l,
                    prior_prob: temp_probs[a] * inv_exp,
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

    fn init_root_halving(&mut self, rng: &mut Rng) {
        let root = &self.nodes[0];
        let start = root.edge_start as usize;
        let len = root.edge_len as usize;

        let mut cands: Vec<ActiveCand> = (0..len)
            .map(|i| {
                let g = if self.params.gumbel_scale > 0.0 {
                    self.params.gumbel_scale * rng.gen_gumbel()
                } else {
                    0.0
                };
                ActiveCand { edge_idx: start + i, gumbel: g }
            })
            .collect();

        cands.sort_by(|a, b| {
            let sa = a.gumbel + self.edges[a.edge_idx].prior_logit;
            let sb = b.gumbel + self.edges[b.edge_idx].prior_logit;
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
        let per_cand = (self.remaining_budget / (phases_left * n_cand)).max(1);
        self.phase_target_visits = per_cand;
        self.phase_cursor = 0;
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

            let root_edge_idx = self.active[self.phase_cursor].edge_idx;
            self.remaining_budget -= 1;

            self.pending_path.clear();
            self.pending_path.push((0, root_edge_idx as u32));

            let mut cur_node_idx = 0u32;
            let mut cur_edge_idx = root_edge_idx as u32;

            loop {
                let child_node = self.edges[cur_edge_idx as usize].child_node;
                if child_node == u32::MAX {
                    let mut child_state = self.nodes[cur_node_idx as usize].state;
                    let act = self.edges[cur_edge_idx as usize].action as usize;
                    child_state.step(act);

                    if child_state.done {
                        let winners = child_state.winners_dist_rel(0);
                        self.backprop(winners);
                        self.on_root_sim_finished();
                        break;
                    }

                    let new_idx = self.nodes.len() as u32;
                    self.nodes.push(Node {
                        state: child_state,
                        value_est: [0.0; 4],
                        edge_start: 0,
                        edge_len: 0,
                        expanded: false,
                    });
                    self.edges[cur_edge_idx as usize].child_node = new_idx;
                    self.pending_leaf_node = Some(new_idx);
                    return SearchStep::NeedLeaf;
                } else {
                    cur_node_idx = child_node;
                    let next_edge_idx = self.select_interior_edge(cur_node_idx as usize);
                    self.pending_path.push((cur_node_idx, next_edge_idx as u32));
                    cur_edge_idx = next_edge_idx as u32;
                }
            }
        }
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

    fn select_interior_edge(&self, node_idx: usize) -> usize {
        let node = &self.nodes[node_idx];
        let seat = node.state.turn as usize;
        let start = node.edge_start as usize;
        let len = node.edge_len as usize;
        debug_assert!(len > 0);
        if len == 1 {
            return start;
        }

        let (v_mix, max_n) = self.compute_v_mix_and_max_n(node_idx);
        let pc_scale = (node.state.player_count as f32) * 0.5;
        let sigma_scale = (self.params.c_visit + max_n as f32) * self.params.c_scale * pc_scale;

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

    fn on_root_sim_finished(&mut self) {
        self.phase_cursor += 1;
        if self.phase_cursor >= self.active.len() {
            self.phase_cursor = 0;
            self.phase_round_visits += 1;
        }
    }

    fn halve_active_candidates(&mut self) {
        let seat = self.nodes[0].state.turn as usize;
        let (v_mix, max_n) = self.compute_v_mix_and_max_n(0);
        let pc_scale = (self.nodes[0].state.player_count as f32) * 0.5;
        let sigma_scale = (self.params.c_visit + max_n as f32) * self.params.c_scale * pc_scale;

        self.active.sort_by(|a, b| {
            let ea = &self.edges[a.edge_idx];
            let eb = &self.edges[b.edge_idx];
            let qa = if ea.visits > 0 { ea.value_sum[seat] / ea.visits as f32 } else { v_mix };
            let qb = if eb.visits > 0 { eb.value_sum[seat] / eb.visits as f32 } else { v_mix };
            let sa = a.gumbel + ea.prior_logit + sigma_scale * qa;
            let sb = b.gumbel + eb.prior_logit + sigma_scale * qb;
            sb.total_cmp(&sa)
        });

        let keep = (self.active.len() / 2).max(1);
        self.active.truncate(keep);
        self.current_phase += 1;
    }

    fn finalize_search(&mut self) -> SearchStep {
        let root = &self.nodes[0];
        let seat = root.state.turn as usize;
        let start = root.edge_start as usize;
        let len = root.edge_len as usize;

        let (v_mix, max_n) = self.compute_v_mix_and_max_n(0);
        let pc_scale = (root.state.player_count as f32) * 0.5;
        let sigma_scale = (self.params.c_visit + max_n as f32) * self.params.c_scale * pc_scale;

        let mut max_logit = f32::NEG_INFINITY;
        for e in &self.edges[start..start + len] {
            let q = if e.visits > 0 { e.value_sum[seat] / e.visits as f32 } else { v_mix };
            let l = e.prior_logit + sigma_scale * q;
            if l > max_logit {
                max_logit = l;
            }
        }

        let mut exp_sum = 0.0f32;
        for e in &self.edges[start..start + len] {
            let q = if e.visits > 0 { e.value_sum[seat] / e.visits as f32 } else { v_mix };
            let p = ((e.prior_logit + sigma_scale * q) - max_logit).exp();
            self.improved_policy[e.action as usize] = p;
            exp_sum += p;
        }
        if exp_sum > 0.0 {
            let inv = 1.0 / exp_sum;
            for e in &self.edges[start..start + len] {
                self.improved_policy[e.action as usize] *= inv;
            }
        }

        // Choose action: best among remaining active (if any), else argmax(improved_policy)
        let chosen = if !self.active.is_empty() {
            let mut best_edge = self.active[0].edge_idx;
            let mut best_score = f32::NEG_INFINITY;
            for cand in &self.active {
                let e = &self.edges[cand.edge_idx];
                let q = if e.visits > 0 { e.value_sum[seat] / e.visits as f32 } else { v_mix };
                let s = cand.gumbel + e.prior_logit + sigma_scale * q;
                if s > best_score {
                    best_score = s;
                    best_edge = cand.edge_idx;
                }
            }
            self.edges[best_edge].action as usize
        } else {
            let mut best_act = self.edges[start].action as usize;
            let mut best_p = -1.0f32;
            for e in &self.edges[start..start + len] {
                let p = self.improved_policy[e.action as usize];
                if p > best_p {
                    best_p = p;
                    best_act = e.action as usize;
                }
            }
            best_act
        };

        self.finished_action = Some(chosen);
        SearchStep::Done(chosen)
    }
}

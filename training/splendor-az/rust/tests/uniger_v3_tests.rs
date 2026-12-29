use splendor_az::arena::{ArenaSummary, CalibSample};
use splendor_az::arena_v3::ArenaV3Config;
use splendor_az::encode_v3::{
    closed_form_post_return_deficit, compute_fnl_v3, encode_uniger_v3, permute_v3_tensors,
    V3_ACTIONS, V3_D_DIM, V3_D_LEN, V3_ENTITIES, V3_R_LEN, V3_X_DIM, V3_X_LEN,
};
use splendor_az::ffi::*;
use splendor_az::mcts::SearchStep;
use splendor_az::mcts_v3::{MctsV3Params, MctsV3Search};
use splendor_az::rng::Rng;
use splendor_az::rules::{Card, GameState, Phase};
use splendor_az::selfplay_v3::{SampleV3Meta, SelfPlayV3Config, SelfPlayV3Stats};
use splendor_az::symmetry::NUM_PERMS;

#[test]
fn test_v3_starting_seat_all_configs_and_tiebreakers() {
    let mut rng = Rng::from_seed(20260301);

    for pc in [2u8, 3, 4] {
        for ss in 0..pc {
            let mut st = GameState::new_with_starting_seat(pc, ss, &mut rng);
            assert_eq!(st.turn, ss);
            assert_eq!(st.starting_seat, ss);
            assert_eq!(st.rel_turn(ss), 0);

            // Check encoder starting_seat & remaining_other_seats features
            let mut x = vec![0.0f32; V3_X_LEN];
            let mut r = vec![0.0f32; V3_R_LEN];
            let mut d = vec![0.0f32; V3_D_LEN];
            let mut m = vec![0.0f32; V3_ENTITIES];
            let mut l = vec![0u8; V3_ACTIONS];
            encode_uniger_v3(&st, &mut x, &mut r, &mut d, &mut m, &mut l);
            assert!((x[14] - ((pc - 1) as f32) / 3.0).abs() < 1e-6);
            assert_eq!(x[1 * V3_X_DIM + 10], 1.0); // self is starting seat
            for off in 1..(pc as usize) {
                assert_eq!(x[(1 + off) * V3_X_DIM + 10], 0.0);
                assert_eq!(x[(1 + off) * V3_X_DIM + 11], 1.0); // can still act this round
            }

            // Force endgame on starting seat and verify every seat gets equal turns
            let mut actions_per_seat = vec![0u32; pc as usize];
            st.players[ss as usize].score = 15;
            st.endgame_triggered = true;
            for step in 0..(pc as usize) {
                assert!(!st.done, "game ended early at step {step} for pc={pc}, ss={ss}");
                let seat = st.turn as usize;
                assert_eq!(seat, (ss as usize + step) % pc as usize);
                st.bank = [4, 0, 0, 0, 0, 5];
                st.players[seat].chips = [0; 6];
                // Check last seat's D[30, 21] (is_round_end_step)
                encode_uniger_v3(&st, &mut x, &mut r, &mut d, &mut m, &mut l);
                let expected_end = if step == pc as usize - 1 { 1.0 } else { 0.0 };
                assert_eq!(d[30 * V3_D_DIM + 21], expected_end);
                actions_per_seat[seat] += 1;
                st.step(30); // take1 red
            }
            assert!(st.done, "game must finish after last relative seat for pc={pc}, ss={ss}");
            assert_eq!(actions_per_seat, vec![1u32; pc as usize]);

            // Tie-breaker: fewest bought cards wins when tied on score
            let mut st_tb = GameState::new_with_starting_seat(pc, ss, &mut rng);
            let last_seat = ((ss as usize + pc as usize - 1) % pc as usize) as u8;
            st_tb.turn = last_seat;
            st_tb.endgame_triggered = true;
            for s in 0..(pc as usize) {
                st_tb.players[s].score = 16;
                st_tb.players[s].bought = 10;
            }
            st_tb.players[last_seat as usize].bought = 8; // fewer cards -> sole winner
            st_tb.bank[0] = 4;
            st_tb.step(30);
            assert!(st_tb.done);
            assert_eq!(st_tb.winners_mask, 1u8 << last_seat);
            let wd = st_tb.winners_dist_rel(ss as usize);
            let expected_off = (last_seat + pc - ss) % pc;
            assert!((wd[expected_off as usize] - 1.0).abs() < 1e-6);

            // Multi-way shared tie: 1/k split across all tied seats
            let mut st_tie = GameState::new_with_starting_seat(pc, ss, &mut rng);
            st_tie.turn = last_seat;
            st_tie.endgame_triggered = true;
            for s in 0..(pc as usize) {
                st_tie.players[s].score = 15;
                st_tie.players[s].bought = 9;
            }
            st_tie.bank[0] = 4;
            st_tie.step(30);
            assert!(st_tie.done);
            let expected_mask = (1u8 << pc) - 1;
            assert_eq!(st_tie.winners_mask, expected_mask);
            let wd_tie = st_tie.winners_dist_rel(0);
            let sum_w: f32 = wd_tie[..pc as usize].iter().sum();
            assert!((sum_w - 1.0).abs() < 1e-6);
            for s in 0..(pc as usize) {
                assert!((wd_tie[s] - 1.0 / (pc as f32)).abs() < 1e-6);
            }
        }
    }
}

#[test]
fn test_v3_privacy_zero_leak_10000_states() {
    let mut rng = Rng::from_seed(987654321);
    let mut x1 = vec![0.0f32; V3_X_LEN];
    let mut r1 = vec![0.0f32; V3_R_LEN];
    let mut d1 = vec![0.0f32; V3_D_LEN];
    let mut m1 = vec![0.0f32; V3_ENTITIES];
    let mut l1 = vec![0u8; V3_ACTIONS];

    let mut x2 = vec![0.0f32; V3_X_LEN];
    let mut r2 = vec![0.0f32; V3_R_LEN];
    let mut d2 = vec![0.0f32; V3_D_LEN];
    let mut m2 = vec![0.0f32; V3_ENTITIES];
    let mut l2 = vec![0u8; V3_ACTIONS];

    let mut checked = 0usize;
    let mut st = GameState::new_with_starting_seat(4, 1, &mut rng);

    while checked < 10_000 {
        if st.done {
            let pc = 2 + (rng.next_u64() as u8 % 3);
            let ss = rng.next_u64() as u8 % pc;
            st = GameState::new_with_starting_seat(pc, ss, &mut rng);
        }

        // Encode original state
        encode_uniger_v3(&st, &mut x1, &mut r1, &mut d1, &mut m1, &mut l1);

        // Tamper with ALL hidden information: deck orders, opponent blind reserve IDs/costs/points/bonus
        let mut tampered = st;
        for t in 0..3 {
            let dl = tampered.decks[t].len as usize;
            if dl > 1 {
                tampered.decks[t].cards[..dl].reverse();
            }
        }
        let viewer = st.turn as usize;
        for p in 0..(st.player_count as usize) {
            if p == viewer {
                continue;
            }
            let pl = &mut tampered.players[p];
            for slot in 0..(pl.reserve_len as usize) {
                if pl.reserve[slot].blind {
                    pl.reserve[slot].id = 89;
                    pl.reserve[slot].cost = [7, 7, 7, 7, 7];
                    pl.reserve[slot].points = 5;
                    pl.reserve[slot].bonus = (pl.reserve[slot].bonus + 1) % 5;
                }
            }
        }

        encode_uniger_v3(&tampered, &mut x2, &mut r2, &mut d2, &mut m2, &mut l2);
        assert_eq!(x1, x2, "v3 X leaked hidden state at check {checked}");
        assert_eq!(r1, r2, "v3 R leaked hidden state at check {checked}");
        assert_eq!(d1, d2, "v3 D leaked hidden state at check {checked}");
        assert_eq!(m1, m2, "v3 mask leaked hidden state at check {checked}");
        assert_eq!(l1, l2, "v3 legal leaked hidden state at check {checked}");

        // Also swap an opponent blind reserve card with a same-tier deck card to verify unseen stats invariance
        let mut swapped = st;
        let mut did_swap = false;
        for p in 0..(st.player_count as usize) {
            if p == viewer || did_swap {
                continue;
            }
            for slot in 0..(swapped.players[p].reserve_len as usize) {
                if swapped.players[p].reserve[slot].blind {
                    let t = swapped.players[p].reserve[slot].tier as usize;
                    if swapped.decks[t].len > 0 {
                        let tmp = swapped.players[p].reserve[slot];
                        swapped.players[p].reserve[slot] = swapped.decks[t].cards[0];
                        swapped.players[p].reserve[slot].blind = true;
                        swapped.decks[t].cards[0] = tmp;
                        did_swap = true;
                        break;
                    }
                }
            }
        }
        if did_swap {
            encode_uniger_v3(&swapped, &mut x2, &mut r2, &mut d2, &mut m2, &mut l2);
            assert_eq!(x1, x2, "v3 X unseen stats leaked blind reserve swap at {checked}");
            assert_eq!(r1, r2, "v3 R unseen stats leaked blind reserve swap at {checked}");
        }

        // Advance with random legal action (biasing slightly toward blind reserves to exercise them)
        let mut legal_list = Vec::new();
        for a in 0..V3_ACTIONS {
            if l1[a] == 1 {
                legal_list.push(a);
            }
        }
        let blind_opts: Vec<usize> = legal_list
            .iter()
            .copied()
            .filter(|&a| (24..27).contains(&a))
            .collect();
        let act = if !blind_opts.is_empty() && rng.gen_usize(5) == 0 {
            blind_opts[rng.gen_usize(blind_opts.len())]
        } else {
            legal_list[rng.gen_usize(legal_list.len())]
        };
        st.step(act);
        checked += 1;
    }
}

#[test]
fn test_v3_fnl_counterexamples_and_10000_bruteforce_overflow() {
    let mut rng = Rng::from_seed(424242);

    // --- Counterexample 1: card [1R, 1B, 1G, 0W, 0K], player has 0 chips/bonus/gold ---
    // Compare a1 = take RBG (action 45) vs a2 = take RR (action 55)
    let mut st1 = GameState::new(4, &mut rng);
    st1.bank = [4, 4, 4, 4, 4, 5];
    st1.players[0].chips = [0; 6];
    st1.players[0].bonus = [0; 5];
    st1.market[0][0] = Some(Card {
        id: 25,
        tier: 0,
        points: 0,
        bonus: 3,
        cost: [1, 1, 1, 0, 0],
        blind: false,
    });
    let mut x = vec![0.0f32; V3_X_LEN];
    let mut r = vec![0.0f32; V3_R_LEN];
    let mut d = vec![0.0f32; V3_D_LEN];
    let mut m = vec![0.0f32; V3_ENTITIES];
    let mut l = vec![0u8; V3_ACTIONS];
    encode_uniger_v3(&st1, &mut x, &mut r, &mut d, &mut m, &mut l);

    let f_rbg = compute_fnl_v3(&x, &r, &m, 45, 10); // take (0,1,2) vs market[0][0]
    let f_rr = compute_fnl_v3(&x, &r, &m, 55, 10); // take (0,0) vs market[0][0]
    assert!((f_rbg[0] - 3.0 / 6.0).abs() < 1e-6, "take RBG delta_d={}", f_rbg[0]);
    assert_eq!(f_rbg[1], 1.0, "take RBG must trigger instant buyable!");
    assert_eq!(f_rbg[3], 0.0, "take RBG d_post must be 0");
    assert_eq!(f_rbg[5], 0.0);

    assert!((f_rr[0] - 1.0 / 6.0).abs() < 1e-6, "take RR delta_d={}", f_rr[0]);
    assert_eq!(f_rr[1], 0.0, "take RR must NOT trigger instant buyable!");
    assert!((f_rr[3] - 0.2).abs() < 1e-6, "take RR d_post must be 2/10");
    assert_eq!(f_rr[5], 1.0, "take RR stays 1..3 away");

    // --- Counterexample 2: 9 -> 12 overflow mirage bug ---
    // Player has [3R, 3B, 3G, 0W, 0K], takes [1R, 1W, 1K] (action 50: triple (0,3,4)) -> 12 chips
    // M1 (entity 10): u=[4,3,3,1,0] (sum=11) -> mirage! d_post MUST be 1, ch1 MUST be 0
    // M2 (entity 11): u=[4,3,1,1,1] (sum=10) -> true wash! d_post MUST be 0, ch1 MUST be 1
    let mut st2 = GameState::new(4, &mut rng);
    st2.bank = [4, 4, 4, 4, 4, 5];
    st2.players[0].chips = [3, 3, 3, 0, 0, 0];
    st2.players[0].bonus = [0; 5];
    st2.market[0][0] = Some(Card {
        id: 70,
        tier: 0,
        points: 3,
        bonus: 0,
        cost: [4, 3, 3, 1, 0],
        blind: false,
    });
    st2.market[0][1] = Some(Card {
        id: 71,
        tier: 0,
        points: 4,
        bonus: 1,
        cost: [4, 3, 1, 1, 1],
        blind: false,
    });
    encode_uniger_v3(&st2, &mut x, &mut r, &mut d, &mut m, &mut l);
    // Triple (0,3,4) is index 5 in TRIPLE_LIST -> action 45 + 5 = 50
    let f_m1 = compute_fnl_v3(&x, &r, &m, 50, 10);
    let f_m2 = compute_fnl_v3(&x, &r, &m, 50, 11);
    assert!((f_m1[3] - 0.1).abs() < 1e-6, "Mirage M1 d_post must be 1/10, got {}", f_m1[3]);
    assert_eq!(f_m1[1], 0.0, "Mirage M1 must NOT trigger instant buyable!");
    assert_eq!(f_m2[3], 0.0, "True-wash M2 d_post must be 0, got {}", f_m2[3]);
    assert_eq!(f_m2[1], 1.0, "True-wash M2 MUST trigger instant buyable!");

    // --- 10,000 random overflow states brute-force return enumeration ---
    fn brute_min_deficit(u: &[u8; 5], h: &[u8; 5], g: u8) -> u16 {
        let total = h[0] as u16 + h[1] as u16 + h[2] as u16 + h[3] as u16 + h[4] as u16 + g as u16;
        let eval_kept = |kept_h: &[u8; 5], kept_g: u8| -> u16 {
            let mut sum_m = 0u16;
            for c in 0..5 {
                sum_m += u[c].saturating_sub(kept_h[c]) as u16;
            }
            sum_m.saturating_sub(kept_g as u16)
        };
        if total <= 10 {
            return eval_kept(h, g);
        }
        let need_drop = (total - 10) as usize;
        let mut cur = [h[0], h[1], h[2], h[3], h[4], g];
        let mut best = u16::MAX;
        fn dfs(cur: &mut [u8; 6], rem: usize, start_c: usize, u: &[u8; 5], best: &mut u16) {
            if rem == 0 {
                let mut sum_m = 0u16;
                for c in 0..5 {
                    sum_m += u[c].saturating_sub(cur[c]) as u16;
                }
                let d = sum_m.saturating_sub(cur[5] as u16);
                if d < *best {
                    *best = d;
                }
                return;
            }
            for c in start_c..6 {
                if cur[c] > 0 {
                    cur[c] -= 1;
                    dfs(cur, rem - 1, c, u, best);
                    cur[c] += 1;
                }
            }
        }
        dfs(&mut cur, need_drop, 0, u, &mut best);
        best
    }

    for i in 0..10_000 {
        let mut u = [0u8; 5];
        let mut h = [0u8; 5];
        for c in 0..5 {
            u[c] = (rng.next_u64() % 8) as u8;
            h[c] = (rng.next_u64() % 5) as u8;
        }
        let g = (rng.next_u64() % 4) as u8;
        // Clamp overflow to realistic <= 3 for fast exact brute-force
        let total: u16 = h.iter().map(|&v| v as u16).sum::<u16>() + g as u16;
        if total > 13 {
            let mut excess = total - 13;
            for c in 0..5 {
                let cut = (h[c] as u16).min(excess);
                h[c] -= cut as u8;
                excess -= cut;
            }
        }
        let cf = closed_form_post_return_deficit(&u, &h, g);
        let bf = brute_min_deficit(&u, &h, g);
        assert_eq!(cf, bf, "mismatch at iter {i}: u={u:?} h={h:?} g={g} cf={cf} bf={bf}");
    }
}

#[test]
fn test_v3_120_s5_equivariance() {
    let mut rng = Rng::from_seed(120120120);
    let mut tested = 0usize;

    for (pc, ss) in [(2u8, 1u8), (3, 2), (4, 3)] {
        let mut st = GameState::new_with_starting_seat(pc, ss, &mut rng);
        for step in 0..40 {
            if st.done {
                break;
            }
            let mut x = vec![0.0f32; V3_X_LEN];
            let mut r = vec![0.0f32; V3_R_LEN];
            let mut d = vec![0.0f32; V3_D_LEN];
            let mut m = vec![0.0f32; V3_ENTITIES];
            let mut l = vec![0u8; V3_ACTIONS];
            encode_uniger_v3(&st, &mut x, &mut r, &mut d, &mut m, &mut l);

            if step % 9 == 0 {
                for p in 0..NUM_PERMS {
                    let st_p = st.permute(p);
                    let mut xp = vec![0.0f32; V3_X_LEN];
                    let mut rp = vec![0.0f32; V3_R_LEN];
                    let mut dp = vec![0.0f32; V3_D_LEN];
                    let mut mp = vec![0.0f32; V3_ENTITIES];
                    let mut lp = vec![0u8; V3_ACTIONS];
                    encode_uniger_v3(&st_p, &mut xp, &mut rp, &mut dp, &mut mp, &mut lp);

                    let (ex, er, ed, em, el) = permute_v3_tensors(&x, &r, &d, &m, &l, p);
                    assert_eq!(mp, em, "v3 mask mismatch perm={p}");
                    assert_eq!(lp, el, "v3 legal mismatch perm={p}");
                    for i in 0..V3_X_LEN {
                        assert!((xp[i] - ex[i]).abs() < 1e-6, "v3 X mismatch perm={p} idx={i}: {} vs {}", xp[i], ex[i]);
                    }
                    for i in 0..V3_R_LEN {
                        assert!((rp[i] - er[i]).abs() < 1e-6, "v3 R mismatch perm={p} idx={i}: {} vs {}", rp[i], er[i]);
                    }
                    for i in 0..V3_D_LEN {
                        assert!((dp[i] - ed[i]).abs() < 1e-6, "v3 D mismatch perm={p} idx={i}: {} vs {}", dp[i], ed[i]);
                    }
                }
                tested += 1;
            }

            let legal_opts: Vec<usize> = (0..V3_ACTIONS).filter(|&a| l[a] == 1).collect();
            let act = legal_opts[rng.gen_usize(legal_opts.len())];
            st.step(act);
        }
    }
    assert!(tested >= 9);
}

#[test]
fn test_v3_multiparticle_k2_balance_and_non_alternating_backup() {
    let mut rng = Rng::from_seed(555333);
    let mut st = GameState::new_with_starting_seat(4, 2, &mut rng);
    // Enter Phase::Return (non-alternating same-seat steps!)
    st.players[2].chips = [2, 2, 2, 2, 1, 0];
    st.bank = [5, 5, 5, 5, 6, 5];
    st.step(45); // Take3(0,1,2) -> 12 chips -> Phase::Return on seat 2
    assert_eq!(st.phase, Phase::Return);
    assert_eq!(st.turn, 2);

    let params = MctsV3Params {
        num_sims: 34,
        max_considered: 6,
        num_particles: 2,
        c_visit: 50.0,
        c_scale: 0.5,
        gumbel_scale: 0.5,
        forced_explore_frac: 0.15,
    };
    let mut mcts = MctsV3Search::new();
    mcts.reset_from_real(&st, params, &mut rng);

    let mut x = vec![0.0f32; V3_X_LEN];
    let mut r = vec![0.0f32; V3_R_LEN];
    let mut d = vec![0.0f32; V3_D_LEN];
    let mut m = vec![0.0f32; V3_ENTITIES];
    let mut l = vec![0u8; V3_ACTIONS];

    loop {
        match mcts.step_if_ready() {
            SearchStep::NeedLeaf => {
                mcts.write_pending_leaf_v3(&mut x, &mut r, &mut d, &mut m, &mut l);
                let logits: Vec<f32> = l.iter().map(|&v| if v == 1 { 0.1 } else { -1e9 }).collect();
                let vals = [0.4f32, 0.2, 0.2, 0.2];
                if let SearchStep::Done(_act) = mcts.apply_eval(&logits, &vals, &mut rng) {
                    break;
                }
            }
            SearchStep::Done(_) => break,
        }
    }

    assert!(mcts.max_abs_value_sum_err() < 1e-5, "value conservation violated: {}", mcts.max_abs_value_sum_err());
    assert!(mcts.max_particle_visit_diff() <= 1, "particle imbalance: {}", mcts.max_particle_visit_diff());
    let wp = mcts.root_mcts_win_probs_rel();
    let wp_sum: f32 = wp.iter().sum();
    assert!((wp_sum - 1.0).abs() < 1e-5);
    let pol_sum: f32 = mcts.improved_policy().iter().sum();
    assert!((pol_sum - 1.0).abs() < 1e-5);
}

#[test]
fn test_v3_bank_ab_selfplay_restarts_aux_targets_and_c_abi() {
    unsafe {
        assert_eq!(splendor_v3_abi_version(), 3);
        let mut c = SplendorV3Constants {
            v3_abi_version: 0,
            entities: 0,
            x_dim: 0,
            r_anchors: 0,
            r_dim: 0,
            actions: 0,
            d_dim: 0,
            fnl_dim: 0,
        };
        splendor_get_v3_constants(&mut c);
        assert_eq!(c.entities, 39);
        assert_eq!(c.x_dim, 32);
        assert_eq!(c.r_anchors, 9);
        assert_eq!(c.r_dim, 8);
        assert_eq!(c.actions, 72);
        assert_eq!(c.d_dim, 32);
        assert_eq!(c.fnl_dim, 8);

        let cfg = SelfPlayV3Config {
            num_envs: 16,
            full_sims: 16,
            fast_sims: 6,
            full_prob: 0.25,
            max_considered: 6,
            num_particles_full: 2,
            num_threads: 4,
            _pad0: [0; 2],
            c_visit: 50.0,
            c_scale: 0.5,
            gumbel_scale: 1.0,
            forced_explore_frac: 0.15,
            restart_prob: 0.25,
            temp_threshold_ply: 16,
            high_temp: 1.0,
            low_temp: 0.25,
            prob_2p: 0.3,
            prob_3p: 0.2,
            prob_4p: 0.5,
            seed: 20260309,
        };
        let sp = splendor_selfplay_v3_create(&cfg);
        assert!(!sp.is_null());

        let max_b = 8usize;
        let mut x = vec![0.0f32; max_b * V3_X_LEN];
        let mut r = vec![0.0f32; max_b * V3_R_LEN];
        let mut d = vec![0.0f32; max_b * V3_D_LEN];
        let mut m = vec![0.0f32; max_b * V3_ENTITIES];
        let mut l = vec![0u8; max_b * V3_ACTIONS];
        let mut seats = vec![0u8; max_b];
        let mut env_ids = vec![0u32; max_b];
        let mut logits = vec![0.0f32; max_b * V3_ACTIONS];
        let mut vals = vec![0.25f32; max_b * 4];

        let mut iters = 0usize;
        loop {
            let bank = (iters & 1) as u32;
            let n = splendor_selfplay_collect_leaves_v3(
                sp,
                bank,
                x.as_mut_ptr(),
                r.as_mut_ptr(),
                d.as_mut_ptr(),
                m.as_mut_ptr(),
                l.as_mut_ptr(),
                seats.as_mut_ptr(),
                env_ids.as_mut_ptr(),
                max_b,
            );
            if n > 0 {
                for i in 0..n {
                    for a in 0..V3_ACTIONS {
                        logits[i * V3_ACTIONS + a] = if l[i * V3_ACTIONS + a] == 1 { 0.0 } else { -1e9 };
                    }
                    let pc = (0..3)
                        .position(|k| x[i * V3_X_LEN + 6 + k] > 0.5)
                        .unwrap_or(2)
                        + 2;
                    let u = 1.0 / (pc as f32);
                    for s in 0..4 {
                        vals[i * 4 + s] = if s < pc { u } else { 0.0 };
                    }
                }
                assert_eq!(splendor_selfplay_apply_evals_v3(sp, bank, logits.as_ptr(), vals.as_ptr(), n), 0);
            }
            let mut st = SelfPlayV3Stats::default();
            splendor_selfplay_v3_stats(sp, &mut st);
            if st.games_finished >= 20 || iters > 15_000 {
                break;
            }
            iters += 1;
        }

        let mut st = SelfPlayV3Stats::default();
        splendor_selfplay_v3_stats(sp, &mut st);
        assert!(st.games_finished >= 20, "finished={}", st.games_finished);
        assert!(st.anchor_pool_size > 0 || st.restart_games_finished > 0, "anchors={}", st.anchor_pool_size);

        let pop_cap = 128usize;
        let mut sx = vec![0.0f32; pop_cap * V3_X_LEN];
        let mut sr = vec![0.0f32; pop_cap * V3_R_LEN];
        let mut sd = vec![0.0f32; pop_cap * V3_D_LEN];
        let mut sm = vec![0.0f32; pop_cap * V3_ENTITIES];
        let mut sl = vec![0u8; pop_cap * V3_ACTIONS];
        let mut spol = vec![0.0f32; pop_cap * V3_ACTIONS];
        let mut smeta = vec![SampleV3Meta::default(); pop_cap];
        let popped = splendor_selfplay_v3_pop_samples(
            sp,
            sx.as_mut_ptr(),
            sr.as_mut_ptr(),
            sd.as_mut_ptr(),
            sm.as_mut_ptr(),
            sl.as_mut_ptr(),
            spol.as_mut_ptr(),
            smeta.as_mut_ptr(),
            pop_cap,
        );
        assert!(popped >= 64);
        for i in 0..popped {
            assert!(smeta[i].owner_targets.iter().all(|&o| o <= 4));
            assert!(smeta[i].next_opp_family == 255 || smeta[i].next_opp_family < 9);
            assert!(smeta[i].future4_high_card <= 1 && smeta[i].future4_noble <= 1);
            let p_sum: f32 = spol[i * V3_ACTIONS..(i + 1) * V3_ACTIONS].iter().sum();
            assert!((p_sum - 1.0).abs() < 1e-4);
        }
        splendor_selfplay_v3_free(sp);

        // Arena V3 C-ABI smoke
        let acfg = ArenaV3Config {
            player_count: 3,
            seat_kinds: [0, 1, 3, 3],
            rotate_seats: 1,
            record_calib: 1,
            num_particles: 2,
            num_games: 6,
            max_parallel: 3,
            model_sims: 8,
            max_considered: 4,
            c_visit: 50.0,
            c_scale: 0.5,
            gumbel_scale: 0.0,
            forced_explore_frac: 0.15,
            seed: 888,
        };
        let arena = splendor_arena_v3_create(&acfg);
        let mut roles = vec![0u8; 3];
        while splendor_arena_v3_is_done(arena) == 0 {
            let n = splendor_arena_collect_leaves_v3(
                arena,
                x.as_mut_ptr(),
                r.as_mut_ptr(),
                d.as_mut_ptr(),
                m.as_mut_ptr(),
                l.as_mut_ptr(),
                roles.as_mut_ptr(),
                3,
            );
            if n == 0 {
                continue;
            }
            for i in 0..n {
                for a in 0..V3_ACTIONS {
                    logits[i * V3_ACTIONS + a] = if l[i * V3_ACTIONS + a] == 1 { 0.0 } else { -1e9 };
                }
                vals[i * 4..i * 4 + 4].copy_from_slice(&[0.34, 0.33, 0.33, 0.0]);
            }
            assert_eq!(splendor_arena_apply_evals_v3(arena, logits.as_ptr(), vals.as_ptr(), n), 0);
        }
        let mut sum = ArenaSummary::default();
        splendor_arena_v3_get_summary(arena, &mut sum);
        assert_eq!(sum.games_completed, 6);
        let mut calib = vec![CalibSample::default(); 256];
        let nc = splendor_arena_v3_pop_calib(arena, calib.as_mut_ptr(), 256);
        assert!(nc > 0);
        splendor_arena_v3_free(arena);

        // Single-state real MctsV3 C-ABI test (used by puzzles_eval mcts_sims=64)
        let inp = CustomStateInputV3 {
            player_count: 2,
            turn: 0,
            starting_seat: 1,
            phase: 0,
            endgame_triggered: 0,
            passes: 0,
            round: 1,
            bank: [4, 4, 4, 4, 4, 5],
            market_ids: [0, 1, 2, 3, 40, 41, 42, 43, 70, 71, 72, 73],
            deck_lens: [36, 26, 16],
            noble_ids: [0, 1, 2, 255, 255],
            noble_claimed: [-1, -1, -1, -1, -1],
            players_chips: [[0; 6]; 4],
            players_bonus: [[0; 5]; 4],
            players_score: [0; 4],
            players_bought: [0; 4],
            players_honors: [0; 4],
            players_reserve_len: [0; 4],
            players_reserve_ids: [[255; 3]; 4],
            players_reserve_blind: [[0; 3]; 4],
            players_reserve_tiers: [[0; 3]; 4],
            players_last_action_kind: [0; 4],
            players_last_take_vec: [[0; 5]; 4],
            players_bought_mask_lo: [0; 4],
            players_bought_mask_hi: [0; 4],
        };
        let mut rc = -99i32;
        let mh = splendor_mcts_v3_create(&inp, 32, 8, 2, 50.0, 0.5, 0.0, 0.15, 4242, &mut rc);
        assert_eq!(rc, 0);
        assert!(!mh.is_null());
        let mut mx = vec![0.0f32; V3_X_LEN];
        let mut mr = vec![0.0f32; V3_R_LEN];
        let mut md = vec![0.0f32; V3_D_LEN];
        let mut mm = vec![0.0f32; V3_ENTITIES];
        let mut ml = vec![0u8; V3_ACTIONS];
        let mut mlogits = vec![0.0f32; V3_ACTIONS];
        let mvals = [0.5f32, 0.5, 0.0, 0.0];
        let mut evals = 0u32;
        while splendor_mcts_v3_next_leaf(
            mh,
            mx.as_mut_ptr(),
            mr.as_mut_ptr(),
            md.as_mut_ptr(),
            mm.as_mut_ptr(),
            ml.as_mut_ptr(),
        ) == 1
        {
            for a in 0..V3_ACTIONS {
                mlogits[a] = if ml[a] == 1 { 0.0 } else { -1e9 };
            }
            evals += 1;
            let st_rc = splendor_mcts_v3_apply_eval(mh, mlogits.as_ptr(), mvals.as_ptr());
            assert!(st_rc >= 0);
            if st_rc == 0 {
                break;
            }
        }
        let mut out_pol = vec![0.0f32; V3_ACTIONS];
        let mut out_vis = vec![0u32; V3_ACTIONS];
        let mut chosen = 0u32;
        let mut total_vis = 0u32;
        assert_eq!(
            splendor_mcts_v3_get_result(
                mh,
                out_pol.as_mut_ptr(),
                out_vis.as_mut_ptr(),
                &mut chosen,
                &mut total_vis
            ),
            0
        );
        splendor_mcts_v3_free(mh);
        assert!(evals >= 10, "expected real MCTS leaf evals, got {evals}");
        assert!(total_vis > 0, "expected real MCTS root visits > 0");
        assert!((out_pol.iter().sum::<f32>() - 1.0).abs() < 1e-4);
    }
}

use std::time::Instant;

use splendor_az::arena::{run_pure_bot_arena, ArenaConfig, ArenaSummary, CalibSample};
use splendor_az::bots::BotKind;
use splendor_az::catalog::{CARD_CATALOG, NOBLE_CATALOG, TOTAL_CARDS, TOTAL_NOBLES};
use splendor_az::encode::{encode_state, encode_state_v, ENCODER_VERSION_V15};
use splendor_az::ffi::*;
use splendor_az::mcts::{MctsParams, MctsSearch, SearchStep};
use splendor_az::rng::Rng;
use splendor_az::rules::{GameState, Phase, SAFETY_MAX_ROUNDS};
use splendor_az::selfplay::{SampleMeta, SelfPlayConfig, SelfPlayManager, SelfPlayStats};
use splendor_az::symmetry::{
    permute_legal_mask, permute_obs_in_place, ACTION_PERM_120, ACTION_SIZE, NUM_PERMS, OBS_DIM,
    OBS_TOKENS,
};

#[test]
fn test_official_catalog_90_cards_and_10_nobles() {
    assert_eq!(CARD_CATALOG.len(), TOTAL_CARDS);
    assert_eq!(NOBLE_CATALOG.len(), TOTAL_NOBLES);

    let t0 = CARD_CATALOG.iter().filter(|c| c.tier == 0).count();
    let t1 = CARD_CATALOG.iter().filter(|c| c.tier == 1).count();
    let t2 = CARD_CATALOG.iter().filter(|c| c.tier == 2).count();
    assert_eq!((t0, t1, t2), (40, 30, 20));

    // Verify bonus color balance: 8, 6, 4 per color per tier
    for color in 0..5u8 {
        assert_eq!(CARD_CATALOG.iter().filter(|c| c.tier == 0 && c.bonus == color).count(), 8);
        assert_eq!(CARD_CATALOG.iter().filter(|c| c.tier == 1 && c.bonus == color).count(), 6);
        assert_eq!(CARD_CATALOG.iter().filter(|c| c.tier == 2 && c.bonus == color).count(), 4);
    }

    // Verify noble costs sum to 8 (4+4) or 9 (3+3+3)
    for (i, n) in NOBLE_CATALOG.iter().enumerate() {
        let sum: u8 = n.cost.iter().sum();
        if i < 5 {
            assert_eq!(sum, 8);
        } else {
            assert_eq!(sum, 9);
        }
    }

    // Regression: Tier 0 must NOT contain any erroneous 2-1-1 card (sum=4, 3 nonzero colors);
    // instead it must contain the 5 official 2-2-1 cards (sum=5, sorted [2,2,1,0,0]).
    let bad_211_count = CARD_CATALOG
        .iter()
        .filter(|c| {
            c.tier == 0
                && c.cost.iter().sum::<u8>() == 4
                && c.cost.iter().filter(|&&x| x > 0).count() == 3
        })
        .count();
    assert_eq!(bad_211_count, 0, "Tier 0 must not contain erroneous 2-1-1 cards");

    let good_221_count = CARD_CATALOG
        .iter()
        .filter(|c| {
            if c.tier != 0 {
                return false;
            }
            let mut sorted = c.cost;
            sorted.sort_unstable_by(|a, b| b.cmp(a));
            sorted == [2, 2, 1, 0, 0] && c.points == 0
        })
        .count();
    assert_eq!(good_221_count, 5, "Tier 0 must contain exactly 5 official 2-2-1 cards");

    // Verify 90/90 cards and 10/10 nobles match Space Cowboys official physical card set
    // Color order: [0=Red, 1=Blue, 2=Green, 3=White, 4=Black/Purple]
    let mut official_cards: Vec<(u8, u8, u8, [u8; 5])> = vec![
        // Tier 0 (40)
        (0, 0, 0, [0, 0, 0, 3, 0]), (0, 1, 0, [0, 0, 0, 0, 3]), (0, 2, 0, [3, 0, 0, 0, 0]), (0, 3, 0, [0, 3, 0, 0, 0]), (0, 4, 0, [0, 0, 3, 0, 0]),
        (0, 0, 0, [0, 2, 1, 0, 0]), (0, 1, 0, [0, 0, 0, 1, 2]), (0, 2, 0, [0, 1, 0, 2, 0]), (0, 3, 0, [2, 0, 0, 0, 1]), (0, 4, 0, [1, 0, 2, 0, 0]),
        (0, 0, 0, [2, 0, 0, 2, 0]), (0, 1, 0, [0, 0, 2, 0, 2]), (0, 2, 0, [2, 2, 0, 0, 0]), (0, 3, 0, [0, 2, 0, 0, 2]), (0, 4, 0, [0, 0, 2, 2, 0]),
        (0, 0, 0, [0, 0, 1, 2, 2]), (0, 1, 0, [2, 0, 2, 1, 0]), (0, 2, 0, [2, 1, 0, 0, 2]), (0, 3, 0, [0, 2, 2, 0, 1]), (0, 4, 0, [1, 2, 0, 2, 0]),
        (0, 0, 0, [1, 0, 0, 1, 3]), (0, 1, 0, [1, 1, 3, 0, 0]), (0, 2, 0, [0, 3, 1, 1, 0]), (0, 3, 0, [0, 1, 0, 3, 1]), (0, 4, 0, [3, 0, 1, 0, 1]),
        (0, 0, 0, [0, 1, 1, 1, 1]), (0, 1, 0, [1, 0, 1, 1, 1]), (0, 2, 0, [1, 1, 0, 1, 1]), (0, 3, 0, [1, 1, 1, 0, 1]), (0, 4, 0, [1, 1, 1, 1, 0]),
        (0, 0, 0, [0, 1, 1, 2, 1]), (0, 1, 0, [2, 0, 1, 1, 1]), (0, 2, 0, [1, 1, 0, 1, 2]), (0, 3, 0, [1, 1, 2, 0, 1]), (0, 4, 0, [1, 2, 1, 1, 0]),
        (0, 0, 1, [0, 0, 0, 4, 0]), (0, 1, 1, [4, 0, 0, 0, 0]), (0, 2, 1, [0, 0, 0, 0, 4]), (0, 3, 1, [0, 0, 4, 0, 0]), (0, 4, 1, [0, 4, 0, 0, 0]),
        // Tier 1 (30)
        (1, 0, 1, [2, 0, 0, 2, 3]), (1, 1, 1, [3, 2, 2, 0, 0]), (1, 2, 1, [0, 3, 0, 2, 2]), (1, 3, 1, [2, 0, 3, 0, 2]), (1, 4, 1, [0, 2, 2, 3, 0]),
        (1, 0, 1, [2, 3, 0, 0, 3]), (1, 1, 1, [0, 2, 3, 0, 3]), (1, 2, 1, [3, 0, 2, 3, 0]), (1, 3, 1, [3, 3, 0, 2, 0]), (1, 4, 1, [0, 0, 3, 3, 2]),
        (1, 0, 2, [0, 0, 0, 0, 5]), (1, 1, 2, [0, 5, 0, 0, 0]), (1, 2, 2, [0, 0, 5, 0, 0]), (1, 3, 2, [5, 0, 0, 0, 0]), (1, 4, 2, [0, 0, 0, 5, 0]),
        (1, 0, 2, [0, 0, 0, 3, 5]), (1, 1, 2, [0, 3, 0, 5, 0]), (1, 2, 2, [0, 5, 3, 0, 0]), (1, 3, 2, [5, 0, 0, 0, 3]), (1, 4, 2, [3, 0, 5, 0, 0]),
        (1, 0, 2, [0, 4, 2, 1, 0]), (1, 1, 2, [1, 0, 0, 2, 4]), (1, 2, 2, [0, 2, 0, 4, 1]), (1, 3, 2, [4, 0, 1, 0, 2]), (1, 4, 2, [2, 1, 4, 0, 0]),
        (1, 0, 3, [6, 0, 0, 0, 0]), (1, 1, 3, [0, 6, 0, 0, 0]), (1, 2, 3, [0, 0, 6, 0, 0]), (1, 3, 3, [0, 0, 0, 6, 0]), (1, 4, 3, [0, 0, 0, 0, 6]),
        // Tier 2 (20)
        (2, 0, 3, [0, 5, 3, 3, 3]), (2, 1, 3, [3, 0, 3, 3, 5]), (2, 2, 3, [3, 3, 0, 5, 3]), (2, 3, 3, [5, 3, 3, 0, 3]), (2, 4, 3, [3, 3, 5, 3, 0]),
        (2, 0, 4, [0, 0, 7, 0, 0]), (2, 1, 4, [0, 0, 0, 7, 0]), (2, 2, 4, [0, 7, 0, 0, 0]), (2, 3, 4, [0, 0, 0, 0, 7]), (2, 4, 4, [7, 0, 0, 0, 0]),
        (2, 0, 4, [3, 3, 6, 0, 0]), (2, 1, 4, [0, 3, 0, 6, 3]), (2, 2, 4, [0, 6, 3, 3, 0]), (2, 3, 4, [3, 0, 0, 3, 6]), (2, 4, 4, [6, 0, 3, 0, 3]),
        (2, 0, 5, [3, 0, 7, 0, 0]), (2, 1, 5, [0, 3, 0, 7, 0]), (2, 2, 5, [0, 7, 3, 0, 0]), (2, 3, 5, [0, 0, 0, 3, 7]), (2, 4, 5, [7, 0, 0, 0, 3]),
    ];
    let mut actual_cards: Vec<(u8, u8, u8, [u8; 5])> = CARD_CATALOG
        .iter()
        .map(|c| (c.tier, c.bonus, c.points, c.cost))
        .collect();
    official_cards.sort();
    actual_cards.sort();
    assert_eq!(actual_cards, official_cards, "90-card catalog does not match Space Cowboys official deck");

    let mut official_nobles: Vec<[u8; 5]> = vec![
        [4, 0, 4, 0, 0], [4, 0, 0, 0, 4], [0, 4, 4, 0, 0], [0, 0, 0, 4, 4], [0, 4, 0, 4, 0],
        [3, 0, 0, 3, 3], [0, 3, 3, 3, 0], [3, 0, 3, 0, 3], [3, 3, 3, 0, 0], [0, 3, 0, 3, 3],
    ];
    let mut actual_nobles: Vec<[u8; 5]> = NOBLE_CATALOG.iter().map(|n| n.cost).collect();
    official_nobles.sort();
    actual_nobles.sort();
    assert_eq!(actual_nobles, official_nobles, "10-noble catalog does not match Space Cowboys official nobles");

    // Verify 2p, 3p, 4p initial setup
    let mut rng = Rng::from_seed(777);
    for (pc, expected_gems, expected_nobles) in [(2u8, 4u8, 3u8), (3, 5, 4), (4, 7, 5)] {
        let st = GameState::new(pc, &mut rng);
        assert_eq!(st.bank, [expected_gems, expected_gems, expected_gems, expected_gems, expected_gems, 5]);
        assert_eq!(st.noble_count, expected_nobles);
        assert_eq!(st.decks[0].len, 36);
        assert_eq!(st.decks[1].len, 26);
        assert_eq!(st.decks[2].len, 16);
    }
}

#[test]
fn test_120_color_permutation_equivariance() {
    let mut rng = Rng::from_seed(2026);
    let mut tested_states = 0usize;

    for pc in [2u8, 3, 4] {
        let mut st = GameState::new(pc, &mut rng);
        for _step in 0..65 {
            if st.done {
                break;
            }
            let mut mask = [0u8; ACTION_SIZE];
            let legal_cnt = st.legal_mask(&mut mask);
            assert!(legal_cnt > 0);

            let mut obs = vec![0.0f32; OBS_TOKENS * OBS_DIM];
            let mut tm = [0.0f32; OBS_TOKENS];
            encode_state(&st, &mut obs, &mut tm);

            // Pick a legal action
            let pick = rng.gen_usize(legal_cnt);
            let mut act = 0usize;
            let mut seen = 0usize;
            for a in 0..ACTION_SIZE {
                if mask[a] == 1 {
                    if seen == pick {
                        act = a;
                        break;
                    }
                    seen += 1;
                }
            }

            let mut next_st = st;
            next_st.step(act);

            // Verify ALL 120 permutations on selected states
            if _step % 11 == 0 {
                for p in 0..NUM_PERMS {
                    let st_p = st.permute(p);
                    let mut mask_p = [0u8; ACTION_SIZE];
                    st_p.legal_mask(&mut mask_p);
                    let expected_mask_p = permute_legal_mask(&mask, p);
                    assert_eq!(mask_p, expected_mask_p, "legal mask mismatch at perm {p}");

                    let mut obs_p = vec![0.0f32; OBS_TOKENS * OBS_DIM];
                    let mut tm_p = [0.0f32; OBS_TOKENS];
                    encode_state(&st_p, &mut obs_p, &mut tm_p);
                    assert_eq!(tm_p, tm);

                    let mut expected_obs_p = obs.clone();
                    permute_obs_in_place(&mut expected_obs_p, p);
                    assert_eq!(obs_p, expected_obs_p, "obs tensor mismatch at perm {p}");

                    let act_p = ACTION_PERM_120[p][act] as usize;
                    let mut step_of_perm = st_p;
                    step_of_perm.step(act_p);
                    let perm_of_step = next_st.permute(p);
                    assert_eq!(step_of_perm, perm_of_step, "step(perm(s), perm(a)) != perm(step(s, a)) at perm {p}");
                }
                tested_states += 1;
            }

            st = next_st;
        }
    }
    assert!(tested_states >= 12);
}

#[test]
fn test_privacy_sanitization_and_determinization() {
    let mut rng = Rng::from_seed(999);
    let mut st = GameState::new(4, &mut rng);

    // Seat 0 blind reserves a tier 2 card; seat 1 blind reserves a tier 1 card
    st.step(26); // seat 0 blind reserve tier 2
    st.step(25); // seat 1 blind reserve tier 1

    // Now it's seat 2's turn: seat 2 must NOT see seat 0 or seat 1's blind reserve card contents,
    // nor any deck card contents!
    let mut obs1 = vec![0.0f32; OBS_TOKENS * OBS_DIM];
    let mut tm1 = [0.0f32; OBS_TOKENS];
    encode_state(&st, &mut obs1, &mut tm1);

    // Tamper with hidden fields (decks & opponent blind reserve faces)
    let mut tampered = st;
    tampered.players[0].reserve[0].cost = [9, 9, 9, 9, 9];
    tampered.players[0].reserve[0].points = 99;
    tampered.players[0].reserve[0].bonus = 4;
    tampered.players[1].reserve[0].cost = [8, 8, 8, 8, 8];
    tampered.players[1].reserve[0].points = 55;
    tampered.decks[0].cards.reverse();

    let mut obs2 = vec![0.0f32; OBS_TOKENS * OBS_DIM];
    let mut tm2 = [0.0f32; OBS_TOKENS];
    encode_state(&tampered, &mut obs2, &mut tm2);
    assert_eq!(obs1, obs2, "encoder leaked hidden deck or opponent blind reserve info!");
    assert_eq!(tm1, tm2);

    // Verify viewer CAN see their own blind reserve card when it's their turn
    st.turn = 0;
    let mut obs_s0_a = vec![0.0f32; OBS_TOKENS * OBS_DIM];
    let mut tm_s0 = [0.0f32; OBS_TOKENS];
    encode_state(&st, &mut obs_s0_a, &mut tm_s0);
    assert_eq!(obs_s0_a[22 * OBS_DIM + 29], 1.0); // is_self_blind = 1
    assert_eq!(obs_s0_a[22 * OBS_DIM + 24], 0.0); // is_blind_hidden = 0

    // Determinize from seat 2's view: preserves deck lengths and no duplicate cards
    let det = st.determinize(2, &mut rng);
    assert_eq!(det.decks[0].len, st.decks[0].len);
    assert_eq!(det.decks[1].len, st.decks[1].len);
    assert_eq!(det.decks[2].len, st.decks[2].len);
    assert!(det.players[0].reserve[0].blind);
    assert!(det.players[1].reserve[0].blind);
}

#[test]
fn test_over_ten_return_including_gold_and_multi_noble_goal() {
    let mut rng = Rng::from_seed(55);
    let mut st = GameState::new(4, &mut rng);

    // Give seat 0 9 chips (including 1 gold) and take 3 distinct gems -> 12 chips -> Phase::Return
    st.players[0].chips = [2, 2, 2, 2, 0, 1];
    st.bank = [5, 5, 5, 5, 7, 4];
    st.step(45); // Take3(0, 1, 2) -> total 12 chips
    assert_eq!(st.phase, Phase::Return);
    assert_eq!(st.turn, 0);

    let mut mask = [0u8; ACTION_SIZE];
    st.legal_mask(&mut mask);
    assert_eq!(mask[65], 1, "returning gold must be legal");
    st.step(65); // Return Gold
    assert_eq!(st.phase, Phase::Return);
    st.step(60); // Return color 0 -> 10 chips -> turn advances
    assert_eq!(st.phase, Phase::Act);
    assert_eq!(st.turn, 1);

    // Test multi-noble selection
    let mut st2 = GameState::new(4, &mut rng);
    st2.nobles[0].cost = [2, 0, 0, 0, 0];
    st2.nobles[1].cost = [2, 0, 0, 0, 0];
    st2.players[0].bonus = [1, 0, 0, 0, 0];
    st2.players[0].chips = [7, 0, 0, 0, 0, 0];
    // Put a card with bonus 0 and cost [2, 0, 0, 0, 0] at market[0][0]
    let c0 = st2.market[0][0].as_mut().unwrap();
    c0.bonus = 0;
    c0.cost = [2, 0, 0, 0, 0];
    st2.legal_mask(&mut mask);
    assert_eq!(mask[0], 1);
    st2.step(0); // Buy market[0][0] -> now 2 bonuses -> satisfies 2 nobles -> Phase::Goal
    assert_eq!(st2.phase, Phase::Goal);
    assert_eq!(st2.turn, 0);
    st2.legal_mask(&mut mask);
    assert_eq!(mask[66], 1);
    assert_eq!(mask[67], 1);
    let score_before = st2.players[0].score;
    st2.step(67);
    assert_eq!(st2.players[0].score, score_before + 3);
    assert_eq!(st2.nobles[1].claimed_by, 0);
    assert_eq!(st2.turn, 1);
    assert_eq!(st2.phase, Phase::Act);
}

#[test]
fn test_batched_gumbel_selfplay_and_playout_cap() {
    let cfg = SelfPlayConfig {
        num_envs: 8,
        full_sims: 24,
        fast_sims: 8,
        full_prob: 0.25,
        max_considered: 8,
        c_visit: 50.0,
        c_scale: 1.0,
        gumbel_scale: 1.0,
        temp_threshold_ply: 16,
        high_temp: 1.0,
        low_temp: 0.25,
        prob_2p: 0.2,
        prob_3p: 0.1,
        prob_4p: 0.7,
        seed: 31415,
        encoder_version: 1,
        _pad: [0; 7],
    };
    let mut sp = SelfPlayManager::new(cfg);
    let max_b = 8;
    let mut obs = vec![0.0f32; max_b * OBS_TOKENS * OBS_DIM];
    let mut tm = vec![0.0f32; max_b * OBS_TOKENS];
    let mut lm = vec![0u8; max_b * ACTION_SIZE];
    let mut logits = vec![0.0f32; max_b * ACTION_SIZE];
    let mut vals = vec![0.0f32; max_b * 4];

    let mut iters = 0usize;
    while sp.stats().games_finished < 12 && iters < 20_000 {
        let n = sp.collect_leaves(&mut obs, &mut tm, &mut lm, max_b);
        if n == 0 {
            break;
        }
        // Dummy uniform policy logits + uniform values
        for i in 0..n {
            for a in 0..ACTION_SIZE {
                logits[i * ACTION_SIZE + a] = if lm[i * ACTION_SIZE + a] == 1 { 0.0 } else { -1e9 };
            }
            vals[i * 4..i * 4 + 4].copy_from_slice(&[0.25, 0.25, 0.25, 0.25]);
        }
        sp.apply_evals(&logits[..n * ACTION_SIZE], &vals[..n * 4], n)
            .unwrap();
        iters += 1;
    }

    let stats = sp.stats();
    assert!(stats.games_finished >= 12, "expected >=12 finished games, got {}", stats.games_finished);
    let pending = sp.pending_samples();
    assert!(pending > 100);

    let mut s_obs = vec![0.0f32; 64 * OBS_TOKENS * OBS_DIM];
    let mut s_tm = vec![0.0f32; 64 * OBS_TOKENS];
    let mut s_lm = vec![0u8; 64 * ACTION_SIZE];
    let mut s_pol = vec![0.0f32; 64 * ACTION_SIZE];
    let mut s_meta = vec![SampleMeta::default(); 64];
    let popped = sp.pop_samples(&mut s_obs, &mut s_tm, &mut s_lm, &mut s_pol, &mut s_meta, 64);
    assert_eq!(popped, 64);

    for i in 0..popped {
        let p_sum: f32 = s_pol[i * ACTION_SIZE..(i + 1) * ACTION_SIZE].iter().sum();
        assert!((p_sum - 1.0).abs() < 1e-4, "policy sum = {p_sum}");
        let w_sum: f32 = s_meta[i].winners_dist.iter().sum();
        assert!((w_sum - 1.0).abs() < 1e-4, "winners_dist sum = {w_sum}");
        assert!(s_meta[i].turns_left >= 0.0);
        for d in s_meta[i].score_diff {
            assert!(d <= 0.0);
        }
    }
}

#[test]
fn test_three_examiner_bots_and_thousand_game_benchmark() {
    // 1. Validate 2p, 3p, 4p all finish cleanly with all 3 examiner bots
    for pc in [2u8, 3, 4] {
        let sum = run_pure_bot_arena(
            pc,
            [
                BotKind::BigCardRush,
                BotKind::HateDraft,
                BotKind::StrongRule,
                BotKind::BigCardRush,
            ],
            60,
            100 + pc as u64,
            true,
        );
        assert_eq!(sum.games_completed, 60);
        let avg_rounds = sum.total_rounds_sum / (sum.games_completed as f64);
        assert!(avg_rounds > 12.0 && avg_rounds < 45.0, "pc={pc} avg_rounds={avg_rounds}");
    }

    // 2. 1,000-game 4p benchmark: BigCardRush vs StrongRule vs HateDraft
    let t0 = Instant::now();
    let summary = run_pure_bot_arena(
        4,
        [
            BotKind::BigCardRush,
            BotKind::HateDraft,
            BotKind::StrongRule,
            BotKind::StrongRule,
        ],
        1000,
        20261218,
        true,
    );
    let elapsed = t0.elapsed().as_secs_f64();
    assert_eq!(summary.games_completed, 1000);

    let rush = summary.seats[0];
    let hate = summary.seats[1];
    let rule = summary.seats[2];
    let rush_t23_ratio = (rush.tier2_buys + rush.tier3_buys) as f64
        / (rush.tier1_buys + rush.tier2_buys + rush.tier3_buys).max(1) as f64;
    let rule_t23_ratio = (rule.tier2_buys + rule.tier3_buys) as f64
        / (rule.tier1_buys + rule.tier2_buys + rule.tier3_buys).max(1) as f64;

    let total_actions: u64 = summary.seats.iter().map(|s| s.total_actions).sum();
    let avg_rounds = summary.total_rounds_sum / 1000.0;

    println!(
        "[1000-game 4p benchmark] elapsed={:.3}s ({:.0} games/s, {:.0} steps/s), avg_rounds={:.2}",
        elapsed,
        1000.0 / elapsed,
        total_actions as f64 / elapsed,
        avg_rounds
    );
    println!(
        "  BigCardRush: win={:.1}% avg_score={:.2} T1/T2/T3={}/{}/{} (T2+3 ratio={:.1}%) res={}",
        rush.wins / 10.0,
        rush.total_score / 1000.0,
        rush.tier1_buys,
        rush.tier2_buys,
        rush.tier3_buys,
        rush_t23_ratio * 100.0,
        rush.reserves
    );
    println!(
        "  HateDraft:   win={:.1}% avg_score={:.2} T1/T2/T3={}/{}/{} res={}",
        hate.wins / 10.0,
        hate.total_score / 1000.0,
        hate.tier1_buys,
        hate.tier2_buys,
        hate.tier3_buys,
        hate.reserves
    );
    println!(
        "  StrongRule:  win={:.1}% avg_score={:.2} T1/T2/T3={}/{}/{} (T2+3 ratio={:.1}%) res={}",
        rule.wins / 10.0,
        rule.total_score / 1000.0,
        rule.tier1_buys,
        rule.tier2_buys,
        rule.tier3_buys,
        rule_t23_ratio * 100.0,
        rule.reserves
    );

    assert!(
        rush_t23_ratio > rule_t23_ratio,
        "BigCardRush should buy higher Tier 2/3 ratio ({:.3}) than StrongRule ({:.3})",
        rush_t23_ratio,
        rule_t23_ratio
    );
    assert!(rush.wins > 100.0 && hate.wins > 100.0 && rule.wins > 100.0);

    // Also measure 1x BigCardRush vs 3x StrongRule & 4x BigCardRush avg rounds
    let rush_vs_rule = run_pure_bot_arena(
        4,
        [
            BotKind::BigCardRush,
            BotKind::StrongRule,
            BotKind::StrongRule,
            BotKind::StrongRule,
        ],
        400,
        88888,
        true,
    );
    let rvr_rounds = rush_vs_rule.total_rounds_sum / 400.0;
    println!(
        "  1x BigCardRush vs 3x StrongRule: rush_win={:.1}% avg_rounds={:.2}",
        rush_vs_rule.seats[0].wins / 4.0,
        rvr_rounds
    );

    let rush4 = run_pure_bot_arena(
        4,
        [
            BotKind::BigCardRush,
            BotKind::BigCardRush,
            BotKind::BigCardRush,
            BotKind::BigCardRush,
        ],
        400,
        99999,
        false,
    );
    let rush4_rounds = rush4.total_rounds_sum / 400.0;
    println!("  4x BigCardRush avg_rounds={:.2}", rush4_rounds);
    assert!(rvr_rounds < 28.0, "1x BigCardRush vs 3x StrongRule too slow: {rvr_rounds}");
    assert!(rush4_rounds < 32.0, "4x BigCardRush too slow: {rush4_rounds}");
}

#[test]
fn test_c_abi_and_arena_external_model_calib() {
    unsafe {
        assert_eq!(splendor_abi_version(), 2);
        let mut consts = SplendorConstants {
            abi_version: 0,
            obs_tokens: 0,
            obs_dim: 0,
            action_size: 0,
            num_perms: 0,
            max_players: 0,
        };
        splendor_get_constants(&mut consts);
        assert_eq!(consts.obs_tokens, 34);
        assert_eq!(consts.obs_dim, 32);
        assert_eq!(consts.action_size, 72);
        assert_eq!(consts.num_perms, 120);
        assert_eq!(consts.max_players, 4);

        let mut perm_table = vec![0u8; 120 * 72];
        splendor_get_action_perm_table(perm_table.as_mut_ptr());
        assert_eq!(perm_table[0..72], (0..72u8).collect::<Vec<u8>>()[..]);

        // Test Arena C-ABI with 1 ExternalModel vs 3 Examiners
        let cfg = ArenaConfig {
            player_count: 4,
            seat_kinds: [0, 1, 2, 3],
            rotate_seats: 1,
            record_calib: 1,
            num_games: 8,
            max_parallel: 4,
            model_sims: 8,
            max_considered: 8,
            c_visit: 50.0,
            c_scale: 1.0,
            gumbel_scale: 0.0,
            seed: 4242,
            encoder_version: ENCODER_VERSION_V15,
            _pad: [0; 7],
        };
        let arena = splendor_arena_create(&cfg);
        assert!(!arena.is_null());

        let mut obs = vec![0.0f32; 4 * OBS_TOKENS * OBS_DIM];
        let mut tm = vec![0.0f32; 4 * OBS_TOKENS];
        let mut lm = vec![0u8; 4 * ACTION_SIZE];
        let mut logits = vec![0.0f32; 4 * ACTION_SIZE];
        let vals = vec![0.25f32; 4 * 4];

        while splendor_arena_is_done(arena) == 0 {
            let n = splendor_arena_collect_leaves(
                arena,
                obs.as_mut_ptr(),
                tm.as_mut_ptr(),
                lm.as_mut_ptr(),
                4,
            );
            if n == 0 {
                continue;
            }
            for i in 0..n {
                for a in 0..ACTION_SIZE {
                    logits[i * ACTION_SIZE + a] = if lm[i * ACTION_SIZE + a] == 1 { 0.0 } else { -1e9 };
                }
            }
            let rc = splendor_arena_apply_evals(arena, logits.as_ptr(), vals.as_ptr(), n);
            assert_eq!(rc, 0);
        }

        let mut sum = ArenaSummary::default();
        splendor_arena_get_summary(arena, &mut sum);
        assert_eq!(sum.games_completed, 8);

        let mut calib = vec![CalibSample::default(); 512];
        let nc = splendor_arena_pop_calib(arena, calib.as_mut_ptr(), 512);
        assert!(nc > 0);
        splendor_arena_free(arena);

        // Test SelfPlay C-ABI create/collect/apply/stats/free
        let sp_cfg = SelfPlayConfig {
            num_envs: 2,
            full_sims: 8,
            fast_sims: 4,
            ..SelfPlayConfig::default()
        };
        let sp = splendor_selfplay_create(&sp_cfg);
        let mut env_ids = vec![0u32; 2];
        let mut root_seats = vec![255u8; 2];
        let n = splendor_selfplay_collect_leaves_ex(
            sp,
            obs.as_mut_ptr(),
            tm.as_mut_ptr(),
            lm.as_mut_ptr(),
            env_ids.as_mut_ptr(),
            root_seats.as_mut_ptr(),
            2,
        );
        assert!(n > 0);
        assert!(root_seats[..n].iter().all(|&s| s < 4));
        assert_eq!(splendor_selfplay_apply_evals(sp, logits.as_ptr(), vals.as_ptr(), n), 0);
        let mut sp_stats = SelfPlayStats::default();
        splendor_selfplay_stats(sp, &mut sp_stats);
        assert_eq!(sp_stats.total_leaves_evaluated, n as u64);
        splendor_selfplay_free(sp);

        // Test Arena _ex role reporting with 4 external seats
        let arena_ex_cfg = ArenaConfig {
            player_count: 4,
            seat_kinds: [0, 0, 0, 0],
            rotate_seats: 1,
            record_calib: 0,
            num_games: 2,
            max_parallel: 2,
            model_sims: 4,
            max_considered: 4,
            ..ArenaConfig::default()
        };
        let arena_ex = splendor_arena_create(&arena_ex_cfg);
        let mut roles = vec![255u8; 2];
        let na = splendor_arena_collect_leaves_ex(
            arena_ex,
            obs.as_mut_ptr(),
            tm.as_mut_ptr(),
            lm.as_mut_ptr(),
            roles.as_mut_ptr(),
            2,
        );
        assert!(na > 0);
        assert!(roles[..na].iter().all(|&r| r < 4));
        splendor_arena_free(arena_ex);

        // Test splendor_bench_bots C-ABI
        let kinds = [1u8, 2, 3, 3];
        let mut bench_sum = ArenaSummary::default();
        let rc = splendor_bench_bots(4, kinds.as_ptr(), 20, 77, 1, &mut bench_sum);
        assert_eq!(rc, 0);
        assert_eq!(bench_sum.games_completed, 20);
    }
}

#[test]
fn test_safety_max_rounds_equal_turns() {
    let mut rng = Rng::from_seed(13579);
    for pc in [2u8, 3, 4] {
        let mut st = GameState::new(pc, &mut rng);
        st.round = SAFETY_MAX_ROUNDS - 1;
        let mut seat_actions = vec![0usize; pc as usize];

        // Step cleanly across round 199 and round 200 using non-ending Take1 actions
        // (keeping chips <= 10 and bank[0] replenished so nobody passes or reaches 15 pts).
        while !st.done {
            let seat = st.turn as usize;
            st.bank[0] = 4;
            st.players[seat].chips = [0; 6];
            seat_actions[seat] += 1;
            st.step(30); // Take1(Red)
            if st.round == SAFETY_MAX_ROUNDS && seat < (pc as usize - 1) {
                assert!(
                    !st.done,
                    "pc={pc} truncated prematurely at seat {seat} before completing round {}",
                    SAFETY_MAX_ROUNDS
                );
            }
        }

        assert_eq!(st.round, SAFETY_MAX_ROUNDS);
        assert_eq!(st.turn, pc - 1);
        for s in 0..(pc as usize) {
            assert_eq!(
                seat_actions[s], 2,
                "pc={pc} seat {s} action count mismatch: {:?}",
                seat_actions
            );
        }
    }
}

#[test]
fn test_pass_still_checks_and_claims_nobles() {
    let mut rng = Rng::from_seed(24680);

    // Case 1: 1 eligible noble when passing -> auto-claimed at end of Pass turn
    let mut st = GameState::new(2, &mut rng);
    st.bank = [0; 6];
    for t in 0..3 {
        st.decks[t].len = 0;
        for s in 0..4 {
            st.market[t][s] = None;
        }
    }
    st.nobles[0].cost = [2, 0, 0, 0, 0];
    st.nobles[0].claimed_by = -1;
    for ni in 1..(st.noble_count as usize) {
        st.nobles[ni].cost = [9, 9, 9, 9, 9];
    }
    st.players[0].bonus = [2, 0, 0, 0, 0];

    let mut mask = [0u8; ACTION_SIZE];
    let cnt = st.legal_mask(&mut mask);
    assert_eq!(cnt, 1);
    assert_eq!(mask[71], 1);

    let outcome = st.step(71);
    assert!(outcome.claimed_noble, "Pass must check and claim eligible noble");
    assert_eq!(st.nobles[0].claimed_by, 0);
    assert_eq!(st.players[0].score, 3);
    assert_eq!(st.players[0].honors_count, 1);
    assert_eq!(st.passes, 1);
    assert_eq!(st.turn, 1);
    assert_eq!(st.phase, Phase::Act);

    // Case 2: 2 eligible nobles when passing -> enters Phase::Goal on same seat
    let mut st2 = GameState::new(2, &mut rng);
    st2.bank = [0; 6];
    for t in 0..3 {
        st2.decks[t].len = 0;
        for s in 0..4 {
            st2.market[t][s] = None;
        }
    }
    st2.nobles[0].cost = [2, 0, 0, 0, 0];
    st2.nobles[1].cost = [2, 0, 0, 0, 0];
    for ni in 2..(st2.noble_count as usize) {
        st2.nobles[ni].cost = [9, 9, 9, 9, 9];
    }
    st2.players[0].bonus = [2, 0, 0, 0, 0];

    let outcome2 = st2.step(71);
    assert!(!outcome2.claimed_noble);
    assert_eq!(st2.phase, Phase::Goal);
    assert_eq!(st2.turn, 0);
    assert_eq!(st2.passes, 1);
    let outcome_goal = st2.step(67);
    assert!(outcome_goal.claimed_noble);
    assert_eq!(st2.nobles[1].claimed_by, 0);
    assert_eq!(st2.players[0].score, 3);
    assert_eq!(st2.turn, 1);
    assert_eq!(st2.phase, Phase::Act);
}

#[test]
fn test_single_legal_action_mcts_root_evaluated_flag() {
    let mut rng = Rng::from_seed(54321);
    let mut st = GameState::new(2, &mut rng);
    st.phase = Phase::Return;
    st.turn = 0;
    st.players[0].chips = [11, 0, 0, 0, 0, 0];

    let params = MctsParams {
        num_sims: 8,
        max_considered: 4,
        c_visit: 50.0,
        c_scale: 1.0,
        gumbel_scale: 0.0,
        encoder_version: 1,
    };
    let mut mcts = MctsSearch::new();
    mcts.reset(st, params);
    assert_eq!(mcts.step_if_ready(), SearchStep::Done(60));
    assert!(!mcts.was_root_evaluated());

    // Multi-action root evaluates root via NN and sets was_root_evaluated() = true
    let st_multi = GameState::new(2, &mut rng);
    mcts.reset(st_multi, params);
    assert_eq!(mcts.step_if_ready(), SearchStep::NeedLeaf);
    let mut mask = [0u8; ACTION_SIZE];
    st_multi.legal_mask(&mut mask);
    let logits: Vec<f32> = mask.iter().map(|&m| if m == 1 { 0.0 } else { -1e9 }).collect();
    let vals = [0.7f32, 0.3, 0.0, 0.0];
    let _ = mcts.apply_eval(&logits, &vals, &mut rng);
    assert!(mcts.was_root_evaluated());
    assert!((mcts.root_value_rel()[0] - 0.7).abs() < 1e-6);
}

#[test]
fn test_v15_120_color_permutation_equivariance() {
    let mut rng = Rng::from_seed(202615);
    let mut tested_states = 0usize;

    for pc in [2u8, 3, 4] {
        let mut st = GameState::new(pc, &mut rng);
        for step in 0..65 {
            if st.done {
                break;
            }
            let mut mask = [0u8; ACTION_SIZE];
            let legal_cnt = st.legal_mask(&mut mask);
            assert!(legal_cnt > 0);

            let mut obs = vec![0.0f32; OBS_TOKENS * OBS_DIM];
            let mut tm = [0.0f32; OBS_TOKENS];
            encode_state_v(&st, &mut obs, &mut tm, ENCODER_VERSION_V15);

            // Check v15 Global [22..32] is actually populated and bounded in [0, 1]
            for j in 22..32 {
                assert!(
                    (0.0..=1.0).contains(&obs[j]),
                    "v15 global[{j}] out of bounds: {}",
                    obs[j]
                );
            }

            let pick = rng.gen_usize(legal_cnt);
            let mut act = 0usize;
            let mut seen = 0usize;
            for a in 0..ACTION_SIZE {
                if mask[a] == 1 {
                    if seen == pick {
                        act = a;
                        break;
                    }
                    seen += 1;
                }
            }

            let mut next_st = st;
            next_st.step(act);

            if step % 11 == 0 {
                for p in 0..NUM_PERMS {
                    let st_p = st.permute(p);
                    let mut obs_p = vec![0.0f32; OBS_TOKENS * OBS_DIM];
                    let mut tm_p = [0.0f32; OBS_TOKENS];
                    encode_state_v(&st_p, &mut obs_p, &mut tm_p, ENCODER_VERSION_V15);
                    assert_eq!(tm_p, tm);

                    let mut expected_obs_p = obs.clone();
                    permute_obs_in_place(&mut expected_obs_p, p);
                    assert_eq!(obs_p, expected_obs_p, "v15 obs mismatch at perm {p}");

                    let act_p = ACTION_PERM_120[p][act] as usize;
                    let mut step_of_perm = st_p;
                    step_of_perm.step(act_p);
                    let perm_of_step = next_st.permute(p);
                    assert_eq!(step_of_perm, perm_of_step, "v15 step equivariance failed at perm {p}");
                }
                tested_states += 1;
            }
            st = next_st;
        }
    }
    assert!(tested_states >= 12);
}

#[test]
fn test_v15_privacy_zero_leakage() {
    let mut rng = Rng::from_seed(99915);
    let mut st = GameState::new(4, &mut rng);

    // Seat 0 blind reserves T3, Seat 1 blind reserves T2, Seat 2 takes 3 gems
    st.step(26);
    st.step(25);
    assert_eq!(st.turn, 2);
    // Verify last public action summaries recorded without leaking blind card face
    assert_eq!(st.players[0].last_action_kind, 3);
    assert_eq!(st.players[0].last_take_vec, [0; 5]);
    assert_eq!(st.players[1].last_action_kind, 3);

    let mut obs1 = vec![0.0f32; OBS_TOKENS * OBS_DIM];
    let mut tm1 = [0.0f32; OBS_TOKENS];
    encode_state_v(&st, &mut obs1, &mut tm1, ENCODER_VERSION_V15);

    // Tamper with hidden deck orders and opponent blind reserve faces + IDs
    let mut tampered = st;
    tampered.players[0].reserve[0].id = 89;
    tampered.players[0].reserve[0].cost = [9, 9, 9, 9, 9];
    tampered.players[0].reserve[0].points = 99;
    tampered.players[0].reserve[0].bonus = 4;
    tampered.players[1].reserve[0].id = 69;
    tampered.players[1].reserve[0].cost = [8, 8, 8, 8, 8];
    tampered.players[1].reserve[0].points = 55;
    tampered.players[1].reserve[0].bonus = 3;
    tampered.decks[0].cards.reverse();
    tampered.decks[1].cards.reverse();
    tampered.decks[2].cards.reverse();

    let mut obs2 = vec![0.0f32; OBS_TOKENS * OBS_DIM];
    let mut tm2 = [0.0f32; OBS_TOKENS];
    encode_state_v(&tampered, &mut obs2, &mut tm2, ENCODER_VERSION_V15);
    assert_eq!(obs1, obs2, "v15 encoder leaked hidden deck or opponent blind reserve!");
    assert_eq!(tm1, tm2);

    // Also verify Global [22..32] is invariant to moving cards between deck & opponent blind reserve
    // of the same tier (because neither is in seen_mask!).
    let mut obs3 = vec![0.0f32; OBS_TOKENS * OBS_DIM];
    let mut tm3 = [0.0f32; OBS_TOKENS];
    let mut swapped = st;
    let c_res = swapped.players[0].reserve[0];
    let c_deck = swapped.decks[2].cards[0];
    swapped.players[0].reserve[0] = c_deck;
    swapped.players[0].reserve[0].blind = true;
    swapped.decks[2].cards[0] = c_res;
    encode_state_v(&swapped, &mut obs3, &mut tm3, ENCODER_VERSION_V15);
    assert_eq!(obs1, obs3, "v15 residual deck stats leaked opponent blind reserve identity!");
}

#[test]
fn test_new_examiner_bots_minimalist_and_color_lock() {
    for pc in [2u8, 3, 4] {
        let sum = run_pure_bot_arena(
            pc,
            [
                BotKind::MinimalistRush,
                BotKind::ColorLock,
                BotKind::StrongRule,
                BotKind::HateDraft,
            ],
            80,
            20260 + pc as u64,
            true,
        );
        assert_eq!(sum.games_completed, 80);
        let avg_rounds = sum.total_rounds_sum / (sum.games_completed as f64);
        assert!(avg_rounds > 10.0 && avg_rounds < 45.0, "pc={pc} avg_rounds={avg_rounds}");
    }

    // MinimalistRush should buy significantly fewer T1 cards than StrongRule
    let bench = run_pure_bot_arena(
        4,
        [
            BotKind::MinimalistRush,
            BotKind::ColorLock,
            BotKind::StrongRule,
            BotKind::BigCardRush,
        ],
        200,
        777888,
        true,
    );
    assert_eq!(bench.games_completed, 200);
    let min_b = bench.seats[0];
    let lock_b = bench.seats[1];
    let str_b = bench.seats[2];
    let min_t23 = (min_b.tier2_buys + min_b.tier3_buys) as f64
        / (min_b.tier1_buys + min_b.tier2_buys + min_b.tier3_buys).max(1) as f64;
    let str_t23 = (str_b.tier2_buys + str_b.tier3_buys) as f64
        / (str_b.tier1_buys + str_b.tier2_buys + str_b.tier3_buys).max(1) as f64;
    assert!(
        min_t23 > str_t23,
        "MinimalistRush T2+T3 ratio ({min_t23:.3}) should exceed StrongRule ({str_t23:.3})"
    );
    assert!(lock_b.wins > 0.0 && min_b.wins > 0.0);
}

#[test]
fn test_root_mcts_win_probs_normalization() {
    let cfg = SelfPlayConfig {
        num_envs: 8,
        full_sims: 24,
        fast_sims: 8,
        full_prob: 0.5,
        max_considered: 8,
        c_visit: 50.0,
        c_scale: 0.5,
        gumbel_scale: 1.0,
        temp_threshold_ply: 16,
        high_temp: 1.0,
        low_temp: 0.25,
        prob_2p: 0.3,
        prob_3p: 0.2,
        prob_4p: 0.5,
        seed: 424215,
        encoder_version: ENCODER_VERSION_V15,
        _pad: [0; 7],
    };
    let mut sp = SelfPlayManager::new(cfg);
    let max_b = 8;
    let mut obs = vec![0.0f32; max_b * OBS_TOKENS * OBS_DIM];
    let mut tm = vec![0.0f32; max_b * OBS_TOKENS];
    let mut lm = vec![0u8; max_b * ACTION_SIZE];
    let mut logits = vec![0.0f32; max_b * ACTION_SIZE];
    let mut vals = vec![0.0f32; max_b * 4];

    let mut iters = 0usize;
    while sp.stats().games_finished < 12 && iters < 20_000 {
        let n = sp.collect_leaves(&mut obs, &mut tm, &mut lm, max_b);
        if n == 0 {
            break;
        }
        for i in 0..n {
            let pc = (0..3)
                .position(|k| obs[i * OBS_TOKENS * OBS_DIM + 9 + k] > 0.5)
                .unwrap_or(2)
                + 2;
            for a in 0..ACTION_SIZE {
                logits[i * ACTION_SIZE + a] = if lm[i * ACTION_SIZE + a] == 1 { 0.0 } else { -1e9 };
            }
            let u = 1.0 / (pc as f32);
            for s in 0..4 {
                vals[i * 4 + s] = if s < pc { u } else { 0.0 };
            }
        }
        sp.apply_evals(&logits[..n * ACTION_SIZE], &vals[..n * 4], n)
            .unwrap();
        iters += 1;
    }

    assert!(sp.stats().games_finished >= 12);
    let mut s_obs = vec![0.0f32; 64 * OBS_TOKENS * OBS_DIM];
    let mut s_tm = vec![0.0f32; 64 * OBS_TOKENS];
    let mut s_lm = vec![0u8; 64 * ACTION_SIZE];
    let mut s_pol = vec![0.0f32; 64 * ACTION_SIZE];
    let mut s_meta = vec![SampleMeta::default(); 64];
    let popped = sp.pop_samples(&mut s_obs, &mut s_tm, &mut s_lm, &mut s_pol, &mut s_meta, 64);
    assert_eq!(popped, 64);
    for i in 0..popped {
        let pc = s_meta[i].player_count as usize;
        let mp = s_meta[i].root_mcts_win_probs;
        let mp_sum: f32 = mp.iter().sum();
        assert!((mp_sum - 1.0).abs() < 1e-4, "root_mcts_win_probs sum = {mp_sum}");
        for s in 0..4 {
            assert!(mp[s] >= 0.0);
            if s >= pc {
                assert_eq!(mp[s], 0.0);
            }
        }
    }
}

#[test]
fn test_custom_state_encoder_validation() {
    let inp = CustomStateInput {
        player_count: 2,
        turn: 0,
        phase: 0,
        endgame_triggered: 0,
        round: 5,
        encoder_version: ENCODER_VERSION_V15,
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
    let mut obs = vec![0.0f32; OBS_TOKENS * OBS_DIM];
    let mut tm = vec![0.0f32; OBS_TOKENS];
    let mut lm = vec![0u8; ACTION_SIZE];
    let rc = unsafe {
        splendor_encode_custom_state(&inp, obs.as_mut_ptr(), tm.as_mut_ptr(), lm.as_mut_ptr())
    };
    assert_eq!(rc, 0);
    assert!(lm.iter().any(|&x| x == 1));
    assert!(obs[31] > 0.0); // v15 residual total fraction populated

    // Duplicate market card should fail validation (-8)
    let mut bad_dup = inp;
    bad_dup.market_ids[1] = 0;
    assert_eq!(
        unsafe { splendor_encode_custom_state(&bad_dup, obs.as_mut_ptr(), tm.as_mut_ptr(), lm.as_mut_ptr()) },
        -8
    );

    // Non-conserved deck_lens (40/30/20 mismatch) must fail (-28)
    let mut bad_deck = inp;
    bad_deck.deck_lens[0] = 35;
    assert_eq!(
        unsafe { splendor_encode_custom_state(&bad_deck, obs.as_mut_ptr(), tm.as_mut_ptr(), lm.as_mut_ptr()) },
        -28
    );

    // Valid player with 1 bought card (id=35: T0 1pt bonus=0) + 1 claimed noble -> score=4
    let mut with_bought = inp;
    with_bought.deck_lens[0] = 35;
    with_bought.noble_claimed[0] = 0;
    with_bought.players_bought_mask_lo[0] = 1u64 << 35;
    with_bought.players_bought[0] = 1;
    with_bought.players_bonus[0] = [1, 0, 0, 0, 0];
    with_bought.players_honors[0] = 1;
    with_bought.players_score[0] = 4;
    assert_eq!(
        unsafe { splendor_encode_custom_state(&with_bought, obs.as_mut_ptr(), tm.as_mut_ptr(), lm.as_mut_ptr()) },
        0
    );

    // Out-of-range bit (>= 90) in bought_mask must fail (-22)
    let mut bad_bit = with_bought;
    bad_bit.players_bought_mask_hi[0] |= 1u64 << (90 - 64);
    assert_eq!(
        unsafe { splendor_encode_custom_state(&bad_bit, obs.as_mut_ptr(), tm.as_mut_ptr(), lm.as_mut_ptr()) },
        -22
    );

    // Bought card overlapping market card must fail (-23)
    let mut bad_overlap = inp;
    bad_overlap.players_bought_mask_lo[0] = 1u64 << 0;
    bad_overlap.players_bought[0] = 1;
    assert_eq!(
        unsafe { splendor_encode_custom_state(&bad_overlap, obs.as_mut_ptr(), tm.as_mut_ptr(), lm.as_mut_ptr()) },
        -23
    );

    // Bought count mismatch must fail (-24)
    let mut bad_cnt = with_bought;
    bad_cnt.players_bought[0] = 2;
    assert_eq!(
        unsafe { splendor_encode_custom_state(&bad_cnt, obs.as_mut_ptr(), tm.as_mut_ptr(), lm.as_mut_ptr()) },
        -24
    );

    // Bonus mismatch with bought_mask must fail (-25)
    let mut bad_bonus = with_bought;
    bad_bonus.players_bonus[0] = [0, 1, 0, 0, 0];
    assert_eq!(
        unsafe { splendor_encode_custom_state(&bad_bonus, obs.as_mut_ptr(), tm.as_mut_ptr(), lm.as_mut_ptr()) },
        -25
    );

    // Honors count mismatch with noble_claimed must fail (-26)
    let mut bad_honors = with_bought;
    bad_honors.players_honors[0] = 0;
    assert_eq!(
        unsafe { splendor_encode_custom_state(&bad_honors, obs.as_mut_ptr(), tm.as_mut_ptr(), lm.as_mut_ptr()) },
        -26
    );

    // Score mismatch with bought_mask points + 3*honors must fail (-27)
    let mut bad_score = with_bought;
    bad_score.players_score[0] = 5;
    assert_eq!(
        unsafe { splendor_encode_custom_state(&bad_score, obs.as_mut_ptr(), tm.as_mut_ptr(), lm.as_mut_ptr()) },
        -27
    );
}

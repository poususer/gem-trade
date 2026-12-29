# Splendor AlphaZero Superhuman Trainer — Interface Contract (`training/splendor-az`)

This document defines the exact cross-language contract between the **Rust core simulation / Gumbel MCTS engine** (`training/splendor-az/rust/`) and **Slice 2 (PyTorch GPU trainer)** / **Slice 3 (WASM SIMD deployment)**.

---

## 1. Crate & Build Contract

- **Location**: `training/splendor-az/rust/`
- **Crate name**: `splendor_az` (`crate-type = ["cdylib", "rlib"]`)
- **Dependencies**: Zero external crates (pure Rust `std` only; built-in `SplitMix64` + `Xoshiro256++` PRNG).
- **Build on Google Colab Linux**:
  ```bash
  cd training/splendor-az/rust
  cargo build --release
  # Outputs: target/release/libsplendor_az.so
  ```
- **ABI Version**: `SPLENDOR_ABI_VERSION = 2` (`splendor_abi_version()`).
  - Updated in Wave 3 (`W3-S1`) to add `encoder_version` on `SelfPlayConfig`/`ArenaConfig`, `root_mcts_win_probs` on `SampleMeta`, `MinimalistRush`/`ColorLock` bots, and `splendor_encode_custom_state`.

---

## 2. Official 2–4 Player Rules & 72-Action Space

### 2.1 Setup by `player_count ∈ {2, 3, 4}`
- **Gem bank (colors `0..5`)**: `2p → 4`, `3p → 5`, `4p → 7` per color; Gold (`5`): always `5`.
- **Decks**: Standard 90 cards — Tier 0 (`40`), Tier 1 (`30`), Tier 2 (`20`), identical to `server/game.js` and `server/alphazero/encode.js`.
- **Nobles**: `player_count + 1` nobles (`2p → 3`, `3p → 4`, `4p → 5`) drawn from the standard 10 nobles (each worth `3` points).
- **Phases**:
  - `Act`: main turn action.
  - `Return`: entered whenever `sum(player.chips) > 10` after `Take` / `Reserve` / `BlindReserve`; player returns 1 gem per step (including Gold `5`) until `sum(player.chips) <= 10`.
  - `Goal`: entered if 2+ nobles are simultaneously satisfied at end of turn (`player` picks 1); if exactly 1 noble is satisfied, it is claimed automatically.
- **Endgame**: Checked at the end of a full round (`turn == player_count - 1`) if any player has `score >= 15` or `passes >= player_count` (or safety round cap `round >= 200`). Winner tie-breaker: highest `score`, then fewest `bought` cards; exact ties split `1.0 / num_winners`.

### 2.2 Clean 72-Action Space (`ACTION_SIZE = 72`)

| Index Range | Count | Action | Notes |
| --- | ---: | --- | --- |
| `0..12` | 12 | `BuyMarket(tier * 4 + slot)` | `tier ∈ 0..3`, `slot ∈ 0..4` |
| `12..24` | 12 | `ReserveMarket(tier * 4 + slot)` | Legal if `reserve.len() < 3` (takes Gold if `bank[5] > 0`) |
| `24..27` | 3 | `BlindReserve(tier)` | Legal if `reserve.len() < 3 && !decks[tier].is_empty()` |
| `27..30` | 3 | `BuyReserve(slot)` | `slot ∈ 0..3` of acting player's reserve |
| `30..35` | 5 | `Take1(color)` | Legal only when exactly 1 non-gold color has `bank[c] > 0` |
| `35..45` | 10 | `Take2Distinct(pair_idx)` | Lexicographic `(a < b)` pair; legal only when `avail == 2` |
| `45..55` | 10 | `Take3Distinct(triple_idx)` | Lexicographic `(a < b < c)` triple; legal when `avail >= 3` |
| `55..60` | 5 | `Take2Same(color)` | Legal when `bank[color] >= 4` |
| `60..66` | 6 | `Return1(color)` | `color ∈ 0..6` (includes Gold `5`) during `Phase::Return` |
| `66..71` | 5 | `ClaimNoble(slot)` | `slot ∈ 0..5` in `noble_slots` during `Phase::Goal` |
| `71` | 1 | `Pass` | Legal only when no other action is legal |

**Over-10 Taking**: Fully legal in `Act` phase (`bank` availability permitting), transitioning to `Return` phase so the network naturally learns 8–9 gem wash-color lines.

---

## 3. Entity Observation Tensor (`[34, 32]` `f32`) & Privacy Boundary

Rust exports `OBS_TOKENS = 34`, `OBS_DIM = 32` (`1088` `f32` per state) plus `token_mask: [f32; 34]` (`1.0` active, `0.0` masked).
Slice 2 appends 4 learnable CLS query tokens (`[CLS_GLOBAL, CLS_TEMPO, CLS_POLICY, CLS_VALUE]`) to form 38 tokens.

All values are normalized (roughly `[0, 1]` / `[-1, 1]`). **No `decks` contents and no opponent blind reserve card faces are ever accessed by `encode()`**.

| Token Slots | Entity Type | Active Slice | Field Layout (unused indices up to `31` are `0.0`) |
| --- | --- | --- | --- |
| `0` | Global (`1`) | `0..22` | `[0..5]` `bank[0..5]/7.0`; `[5]` `bank[5]/5.0`; `[6..9]` `deck_len/[40,30,20]`; `[9..12]` `player_count` one-hot `(2p,3p,4p)`; `[12]` `(round-1)/30.0` clamped `[0,1]`; `[13]` `endgame_triggered`; `[14]` `(player_count-1-turn)/3.0`; `[15]` `phase` (`0.0/0.5/1.0`); `[16..21]` `bank[0..5]>=4`; `[21]` `max(0, sum(self.chips)-10)/3.0` |
| `1..13` | Market Cards (`12`) | `0..24` | `[0..5]` `cost/7.0`; `[5..10]` `bonus` one-hot; `[10]` `points/5.0`; `[11..14]` `tier` one-hot; `[14..19]` `shortage(self)/7.0`; `[19]` `deficit(self)/10.0`; `[20]` `can_buy_now`; `[21]` `gold_needed/5.0`; `[22]` `triggers_noble`; `[23]` `reaches_15` |
| `13..18` | Unclaimed Nobles (`5`) | `0..13` | `[0..5]` `cost/4.0`; `[5..10]` `missing_bonus(self)/4.0`; `[10]` `self_dist/9.0`; `[11]` `min_opp_dist/9.0`; `[12]` `1.0` (unclaimed) |
| `18..22` | Players (`4`, rel `self,+1,+2,+3`) | `0..24` | `[0..5]` `chips[0..5]/7.0`; `[5]` `gold/5.0`; `[6..11]` `bonus[0..5]/7.0`; `[11]` `score/15.0`; `[12]` `bought/20.0`; `[13]` `honors/3.0`; `[14]` `(10-sum(chips))/10.0`; `[15]` `max(0,15-score)/15.0`; `[16]` `reserve.len()/3.0`; `[17]` `sum(bonus)/20.0`; `[18]` `sum(chips)/10.0`; `[19]` `is_leader`; `[20..24]` `seat_offset` one-hot |
| `22..34` | Reserves (`4×3=12`, rel `self,+1,+2,+3`) | `0..30` | If visible (`off==0` or `!blind`): `[0..24]` card features & owner arithmetic (`[14..24]` from owner's perspective), `[24]=0.0`; If opponent blind (`off>0 && blind`): `[0..11]=0`, `[11..14]` `tier` one-hot, `[14..24]=0`, `[24]=1.0` (`is_blind_hidden`); Always: `[25..29]` `owner_offset` one-hot, `[29]` `is_self_blind` (`off==0 && blind`) |

### 3.1 `encoder_version = 15` (`v1.5`) Zero-Slot Enrichments

When `encoder_version = 15` (`"1.5"`), the following previously zero-padded slots inside `[34, 32]` are populated (legacy `encoder_version = 1` remains byte-for-byte identical):

| Token Slots | Indices | Layout (`v1.5`) | Equivariance / Privacy |
| --- | --- | --- | --- |
| `0` (Global) | `22..32` | `[22]` T1 remaining `>=1pt` / `5.0`; `[23]` T2 remaining `>=2pt` / `20.0`; `[24]` T3 remaining `>=4pt` / `15.0`; `[25..30]` remaining bonus count per color / `18.0`; `[30]` remaining `>=3pt` / `25.0`; `[31]` total unseen / `90.0` | Inferred strictly from public 90-card catalog minus market, bought, own reserves, and opponents' public reserves (**never reads `state.decks` or opponent blind faces**). `[25..30]` is $S_5$-equivariant. |
| `1..13` (Market) | `25..32` | `[25]` `min_opp_deficit/10.0`; `[26]` `any_opp_can_buy`; `[27]` `any_opp_lethal_15`; `[28]` `any_opp_triggers_noble`; `[29]` `nearest_threat_urgency`; `[30]` `opps_within_2/3.0`; `[31]` `any_opp_1away_lethal_15` | All strictly $S_5$-invariant scalars; slot `[24]` remains `0.0`. |
| `18..22` (Players) | `24..32` | `[24..27]` last public action one-hot (`buy`, `take`, `reserve`); `[27..32]` `last_take_vec[0..5] / 2.0` | Strictly public (never leaks blind card identity); `[27..32]` is $S_5$-equivariant. |

**Pointer Head alignment**:
- Market Buy (`0..12`) & Market Reserve (`12..24`) read Market Card tokens `1..13` directly (slot-equivariant).
- Reserve Buy (`27..30`) reads Self Reserve tokens `22..25` directly.

---

## 4. 120× Color Permutation Equivariance ($S_5$)

- All `5! = 120` permutations of `[0,1,2,3,4]` are ordered lexicographically (`perm_id = 0` is identity).
- Every 5-color feature block in `obs` (`Global[0..5, 16..21]`, `Market[0..5, 5..10, 14..19]`, `Noble[0..5, 5..10]`, `Player[0..5, 6..11]`, `Reserve[0..5, 5..10, 14..19]`) maps identically under `perm[old_c] = new_c`.
- Action permutation table `ACTION_PERM[120][72]` maps `BuyMarket`, `ReserveMarket`, `BlindReserve`, `BuyReserve`, `Return1(5)`, `ClaimNoble`, `Pass` to themselves, and permutes `Take1`, `Take2Distinct`, `Take3Distinct`, `Take2Same`, `Return1(0..4)` consistently.
- Queryable via `splendor_get_action_perm_table` and executable on batches via `splendor_permute_obs_batch`.

---

## 5. C-ABI Contract Summary (`ffi.rs`)

### 5.1 Constants & Metadata
- `splendor_abi_version() -> u32` (`2`)
- `splendor_get_constants(out: *mut SplendorConstants)`
- `splendor_get_action_perm_table(out_120x72: *mut u8)`
- `splendor_permute_obs_batch(obs: *mut f32, count: usize, perm_ids: *const u8)`
- `splendor_encode_custom_state(input: *const CustomStateInput, out_obs, out_token_mask, out_legal_mask) -> i32` (validates custom tactical puzzle states against official catalog & rules, including 90-card per-tier conservation via `players_bought_mask_lo`/`hi`, zero duplicate card IDs, `sum(bonus) == bought == count(bought_mask)`, `bonus == sum(card.bonus)`, `honors_count == claimed_nobles_for_player`, and `score == sum(card.points) + 3 * honors_count`; rejects invalid states with negative error codes `-1..-28`)

### 5.2 Batched Self-Play (`SelfPlayHandle`)
- `splendor_selfplay_create(cfg: *const SelfPlayConfig) -> *mut SelfPlayHandle`
- `splendor_selfplay_free(handle: *mut SelfPlayHandle)`
- `splendor_selfplay_collect_leaves(handle, out_obs, out_token_mask, out_legal_mask, max_batch) -> usize` (and `_collect_leaves_ex` additionally writing `out_env_ids`, `out_root_seats` for PFSP routing)
  - Outputs: `out_obs[B, 34, 32]` (`f32`), `out_token_mask[B, 34]` (`f32`), `out_legal_mask[B, 72]` (`u8`).
- `splendor_selfplay_apply_evals(handle, policy_logits, values, n_leaves) -> i32`
  - Inputs from Python GPU forward: `policy_logits[B, 72]` (`f32`), `values[B, 4]` (`f32`, win probabilities in **relative seat order `[self, +1, +2, +3]`**).
- `splendor_selfplay_pending_samples(handle) -> usize`
- `splendor_selfplay_pop_samples(handle, out_obs, out_token_mask, out_legal_mask, out_policy, out_meta, max_samples) -> usize`
  - `SampleMeta` (76 bytes) includes: `player_count`, `turn_seat`, `is_full_search`, `env_mod12`, `round`, `total_rounds`, `winners_dist[4]` (relative), `score_diff[4]` (relative `final_score - max_score`), `turns_left` (continuous rounds remaining), `final_bought[4]` (relative), `root_mcts_win_probs[4]` (relative normalized MCTS root value distribution for TD/MCTS blending).
- `splendor_selfplay_stats(handle, out_stats: *mut SelfPlayStats)`

### 5.3 Examiner Arena (`ArenaHandle`)
Seat kinds: `0 = ExternalModel`, `1 = BigCardRushBot`, `2 = HateDraftBot`, `3 = StrongRuleBot`, `4 = RandomBot`, `5 = FocusFireBot`, `6 = MinimalistRushBot`, `7 = ColorLockBot`.
- `splendor_arena_create(cfg: *const ArenaConfig) -> *mut ArenaHandle`
- `splendor_arena_free(handle: *mut ArenaHandle)`
- `splendor_arena_collect_leaves(handle, out_obs, out_token_mask, out_legal_mask, max_batch) -> usize` (and `_collect_leaves_ex` additionally writing `out_roles` for multi-checkpoint arena matches)
- `splendor_arena_apply_evals(handle, policy_logits, values, n_leaves) -> i32`
- `splendor_arena_is_done(handle) -> u8`
- `splendor_arena_get_summary(handle, out_summary: *mut ArenaSummary)`
- `splendor_arena_pop_calib(handle, out_calib: *mut CalibSample, max_samples) -> usize`
- `splendor_bench_bots(player_count, seat_kinds, num_games, seed, rotate_seats, out_summary) -> i32`

---

## 6. Weight Export Contract (`export_int8.py`)

`export_int8.py` packages a PyTorch checkpoint into:
- `splendor_az_int8.bin`: per-channel symmetric INT8 for 2D linear weights (`*.weight`) and FP16 for biases / LayerNorms / embeddings, 4-byte aligned.
- `splendor_az_int8.json`: metadata manifest with SHA-256 checksum over the `.bin` payload.
- `splendor_az_int8_golden.json`: golden numerical verification samples (`obs`, `entity_mask`, `legal_mask`, `policy_logits`, `value_logits`, `win_probs`).
- `splendor_az_int8_bundle.zip`: portable deflated bundle containing `.bin`, `.json`, and `_golden.json`.

### 6.1 Metadata Field Semantics

| Field | Type | Description |
| --- | --- | --- |
| `format` | `string` | Wire format tag: `splendor-hybrid-int8-v1`, `splendor-hybrid-int8-v1.5`, or `splendor-hybrid-int8-v2` |
| `archVersion` | `string` | Network topology: `"v1"` (2 Entity + 4 Deep, entity-layer Pointer) or `"v2"` (3 Entity + 4 Deep + Deep-to-Pointer + `final_bought_diff` aux head) |
| `encoderVersion` | `string` | Feature encoder contract: `"1"` (legacy v1 zero-padded) or `"1.5"` (zero-slot enriched residual deck stats, opponent threats, last public action intent). Never coerced on `v2` export. |
| `calibration_temperature` | `number` | Global display temperature `T` fitted on win-rate outcomes (MCTS internal search always runs at `T = 1.0`). |
| `perPcTemperature` | `object` | Per-player-count display temperatures `{"2": T2, "3": T3, "4": T4}` (falls back to global `T` when a player count lacks samples). |
| `sha256` | `string` | Lowercase hex SHA-256 digest of the raw `.bin` payload. |

### 6.2 `archVersion` × `encoderVersion` → `format` Mapping Table

| `archVersion` | `encoderVersion` | Exported `format` | Typical Origin |
| --- | --- | --- | --- |
| `"v1"` | `"1"` | `splendor-hybrid-int8-v1` | Legacy iter-150 baseline checkpoint |
| `"v1"` | `"1.5"` | `splendor-hybrid-int8-v1.5` | Path A zero-waste warm-start from iter 150 |
| `"v2"` | `"1"` | `splendor-hybrid-int8-v2` | v2 topology evaluated/trained on legacy v1 features (preserves `encoderVersion: "1"`) |
| `"v2"` | `"1.5"` | `splendor-hybrid-int8-v2` | Path B Deep-to-Pointer model on v1.5 features |

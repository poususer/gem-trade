//! Hybrid Entity Transformer batched inference engine in Rust/WASM SIMD128.
//! Mirrors `server/alphazero/hybrid-net.js` (v1/v1.5 topology) with zero-allocation batched GEMM.

use crate::gemm_simd::{axpy_f32, dot_f32, f16_to_f32, gemm_nt_rows, layernorm_vec, linear_vec};

pub const OBS_TOKENS: usize = 34;
pub const OBS_DIM: usize = 32;
pub const ACTION_SIZE: usize = 72;
pub const NUM_CLS: usize = 4;
pub const ENT_TOKENS: usize = OBS_TOKENS + NUM_CLS; // 38
pub const DEEP_TOKENS: usize = 8; // 4 CLS + 4 Players
pub const MAX_BATCH: usize = 32;

/// Tensor descriptor entry passed from JS (5 u32s per tensor in fixed canonical order).
/// `[is_int8, rows, cols, data_offset, scale_offset]`
pub const TENSOR_DESC_STRIDE: usize = 5;

fn decode_tensor(
    payload: &[u8],
    is_int8: u32,
    rows: usize,
    cols: usize,
    offset: usize,
    scale_offset: usize,
) -> Vec<f32> {
    let numel = rows * cols;
    let mut out = vec![0.0f32; numel];
    if is_int8 == 1 {
        for r in 0..rows {
            let so = scale_offset + r * 2;
            let sc_bits = u16::from_le_bytes([payload[so], payload[so + 1]]);
            let sc = f16_to_f32(sc_bits);
            let base = r * cols;
            for c in 0..cols {
                let q = payload[offset + base + c] as i8;
                out[base + c] = (q as f32) * sc;
            }
        }
    } else {
        for i in 0..numel {
            let po = offset + i * 2;
            let bits = u16::from_le_bytes([payload[po], payload[po + 1]]);
            out[i] = f16_to_f32(bits);
        }
    }
    out
}

struct TransformerBlock {
    n_heads: usize,
    d_model: usize,
    head_dim: usize,
    scale: f32,
    ffn_dim: usize,
    norm1_w: Vec<f32>,
    norm1_b: Vec<f32>,
    q_w: Vec<f32>,
    q_b: Vec<f32>,
    k_w: Vec<f32>,
    k_b: Vec<f32>,
    v_w: Vec<f32>,
    v_b: Vec<f32>,
    o_w: Vec<f32>,
    o_b: Vec<f32>,
    norm2_w: Vec<f32>,
    norm2_b: Vec<f32>,
    ffn_in_w: Vec<f32>,
    ffn_in_b: Vec<f32>,
    ffn_out_w: Vec<f32>,
    ffn_out_b: Vec<f32>,
}

pub struct HybridModel {
    d_ent: usize,
    d_deep: usize,
    head_hidden: usize,

    proj_global_w: Vec<f32>,
    proj_global_b: Vec<f32>,
    proj_market_w: Vec<f32>,
    proj_market_b: Vec<f32>,
    proj_noble_w: Vec<f32>,
    proj_noble_b: Vec<f32>,
    proj_player_w: Vec<f32>,
    proj_player_b: Vec<f32>,
    proj_reserve_w: Vec<f32>,
    proj_reserve_b: Vec<f32>,
    entity_in_norm_w: Vec<f32>,
    entity_in_norm_b: Vec<f32>,
    entity_type_emb: Vec<f32>,
    cls_tokens: Vec<f32>,

    entity_blocks: Vec<TransformerBlock>,

    ptr_market_fc1_w: Vec<f32>,
    ptr_market_fc1_b: Vec<f32>,
    ptr_market_fc2_w: Vec<f32>,
    ptr_market_fc2_b: Vec<f32>,
    ptr_reserve_fc1_w: Vec<f32>,
    ptr_reserve_fc1_b: Vec<f32>,
    ptr_reserve_fc2_w: Vec<f32>,
    ptr_reserve_fc2_b: Vec<f32>,
    ptr_noble_fc1_w: Vec<f32>,
    ptr_noble_fc1_b: Vec<f32>,
    ptr_noble_fc2_w: Vec<f32>,
    ptr_noble_fc2_b: Vec<f32>,

    deep_in_proj_w: Vec<f32>,
    deep_in_proj_b: Vec<f32>,
    deep_in_norm_w: Vec<f32>,
    deep_in_norm_b: Vec<f32>,
    deep_blocks: Vec<TransformerBlock>,
    deep_out_norm_w: Vec<f32>,
    deep_out_norm_b: Vec<f32>,

    pol_global_fc1_w: Vec<f32>,
    pol_global_fc1_b: Vec<f32>,
    pol_global_fc2_w: Vec<f32>,
    pol_global_fc2_b: Vec<f32>,

    seat_val_fc1_w: Vec<f32>,
    seat_val_fc1_b: Vec<f32>,
    seat_val_fc2_w: Vec<f32>,
    seat_val_fc2_b: Vec<f32>,

    // Fixed I/O buffers shared with JS (zero-copy)
    pub obs_buf: Vec<f32>,
    pub emask_buf: Vec<f32>,
    pub lmask_buf: Vec<f32>,
    pub out_policy_probs: Vec<f32>,
    pub out_value_logits: Vec<f32>,
    pub out_win_probs: Vec<f32>,

    // Pre-allocated packed scratch buffers for batched forward passes
    x_ent: Vec<f32>,
    ent_norm: Vec<f32>,
    ent_q: Vec<f32>,
    ent_k: Vec<f32>,
    ent_v: Vec<f32>,
    ent_ctx: Vec<f32>,
    ent_ffn_buf: Vec<f32>,
    ent_attn: Vec<f32>,
    ent_slot_map: Vec<i32>, // [B * ENT_TOKENS] -> packed row index or -1
    ent_row_counts: Vec<usize>,
    ent_row_offsets: Vec<usize>,

    x_deep: Vec<f32>,
    deep_norm: Vec<f32>,
    deep_q: Vec<f32>,
    deep_k: Vec<f32>,
    deep_v: Vec<f32>,
    deep_ctx: Vec<f32>,
    deep_ffn_buf: Vec<f32>,
    deep_attn: Vec<f32>,
    deep_slot_map: Vec<i32>, // [B * DEEP_TOKENS] -> packed row index or -1
    deep_row_counts: Vec<usize>,
    deep_row_offsets: Vec<usize>,
    deep_in_src: Vec<f32>,

    // Head scratch
    tmp_ent_in: Vec<f32>,
    ptr_in: Vec<f32>,
    ptr_hidden: Vec<f32>,
    ptr_out2: [f32; 2],
    ptr_out1: [f32; 1],
    deep_ctx_pair: Vec<f32>,
    deep_head_hidden: Vec<f32>,
    non_ptr_out: [f32; 40],
    seat_out2: [f32; 2],
    policy_logits: [f32; ACTION_SIZE],
}

impl HybridModel {
    /// Initialize from payload bytes, config `[d_ent, ent_heads, ent_layers, ent_ffn, d_deep, deep_heads, deep_layers, deep_ffn, head_hidden]`,
    /// and canonical tensor descriptor list.
    pub fn from_raw(payload: &[u8], cfg: &[u32], descs: &[u32]) -> Result<Self, i32> {
        if cfg.len() < 9 {
            return Err(-1);
        }
        let d_ent = cfg[0] as usize;
        let ent_heads = cfg[1] as usize;
        let ent_layers = cfg[2] as usize;
        let ent_ffn = cfg[3] as usize;
        let d_deep = cfg[4] as usize;
        let deep_heads = cfg[5] as usize;
        let deep_layers = cfg[6] as usize;
        let deep_ffn = cfg[7] as usize;
        let head_hidden = cfg[8] as usize;

        let mut cursor = 0usize;
        let total_descs = descs.len() / TENSOR_DESC_STRIDE;
        fn next_tensor(
            payload: &[u8],
            descs: &[u32],
            total_descs: usize,
            cursor: &mut usize,
        ) -> Result<Vec<f32>, i32> {
            if *cursor >= total_descs {
                return Err(-2);
            }
            let base = *cursor * TENSOR_DESC_STRIDE;
            *cursor += 1;
            let is_int8 = descs[base];
            let rows = descs[base + 1] as usize;
            let cols = descs[base + 2] as usize;
            let offset = descs[base + 3] as usize;
            let scale_offset = descs[base + 4] as usize;
            Ok(decode_tensor(payload, is_int8, rows, cols, offset, scale_offset))
        }

        fn read_block(
            payload: &[u8],
            descs: &[u32],
            total_descs: usize,
            cursor: &mut usize,
            n_heads: usize,
            d_model: usize,
            ffn_dim: usize,
        ) -> Result<TransformerBlock, i32> {
            Ok(TransformerBlock {
                n_heads,
                d_model,
                head_dim: d_model / n_heads,
                scale: 1.0f32 / ((d_model / n_heads) as f32).sqrt(),
                ffn_dim,
                norm1_w: next_tensor(payload, descs, total_descs, cursor)?,
                norm1_b: next_tensor(payload, descs, total_descs, cursor)?,
                q_w: next_tensor(payload, descs, total_descs, cursor)?,
                q_b: next_tensor(payload, descs, total_descs, cursor)?,
                k_w: next_tensor(payload, descs, total_descs, cursor)?,
                k_b: next_tensor(payload, descs, total_descs, cursor)?,
                v_w: next_tensor(payload, descs, total_descs, cursor)?,
                v_b: next_tensor(payload, descs, total_descs, cursor)?,
                o_w: next_tensor(payload, descs, total_descs, cursor)?,
                o_b: next_tensor(payload, descs, total_descs, cursor)?,
                norm2_w: next_tensor(payload, descs, total_descs, cursor)?,
                norm2_b: next_tensor(payload, descs, total_descs, cursor)?,
                ffn_in_w: next_tensor(payload, descs, total_descs, cursor)?,
                ffn_in_b: next_tensor(payload, descs, total_descs, cursor)?,
                ffn_out_w: next_tensor(payload, descs, total_descs, cursor)?,
                ffn_out_b: next_tensor(payload, descs, total_descs, cursor)?,
            })
        }

        let proj_global_w = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let proj_global_b = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let proj_market_w = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let proj_market_b = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let proj_noble_w = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let proj_noble_b = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let proj_player_w = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let proj_player_b = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let proj_reserve_w = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let proj_reserve_b = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let entity_in_norm_w = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let entity_in_norm_b = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let entity_type_emb = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let cls_tokens = next_tensor(payload, descs, total_descs, &mut cursor)?;

        let mut entity_blocks = Vec::with_capacity(ent_layers);
        for _ in 0..ent_layers {
            entity_blocks.push(read_block(payload, descs, total_descs, &mut cursor, ent_heads, d_ent, ent_ffn)?);
        }

        let ptr_market_fc1_w = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let ptr_market_fc1_b = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let ptr_market_fc2_w = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let ptr_market_fc2_b = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let ptr_reserve_fc1_w = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let ptr_reserve_fc1_b = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let ptr_reserve_fc2_w = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let ptr_reserve_fc2_b = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let ptr_noble_fc1_w = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let ptr_noble_fc1_b = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let ptr_noble_fc2_w = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let ptr_noble_fc2_b = next_tensor(payload, descs, total_descs, &mut cursor)?;

        let deep_in_proj_w = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let deep_in_proj_b = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let deep_in_norm_w = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let deep_in_norm_b = next_tensor(payload, descs, total_descs, &mut cursor)?;

        let mut deep_blocks = Vec::with_capacity(deep_layers);
        for _ in 0..deep_layers {
            deep_blocks.push(read_block(payload, descs, total_descs, &mut cursor, deep_heads, d_deep, deep_ffn)?);
        }

        let deep_out_norm_w = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let deep_out_norm_b = next_tensor(payload, descs, total_descs, &mut cursor)?;

        let pol_global_fc1_w = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let pol_global_fc1_b = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let pol_global_fc2_w = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let pol_global_fc2_b = next_tensor(payload, descs, total_descs, &mut cursor)?;

        let seat_val_fc1_w = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let seat_val_fc1_b = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let seat_val_fc2_w = next_tensor(payload, descs, total_descs, &mut cursor)?;
        let seat_val_fc2_b = next_tensor(payload, descs, total_descs, &mut cursor)?;

        let max_ent_rows = MAX_BATCH * ENT_TOKENS;
        let max_deep_rows = MAX_BATCH * DEEP_TOKENS;

        Ok(Self {
            d_ent,
            d_deep,
            head_hidden,
            proj_global_w,
            proj_global_b,
            proj_market_w,
            proj_market_b,
            proj_noble_w,
            proj_noble_b,
            proj_player_w,
            proj_player_b,
            proj_reserve_w,
            proj_reserve_b,
            entity_in_norm_w,
            entity_in_norm_b,
            entity_type_emb,
            cls_tokens,
            entity_blocks,
            ptr_market_fc1_w,
            ptr_market_fc1_b,
            ptr_market_fc2_w,
            ptr_market_fc2_b,
            ptr_reserve_fc1_w,
            ptr_reserve_fc1_b,
            ptr_reserve_fc2_w,
            ptr_reserve_fc2_b,
            ptr_noble_fc1_w,
            ptr_noble_fc1_b,
            ptr_noble_fc2_w,
            ptr_noble_fc2_b,
            deep_in_proj_w,
            deep_in_proj_b,
            deep_in_norm_w,
            deep_in_norm_b,
            deep_blocks,
            deep_out_norm_w,
            deep_out_norm_b,
            pol_global_fc1_w,
            pol_global_fc1_b,
            pol_global_fc2_w,
            pol_global_fc2_b,
            seat_val_fc1_w,
            seat_val_fc1_b,
            seat_val_fc2_w,
            seat_val_fc2_b,
            obs_buf: vec![0.0; MAX_BATCH * OBS_TOKENS * OBS_DIM],
            emask_buf: vec![0.0; MAX_BATCH * OBS_TOKENS],
            lmask_buf: vec![0.0; MAX_BATCH * ACTION_SIZE],
            out_policy_probs: vec![0.0; MAX_BATCH * ACTION_SIZE],
            out_value_logits: vec![0.0; MAX_BATCH * 4],
            out_win_probs: vec![0.0; MAX_BATCH * 4],
            x_ent: vec![0.0; max_ent_rows * d_ent],
            ent_norm: vec![0.0; max_ent_rows * d_ent],
            ent_q: vec![0.0; max_ent_rows * d_ent],
            ent_k: vec![0.0; max_ent_rows * d_ent],
            ent_v: vec![0.0; max_ent_rows * d_ent],
            ent_ctx: vec![0.0; max_ent_rows * d_ent],
            ent_ffn_buf: vec![0.0; max_ent_rows * ent_ffn],
            ent_attn: vec![0.0; ENT_TOKENS],
            ent_slot_map: vec![-1; max_ent_rows],
            ent_row_counts: vec![0; MAX_BATCH],
            ent_row_offsets: vec![0; MAX_BATCH],
            x_deep: vec![0.0; max_deep_rows * d_deep],
            deep_norm: vec![0.0; max_deep_rows * d_deep],
            deep_q: vec![0.0; max_deep_rows * d_deep],
            deep_k: vec![0.0; max_deep_rows * d_deep],
            deep_v: vec![0.0; max_deep_rows * d_deep],
            deep_ctx: vec![0.0; max_deep_rows * d_deep],
            deep_ffn_buf: vec![0.0; max_deep_rows * deep_ffn],
            deep_attn: vec![0.0; DEEP_TOKENS],
            deep_slot_map: vec![-1; max_deep_rows],
            deep_row_counts: vec![0; MAX_BATCH],
            deep_row_offsets: vec![0; MAX_BATCH],
            deep_in_src: vec![0.0; max_deep_rows * d_ent],
            tmp_ent_in: vec![0.0; d_ent],
            ptr_in: vec![0.0; d_ent * 2],
            ptr_hidden: vec![0.0; head_hidden],
            ptr_out2: [0.0; 2],
            ptr_out1: [0.0; 1],
            deep_ctx_pair: vec![0.0; d_deep * 2],
            deep_head_hidden: vec![0.0; head_hidden],
            non_ptr_out: [0.0; 40],
            seat_out2: [0.0; 2],
            policy_logits: [0.0; ACTION_SIZE],
        })
    }

    fn run_packed_block(
        batch_size: usize,
        total_rows: usize,
        row_offsets: &[usize],
        row_counts: &[usize],
        x: &mut [f32],
        blk: &TransformerBlock,
        norm_buf: &mut [f32],
        q_buf: &mut [f32],
        k_buf: &mut [f32],
        v_buf: &mut [f32],
        ctx_buf: &mut [f32],
        attn_buf: &mut [f32],
        ffn_buf: &mut [f32],
    ) {
        let d = blk.d_model;
        let h_cnt = blk.n_heads;
        let hd = blk.head_dim;
        let scale = blk.scale;

        // 1. Pre-LN over all packed active rows
        for r in 0..total_rows {
            let off = r * d;
            layernorm_vec(
                &x[off..off + d],
                &mut norm_buf[off..off + d],
                &blk.norm1_w,
                &blk.norm1_b,
                d,
            );
        }

        // 2. Batched SIMD128 GEMM for Q, K, V across all B * active_tokens at once!
        gemm_nt_rows(norm_buf, &blk.q_w, &blk.q_b, q_buf, total_rows, d, d, false, false);
        gemm_nt_rows(norm_buf, &blk.k_w, &blk.k_b, k_buf, total_rows, d, d, false, false);
        gemm_nt_rows(norm_buf, &blk.v_w, &blk.v_b, v_buf, total_rows, d, d, false, false);

        // 3. Per-sample Multi-Head Self-Attention
        for b in 0..batch_size {
            let r0 = row_offsets[b];
            let cnt = row_counts[b];
            for i in 0..cnt {
                let ri = r0 + i;
                let qi_base = ri * d;
                for h in 0..h_cnt {
                    let h_off = h * hd;
                    let q_slice = &q_buf[qi_base + h_off..qi_base + h_off + hd];

                    let mut max_sc = -1e30f32;
                    for j in 0..cnt {
                        let k_off = (r0 + j) * d + h_off;
                        let sc = dot_f32(q_slice, &k_buf[k_off..k_off + hd], hd) * scale;
                        attn_buf[j] = sc;
                        if sc > max_sc {
                            max_sc = sc;
                        }
                    }

                    let mut sum_exp = 0.0f32;
                    for j in 0..cnt {
                        let e = (attn_buf[j] - max_sc).exp();
                        attn_buf[j] = e;
                        sum_exp += e;
                    }
                    let inv_sum = 1.0f32 / sum_exp;

                    let c_off = qi_base + h_off;
                    for dd in 0..hd {
                        ctx_buf[c_off + dd] = 0.0;
                    }
                    for j in 0..cnt {
                        let w = attn_buf[j] * inv_sum;
                        let v_off = (r0 + j) * d + h_off;
                        axpy_f32(&mut ctx_buf[c_off..c_off + hd], &v_buf[v_off..v_off + hd], w, hd);
                    }
                }
            }
        }

        // 4. Batched output projection + residual
        gemm_nt_rows(ctx_buf, &blk.o_w, &blk.o_b, x, total_rows, d, d, true, false);

        // 5. Pre-LN + Batched FFN (GELU) + residual
        for r in 0..total_rows {
            let off = r * d;
            layernorm_vec(
                &x[off..off + d],
                &mut norm_buf[off..off + d],
                &blk.norm2_w,
                &blk.norm2_b,
                d,
            );
        }
        gemm_nt_rows(
            norm_buf,
            &blk.ffn_in_w,
            &blk.ffn_in_b,
            ffn_buf,
            total_rows,
            d,
            blk.ffn_dim,
            false,
            true,
        );
        gemm_nt_rows(
            ffn_buf,
            &blk.ffn_out_w,
            &blk.ffn_out_b,
            x,
            total_rows,
            blk.ffn_dim,
            d,
            true,
            false,
        );
    }

    pub fn forward_batch(&mut self, batch_size: usize, value_temp: f32) -> i32 {
        if batch_size == 0 || batch_size > MAX_BATCH {
            return -1;
        }
        let d_ent = self.d_ent;
        let d_deep = self.d_deep;
        let hh = self.head_hidden;
        let inv_t = 1.0f32 / value_temp.max(1e-4);

        // 1. Pack active entity tokens across the entire batch into contiguous `x_ent`
        let mut total_ent_rows = 0usize;
        for b in 0..batch_size {
            self.ent_row_offsets[b] = total_ent_rows;
            let map_base = b * ENT_TOKENS;
            let obs_base = b * OBS_TOKENS * OBS_DIM;
            let mask_base = b * OBS_TOKENS;

            for t in 0..OBS_TOKENS {
                if self.emask_buf[mask_base + t] <= 0.5 {
                    self.ent_slot_map[map_base + t] = -1;
                    continue;
                }
                let row = total_ent_rows;
                total_ent_rows += 1;
                self.ent_slot_map[map_base + t] = row as i32;

                let (pw, pb, type_idx): (&[f32], &[f32], usize) = if t == 0 {
                    (&self.proj_global_w, &self.proj_global_b, 0)
                } else if t < 13 {
                    (&self.proj_market_w, &self.proj_market_b, 1)
                } else if t < 18 {
                    (&self.proj_noble_w, &self.proj_noble_b, 2)
                } else if t < 22 {
                    (&self.proj_player_w, &self.proj_player_b, 3)
                } else {
                    (&self.proj_reserve_w, &self.proj_reserve_b, 4)
                };

                let o_off = obs_base + t * OBS_DIM;
                linear_vec(
                    &self.obs_buf[o_off..o_off + OBS_DIM],
                    pw,
                    pb,
                    &mut self.tmp_ent_in,
                    OBS_DIM,
                    d_ent,
                    false,
                    false,
                );
                let emb_off = type_idx * d_ent;
                for i in 0..d_ent {
                    self.tmp_ent_in[i] += self.entity_type_emb[emb_off + i];
                }
                let dst_off = row * d_ent;
                layernorm_vec(
                    &self.tmp_ent_in,
                    &mut self.x_ent[dst_off..dst_off + d_ent],
                    &self.entity_in_norm_w,
                    &self.entity_in_norm_b,
                    d_ent,
                );
            }

            // Append 4 learnable CLS tokens at slots 34..37
            for c in 0..NUM_CLS {
                let row = total_ent_rows;
                total_ent_rows += 1;
                self.ent_slot_map[map_base + OBS_TOKENS + c] = row as i32;
                let src_off = c * d_ent;
                let dst_off = row * d_ent;
                self.x_ent[dst_off..dst_off + d_ent]
                    .copy_from_slice(&self.cls_tokens[src_off..src_off + d_ent]);
            }

            self.ent_row_counts[b] = total_ent_rows - self.ent_row_offsets[b];
        }

        // 2. Entity Transformer layers (batched SIMD GEMM)
        for bi in 0..self.entity_blocks.len() {
            Self::run_packed_block(
                batch_size,
                total_ent_rows,
                &self.ent_row_offsets,
                &self.ent_row_counts,
                &mut self.x_ent,
                &self.entity_blocks[bi],
                &mut self.ent_norm,
                &mut self.ent_q,
                &mut self.ent_k,
                &mut self.ent_v,
                &mut self.ent_ctx,
                &mut self.ent_attn,
                &mut self.ent_ffn_buf,
            );
        }

        // 3. Pack Deep Tower tokens: [4 CLS (34..37), active Players (18..21)]
        let mut total_deep_rows = 0usize;
        for b in 0..batch_size {
            self.deep_row_offsets[b] = total_deep_rows;
            let ent_map = b * ENT_TOKENS;
            let deep_map = b * DEEP_TOKENS;
            for d_slot in 0..DEEP_TOKENS {
                let src_slot = if d_slot < 4 { 34 + d_slot } else { 18 + (d_slot - 4) };
                let ent_row = self.ent_slot_map[ent_map + src_slot];
                if ent_row < 0 {
                    self.deep_slot_map[deep_map + d_slot] = -1;
                    continue;
                }
                let row = total_deep_rows;
                total_deep_rows += 1;
                self.deep_slot_map[deep_map + d_slot] = row as i32;
                let e_off = (ent_row as usize) * d_ent;
                let d_off = row * d_ent;
                self.deep_in_src[d_off..d_off + d_ent]
                    .copy_from_slice(&self.x_ent[e_off..e_off + d_ent]);
            }
            self.deep_row_counts[b] = total_deep_rows - self.deep_row_offsets[b];
        }

        // Project deep_in_src -> deep_norm -> layernorm -> x_deep
        gemm_nt_rows(
            &self.deep_in_src,
            &self.deep_in_proj_w,
            &self.deep_in_proj_b,
            &mut self.deep_norm,
            total_deep_rows,
            d_ent,
            d_deep,
            false,
            false,
        );
        for r in 0..total_deep_rows {
            let off = r * d_deep;
            layernorm_vec(
                &self.deep_norm[off..off + d_deep],
                &mut self.x_deep[off..off + d_deep],
                &self.deep_in_norm_w,
                &self.deep_in_norm_b,
                d_deep,
            );
        }

        // 4. Deep Global Decision Tower (batched SIMD GEMM)
        for bi in 0..self.deep_blocks.len() {
            Self::run_packed_block(
                batch_size,
                total_deep_rows,
                &self.deep_row_offsets,
                &self.deep_row_counts,
                &mut self.x_deep,
                &self.deep_blocks[bi],
                &mut self.deep_norm,
                &mut self.deep_q,
                &mut self.deep_k,
                &mut self.deep_v,
                &mut self.deep_ctx,
                &mut self.deep_attn,
                &mut self.deep_ffn_buf,
            );
        }
        for r in 0..total_deep_rows {
            let off = r * d_deep;
            layernorm_vec(
                &self.x_deep[off..off + d_deep],
                &mut self.deep_norm[off..off + d_deep],
                &self.deep_out_norm_w,
                &self.deep_out_norm_b,
                d_deep,
            );
        }

        // 5. Policy & Value Heads per sample
        for b in 0..batch_size {
            let ent_map = b * ENT_TOKENS;
            let deep_map = b * DEEP_TOKENS;
            let lm_base = b * ACTION_SIZE;
            let lmask = &self.lmask_buf[lm_base..lm_base + ACTION_SIZE];

            // Pointer heads conditioned on CLS_POLICY (slot 36)
            let cls_pol_row = self.ent_slot_map[ent_map + 36] as usize;
            let cls_pol_off = cls_pol_row * d_ent;
            self.ptr_in[d_ent..d_ent * 2]
                .copy_from_slice(&self.x_ent[cls_pol_off..cls_pol_off + d_ent]);

            // Market buy (0..12) & market reserve (12..24)
            for m in 0..12 {
                let m_row = self.ent_slot_map[ent_map + 1 + m];
                if m_row < 0 || (lmask[m] <= 0.5 && lmask[12 + m] <= 0.5) {
                    self.policy_logits[m] = -1e9;
                    self.policy_logits[12 + m] = -1e9;
                    continue;
                }
                let m_off = (m_row as usize) * d_ent;
                self.ptr_in[0..d_ent].copy_from_slice(&self.x_ent[m_off..m_off + d_ent]);
                linear_vec(&self.ptr_in, &self.ptr_market_fc1_w, &self.ptr_market_fc1_b, &mut self.ptr_hidden, d_ent * 2, hh, false, true);
                linear_vec(&self.ptr_hidden, &self.ptr_market_fc2_w, &self.ptr_market_fc2_b, &mut self.ptr_out2, hh, 2, false, false);
                self.policy_logits[m] = self.ptr_out2[0];
                self.policy_logits[12 + m] = self.ptr_out2[1];
            }

            // Self reserve buy (27..30) from slots 22..24
            for r in 0..3 {
                let r_row = self.ent_slot_map[ent_map + 22 + r];
                if r_row < 0 || lmask[27 + r] <= 0.5 {
                    self.policy_logits[27 + r] = -1e9;
                    continue;
                }
                let r_off = (r_row as usize) * d_ent;
                self.ptr_in[0..d_ent].copy_from_slice(&self.x_ent[r_off..r_off + d_ent]);
                linear_vec(&self.ptr_in, &self.ptr_reserve_fc1_w, &self.ptr_reserve_fc1_b, &mut self.ptr_hidden, d_ent * 2, hh, false, true);
                linear_vec(&self.ptr_hidden, &self.ptr_reserve_fc2_w, &self.ptr_reserve_fc2_b, &mut self.ptr_out1, hh, 1, false, false);
                self.policy_logits[27 + r] = self.ptr_out1[0];
            }

            // Claim noble (66..71) from slots 13..17
            for n in 0..5 {
                let n_row = self.ent_slot_map[ent_map + 13 + n];
                if n_row < 0 || lmask[66 + n] <= 0.5 {
                    self.policy_logits[66 + n] = -1e9;
                    continue;
                }
                let n_off = (n_row as usize) * d_ent;
                self.ptr_in[0..d_ent].copy_from_slice(&self.x_ent[n_off..n_off + d_ent]);
                linear_vec(&self.ptr_in, &self.ptr_noble_fc1_w, &self.ptr_noble_fc1_b, &mut self.ptr_hidden, d_ent * 2, hh, false, true);
                linear_vec(&self.ptr_hidden, &self.ptr_noble_fc2_w, &self.ptr_noble_fc2_b, &mut self.ptr_out1, hh, 1, false, false);
                self.policy_logits[66 + n] = self.ptr_out1[0];
            }

            // Global non-pointer policy head: [CLS_POLICY (2), CLS_GLOBAL (0)]
            let d_cls2 = (self.deep_slot_map[deep_map + 2] as usize) * d_deep;
            let d_cls0 = (self.deep_slot_map[deep_map + 0] as usize) * d_deep;
            self.deep_ctx_pair[0..d_deep].copy_from_slice(&self.deep_norm[d_cls2..d_cls2 + d_deep]);
            self.deep_ctx_pair[d_deep..d_deep * 2].copy_from_slice(&self.deep_norm[d_cls0..d_cls0 + d_deep]);
            linear_vec(&self.deep_ctx_pair, &self.pol_global_fc1_w, &self.pol_global_fc1_b, &mut self.deep_head_hidden, d_deep * 2, hh, false, true);
            linear_vec(&self.deep_head_hidden, &self.pol_global_fc2_w, &self.pol_global_fc2_b, &mut self.non_ptr_out, hh, 40, false, false);

            self.policy_logits[24] = self.non_ptr_out[0];
            self.policy_logits[25] = self.non_ptr_out[1];
            self.policy_logits[26] = self.non_ptr_out[2];
            for i in 0..36 {
                self.policy_logits[30 + i] = self.non_ptr_out[3 + i];
            }
            self.policy_logits[71] = self.non_ptr_out[39];

            let mut has_legal = false;
            for a in 0..ACTION_SIZE {
                if lmask[a] > 0.5 {
                    has_legal = true;
                    break;
                }
            }
            let mut max_p = -1e30f32;
            for a in 0..ACTION_SIZE {
                if has_legal && lmask[a] <= 0.5 {
                    self.policy_logits[a] = -1e9;
                }
                if self.policy_logits[a] > max_p {
                    max_p = self.policy_logits[a];
                }
            }
            let out_p = &mut self.out_policy_probs[lm_base..lm_base + ACTION_SIZE];
            let mut p_sum = 0.0f32;
            for a in 0..ACTION_SIZE {
                let e = if self.policy_logits[a] <= -1e8 {
                    0.0
                } else {
                    (self.policy_logits[a] - max_p).exp()
                };
                out_p[a] = e;
                p_sum += e;
            }
            if p_sum > 0.0 {
                let inv_p = 1.0f32 / p_sum;
                for a in 0..ACTION_SIZE {
                    out_p[a] *= inv_p;
                }
            }

            // Seat-wise value head: [players_deep (4..7), CLS_VALUE (3)]
            let d_cls3 = (self.deep_slot_map[deep_map + 3] as usize) * d_deep;
            self.deep_ctx_pair[d_deep..d_deep * 2].copy_from_slice(&self.deep_norm[d_cls3..d_cls3 + d_deep]);
            let v_base = b * 4;
            let mut max_v = -1e30f32;
            for s in 0..4 {
                let p_row = self.deep_slot_map[deep_map + 4 + s];
                if p_row < 0 {
                    self.out_value_logits[v_base + s] = -1e9;
                    continue;
                }
                let p_off = (p_row as usize) * d_deep;
                self.deep_ctx_pair[0..d_deep].copy_from_slice(&self.deep_norm[p_off..p_off + d_deep]);
                linear_vec(&self.deep_ctx_pair, &self.seat_val_fc1_w, &self.seat_val_fc1_b, &mut self.deep_head_hidden, d_deep * 2, hh, false, true);
                linear_vec(&self.deep_head_hidden, &self.seat_val_fc2_w, &self.seat_val_fc2_b, &mut self.seat_out2, hh, 2, false, false);
                let raw_v = 12.0f32 * (self.seat_out2[0] / 12.0f32).tanh();
                self.out_value_logits[v_base + s] = raw_v;
                if raw_v > max_v {
                    max_v = raw_v;
                }
            }

            let mut v_sum = 0.0f32;
            for s in 0..4 {
                if self.deep_slot_map[deep_map + 4 + s] < 0 {
                    self.out_win_probs[v_base + s] = 0.0;
                    continue;
                }
                let e = ((self.out_value_logits[v_base + s] - max_v) * inv_t).exp();
                self.out_win_probs[v_base + s] = e;
                v_sum += e;
            }
            let inv_v = if v_sum > 0.0 { 1.0f32 / v_sum } else { 1.0f32 };
            for s in 0..4 {
                self.out_win_probs[v_base + s] *= inv_v;
            }
        }

        0
    }
}

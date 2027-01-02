//! UniGER-Net v3-Extreme SIMD128 inference engine for Splendor (2/3/4p).
//!
//! Architecture:
//! - 39 entities with contiguous core prefix:
//!   0=Global, 1..5=Players(rel), 5..10=Colors(0..4), 10..22=Market(12), 22..27=Nobles(5), 27..39=Reserves(12)
//! - 6 unified Pre-LN full-entity Transformer layers (d_model=96, d_attn=64 [4x16], FFN=96)
//!   with parallel Core-Strategic FFN (96->576->96) on active core prefix 0..(1+player_count)
//! - Active-Token Packing (T <= 39) & Active-Action Packing (A <= 72, typical 24..30)
//! - Zero-bandwidth in-graph exact nonlinear F_nl(a, i)[8] (truncation + closed-form 10-chip overflow cap)
//! - Full FP16 Action Head (2x16 cross-attention) and Opponent-Contrast Value Head.

use crate::gemm_simd::{
    axpy_f32, dot_f32, f16_to_f32, gemm_nt_rows_act, layernorm_vec, ACT_NONE, ACT_RELU,
};
use crate::model::MAX_BATCH;

pub const V3_ENTITIES: usize = 39;
pub const V3_X_DIM: usize = 32;
pub const V3_R_ANCHORS: usize = 9;
pub const V3_R_DIM: usize = 8;
pub const V3_ACTIONS: usize = 72;
pub const V3_D_DIM: usize = 32;
pub const V3_FNL_DIM: usize = 8;

pub const V3_D_MODEL: usize = 96;
pub const V3_D_ATTN: usize = 64;
pub const V3_N_HEADS: usize = 4;
pub const V3_HEAD_DIM: usize = 16;
pub const V3_LAYERS: usize = 6;
pub const V3_FFN: usize = 96;
pub const V3_CORE_FFN: usize = 576;
pub const V3_ACT_D: usize = 32;
pub const V3_ACT_HEADS: usize = 2;
pub const V3_ACT_HD: usize = 16;
pub const V3_ACT_HID: usize = 64;
pub const V3_VAL_HID: usize = 64;

/// Static primary referenced entity index per action (72, `0xFF` = none).
/// - 0..12: Market Buy -> 10 + i
/// - 12..24: Market Reserve -> 10 + (i - 12)
/// - 27..30: Reserve Buy (self) -> 27 + (i - 27)
/// - 66..71: ClaimNoble(slot) -> 22 + slot
/// - All others (blind reserve 24..27, take/return 30..66, pass 71) -> 0xFF
pub const STATIC_ACT_ENTITY_IDX: [u8; V3_ACTIONS] = {
    let mut t = [0xFFu8; V3_ACTIONS];
    let mut i = 0usize;
    while i < 12 {
        t[i] = (10 + i) as u8;
        t[12 + i] = (10 + i) as u8;
        i += 1;
    }
    t[27] = 27;
    t[28] = 28;
    t[29] = 29;
    i = 0;
    while i < 5 {
        t[66 + i] = (22 + i) as u8;
        i += 1;
    }
    t
};

/// Static color delta table `Δh[a][c] ∈ {-1, 0, 1, 2}` for all 72 actions.
pub const STATIC_ACT_DELTA_H: [[i8; 5]; V3_ACTIONS] = {
    let mut t = [[0i8; 5]; V3_ACTIONS];
    // 30..35: Take1(c)
    let mut c = 0usize;
    while c < 5 {
        t[30 + c][c] = 1;
        t[55 + c][c] = 2; // Take2Same(c)
        t[60 + c][c] = -1; // Return1(c)
        c += 1;
    }
    // 35..45: Take2Distinct(a < b)
    let mut idx = 35usize;
    let mut a = 0usize;
    while a < 5 {
        let mut b = a + 1;
        while b < 5 {
            t[idx][a] = 1;
            t[idx][b] = 1;
            idx += 1;
            b += 1;
        }
        a += 1;
    }
    // 45..55: Take3Distinct(a < b < d)
    idx = 45;
    a = 0;
    while a < 5 {
        let mut b = a + 1;
        while b < 5 {
            let mut d = b + 1;
            while d < 5 {
                t[idx][a] = 1;
                t[idx][b] = 1;
                t[idx][d] = 1;
                idx += 1;
                d += 1;
            }
            b += 1;
        }
        a += 1;
    }
    t
};

#[inline(always)]
fn read_u16_le(bytes: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([bytes[off], bytes[off + 1]])
}

fn decode_tensor(
    payload: &[u8],
    is_int8: u32,
    rows: usize,
    cols: usize,
    offset: usize,
    scale_offset: usize,
) -> Result<Vec<f32>, i32> {
    let numel = rows.checked_mul(cols).ok_or(-2)?;
    let mut out = vec![0.0f32; numel];
    if is_int8 == 1 {
        if offset.checked_add(numel).map_or(true, |e| e > payload.len()) {
            return Err(-3);
        }
        let scale_bytes = rows.checked_mul(2).ok_or(-4)?;
        if scale_offset
            .checked_add(scale_bytes)
            .map_or(true, |e| e > payload.len())
        {
            return Err(-4);
        }
        for r in 0..rows {
            let scale = f16_to_f32(read_u16_le(payload, scale_offset + r * 2));
            let row_src = offset + r * cols;
            let row_dst = r * cols;
            for c in 0..cols {
                let q = payload[row_src + c] as i8;
                out[row_dst + c] = (q as f32) * scale;
            }
        }
    } else {
        let byte_len = numel.checked_mul(2).ok_or(-5)?;
        if offset
            .checked_add(byte_len)
            .map_or(true, |e| e > payload.len())
        {
            return Err(-6);
        }
        for i in 0..numel {
            out[i] = f16_to_f32(read_u16_le(payload, offset + i * 2));
        }
    }
    Ok(out)
}

fn next_tensor(
    payload: &[u8],
    descs: &[u32],
    cursor: &mut usize,
    expected_numel: usize,
) -> Result<Vec<f32>, i32> {
    let base = *cursor * 5;
    if base + 5 > descs.len() {
        return Err(-7);
    }
    *cursor += 1;
    let is_int8 = descs[base];
    let rows = descs[base + 1] as usize;
    let cols = descs[base + 2] as usize;
    if rows.checked_mul(cols) != Some(expected_numel) {
        return Err(-8);
    }
    let offset = descs[base + 3] as usize;
    let scale_offset = descs[base + 4] as usize;
    let t = decode_tensor(payload, is_int8, rows, cols, offset, scale_offset)?;
    if t.len() != expected_numel {
        return Err(-8);
    }
    Ok(t)
}

struct Linear {
    w: Vec<f32>,
    b: Vec<f32>,
}

struct LayerNorm {
    w: Vec<f32>,
    b: Vec<f32>,
}

struct UniGerBlock {
    norm1: LayerNorm,
    qkv: Linear,      // 96 -> 192 (Q:64, K:64, V:64)
    out_proj: Linear, // 64 -> 96
    norm2: LayerNorm,
    ffn_in: Linear,   // 96 -> 96
    ffn_out: Linear,  // 96 -> 96
    core_in: Linear,  // 96 -> 576
    core_out: Linear, // 576 -> 96
}

fn read_linear(
    payload: &[u8],
    descs: &[u32],
    cursor: &mut usize,
    in_d: usize,
    out_d: usize,
    has_bias: bool,
) -> Result<Linear, i32> {
    let w = next_tensor(payload, descs, cursor, out_d * in_d)?;
    let b = if has_bias {
        next_tensor(payload, descs, cursor, out_d)?
    } else {
        Vec::new()
    };
    Ok(Linear { w, b })
}

fn read_ln(payload: &[u8], descs: &[u32], cursor: &mut usize, dim: usize) -> Result<LayerNorm, i32> {
    let w = next_tensor(payload, descs, cursor, dim)?;
    let b = next_tensor(payload, descs, cursor, dim)?;
    Ok(LayerNorm { w, b })
}

pub struct UniGerV3Model {
    x_proj: Linear,
    in_norm: LayerNorm,
    rel_proj_w: Vec<f32>, // 48 x 8 (no bias)
    blocks: Vec<UniGerBlock>,
    out_norm: LayerNorm,

    // Action Head (all FP16)
    act_kv: Linear,      // 96 -> 64 (K:32, V:32)
    act_d: Linear,       // 32 -> 32
    act_g: Linear,       // 192 -> 32
    act_ref: Linear,     // 96 -> 32
    act_nl_bias_w: Vec<f32>, // 2 x 8 (no bias)
    act_nl_pool_w: Vec<f32>, // 64 x 8 (no bias)
    act_s1: Linear,      // 64 -> 64
    act_s2: Linear,      // 64 -> 1

    // Value Head (all FP16)
    val_fc1: Linear, // 288 -> 64
    val_fc2: Linear, // 64 -> 1

    // Host I/O buffers (fixed max_batch)
    pub x_buf: Vec<f32>,
    pub r_buf: Vec<f32>,
    pub d_buf: Vec<f32>,
    pub mask_buf: Vec<f32>,
    pub legal_buf: Vec<f32>,
    pub out_policy_probs: Vec<f32>,
    pub out_value_logits: Vec<f32>,
    pub out_win_probs: Vec<f32>,

    // Reusable packed scratch buffers (zero heap allocations during forward!)
    // Max packed entity rows = MAX_BATCH * V3_ENTITIES
    h_pack: Vec<f32>,        // max_rows * 96
    norm_pack: Vec<f32>,     // max_rows * 96
    qkv_pack: Vec<f32>,      // max_rows * 192
    ctx_pack: Vec<f32>,      // max_rows * 64
    ffn_pack: Vec<f32>,      // max_rows * 96
    core_in_pack: Vec<f32>,  // (MAX_BATCH * 5) * 96
    core_hid_pack: Vec<f32>, // (MAX_BATCH * 5) * 576
    core_out_pack: Vec<f32>, // (MAX_BATCH * 5) * 96
    rel_flat: Vec<f32>,      // (V3_ENTITIES * V3_R_ANCHORS) * 48
    attn_bias: Vec<f32>,     // 6 * 4 * V3_ENTITIES * V3_ENTITIES (per-sample reusable)
    attn_scores: Vec<f32>,   // V3_ENTITIES

    // Action head scratch
    act_kv_pack: Vec<f32>,   // max_rows * 64
    act_d_pack: Vec<f32>,    // max_act_rows * 32
    act_ref_pack: Vec<f32>,  // max_act_rows * 96
    act_q_pack: Vec<f32>,    // max_act_rows * 32
    act_g_in: Vec<f32>,      // MAX_BATCH * 192
    act_g_out: Vec<f32>,     // MAX_BATCH * 32
    act_qc_pack: Vec<f32>,   // max_act_rows * 64
    act_fpool_pack: Vec<f32>, // max_act_rows * 8
    act_hid_pack: Vec<f32>,  // max_act_rows * 64
    act_logit_pack: Vec<f32>, // max_act_rows
    fnl_buf: Vec<f32>,       // V3_ENTITIES * V3_FNL_DIM (per-action reusable)
    act_scores_h0: Vec<f32>, // V3_ENTITIES
    act_scores_h1: Vec<f32>, // V3_ENTITIES

    // Value head scratch
    val_in_pack: Vec<f32>,   // (MAX_BATCH * 4) * 288
    val_hid_pack: Vec<f32>,  // (MAX_BATCH * 4) * 64
    val_out_pack: Vec<f32>,  // MAX_BATCH * 4
}

impl UniGerV3Model {
    pub fn from_raw(payload: &[u8], descs: &[u32]) -> Result<Self, i32> {
        let mut cursor = 0usize;
        let x_proj = read_linear(payload, descs, &mut cursor, V3_X_DIM, V3_D_MODEL, true)?;
        let in_norm = read_ln(payload, descs, &mut cursor, V3_D_MODEL)?;
        let rel_proj_w = next_tensor(payload, descs, &mut cursor, V3_LAYERS * V3_N_HEADS * 2 * V3_R_DIM)?;

        let mut blocks = Vec::with_capacity(V3_LAYERS);
        for _ in 0..V3_LAYERS {
            let norm1 = read_ln(payload, descs, &mut cursor, V3_D_MODEL)?;
            let qkv = read_linear(payload, descs, &mut cursor, V3_D_MODEL, V3_D_ATTN * 3, true)?;
            let out_proj = read_linear(payload, descs, &mut cursor, V3_D_ATTN, V3_D_MODEL, true)?;
            let norm2 = read_ln(payload, descs, &mut cursor, V3_D_MODEL)?;
            let ffn_in = read_linear(payload, descs, &mut cursor, V3_D_MODEL, V3_FFN, true)?;
            let ffn_out = read_linear(payload, descs, &mut cursor, V3_FFN, V3_D_MODEL, true)?;
            let core_in = read_linear(payload, descs, &mut cursor, V3_D_MODEL, V3_CORE_FFN, true)?;
            let core_out = read_linear(payload, descs, &mut cursor, V3_CORE_FFN, V3_D_MODEL, true)?;
            blocks.push(UniGerBlock {
                norm1,
                qkv,
                out_proj,
                norm2,
                ffn_in,
                ffn_out,
                core_in,
                core_out,
            });
        }

        let out_norm = read_ln(payload, descs, &mut cursor, V3_D_MODEL)?;

        let act_kv = read_linear(payload, descs, &mut cursor, V3_D_MODEL, V3_ACT_D * 2, true)?;
        let act_d = read_linear(payload, descs, &mut cursor, V3_D_DIM, V3_ACT_D, true)?;
        let act_g = read_linear(payload, descs, &mut cursor, V3_D_MODEL * 2, V3_ACT_D, true)?;
        let act_ref = read_linear(payload, descs, &mut cursor, V3_D_MODEL, V3_ACT_D, true)?;
        let act_nl_bias_w = next_tensor(payload, descs, &mut cursor, V3_ACT_HEADS * V3_FNL_DIM)?;
        let act_nl_pool_w = next_tensor(payload, descs, &mut cursor, V3_ACT_HID * V3_FNL_DIM)?;
        let act_s1 = read_linear(payload, descs, &mut cursor, V3_ACT_D * 2, V3_ACT_HID, true)?;
        let act_s2 = read_linear(payload, descs, &mut cursor, V3_ACT_HID, 1, true)?;

        let val_fc1 = read_linear(payload, descs, &mut cursor, V3_D_MODEL * 3, V3_VAL_HID, true)?;
        let val_fc2 = read_linear(payload, descs, &mut cursor, V3_VAL_HID, 1, true)?;

        if cursor * 5 != descs.len() {
            return Err(-9);
        }

        let max_ent_rows = MAX_BATCH * V3_ENTITIES;
        let max_act_rows = MAX_BATCH * V3_ACTIONS;

        Ok(Self {
            x_proj,
            in_norm,
            rel_proj_w,
            blocks,
            out_norm,
            act_kv,
            act_d,
            act_g,
            act_ref,
            act_nl_bias_w,
            act_nl_pool_w,
            act_s1,
            act_s2,
            val_fc1,
            val_fc2,
            x_buf: vec![0.0; MAX_BATCH * V3_ENTITIES * V3_X_DIM],
            r_buf: vec![0.0; MAX_BATCH * V3_ENTITIES * V3_R_ANCHORS * V3_R_DIM],
            d_buf: vec![0.0; MAX_BATCH * V3_ACTIONS * V3_D_DIM],
            mask_buf: vec![0.0; MAX_BATCH * V3_ENTITIES],
            legal_buf: vec![0.0; MAX_BATCH * V3_ACTIONS],
            out_policy_probs: vec![0.0; MAX_BATCH * V3_ACTIONS],
            out_value_logits: vec![0.0; MAX_BATCH * 4],
            out_win_probs: vec![0.0; MAX_BATCH * 4],

            h_pack: vec![0.0; max_ent_rows * V3_D_MODEL],
            norm_pack: vec![0.0; max_ent_rows * V3_D_MODEL],
            qkv_pack: vec![0.0; max_ent_rows * (V3_D_ATTN * 3)],
            ctx_pack: vec![0.0; max_ent_rows * V3_D_ATTN],
            ffn_pack: vec![0.0; max_ent_rows * V3_FFN],
            core_in_pack: vec![0.0; MAX_BATCH * 5 * V3_D_MODEL],
            core_hid_pack: vec![0.0; MAX_BATCH * 5 * V3_CORE_FFN],
            core_out_pack: vec![0.0; MAX_BATCH * 5 * V3_D_MODEL],
            rel_flat: vec![0.0; MAX_BATCH * V3_ENTITIES * V3_R_ANCHORS * (V3_LAYERS * V3_N_HEADS * 2)],
            attn_bias: vec![0.0; MAX_BATCH * V3_LAYERS * V3_N_HEADS * V3_ENTITIES * V3_ENTITIES],
            attn_scores: vec![0.0; V3_ENTITIES],

            act_kv_pack: vec![0.0; max_ent_rows * (V3_ACT_D * 2)],
            act_d_pack: vec![0.0; max_act_rows * V3_D_DIM],
            act_ref_pack: vec![0.0; max_act_rows * V3_D_MODEL],
            act_q_pack: vec![0.0; max_act_rows * V3_ACT_D],
            act_g_in: vec![0.0; MAX_BATCH * (V3_D_MODEL * 2)],
            act_g_out: vec![0.0; MAX_BATCH * V3_ACT_D],
            act_qc_pack: vec![0.0; max_act_rows * (V3_ACT_D * 2)],
            act_fpool_pack: vec![0.0; max_act_rows * V3_FNL_DIM],
            act_hid_pack: vec![0.0; max_act_rows * V3_ACT_HID],
            act_logit_pack: vec![0.0; max_act_rows],
            fnl_buf: vec![0.0; V3_ENTITIES * V3_FNL_DIM],
            act_scores_h0: vec![0.0; V3_ENTITIES],
            act_scores_h1: vec![0.0; V3_ENTITIES],

            val_in_pack: vec![0.0; MAX_BATCH * 4 * (V3_D_MODEL * 3)],
            val_hid_pack: vec![0.0; MAX_BATCH * 4 * V3_VAL_HID],
            val_out_pack: vec![0.0; MAX_BATCH * 4],
        })
    }

    pub fn forward_batch(&mut self, batch_size: usize, value_temp: f32) -> i32 {
        if batch_size == 0 || batch_size > MAX_BATCH {
            return -1;
        }
        let temp = if value_temp.is_finite() && value_temp > 1e-4 {
            value_temp
        } else {
            1.0
        };

        // 1. Pack active entities per sample and map original slot -> packed local index (0..active_len)
        let mut ent_starts = [0usize; MAX_BATCH + 1];
        let mut ent_counts = [0usize; MAX_BATCH];
        let mut core_counts = [0usize; MAX_BATCH];
        let mut core_starts = [0usize; MAX_BATCH + 1];
        let mut slot_to_local = [[255u8; V3_ENTITIES]; MAX_BATCH];
        let mut local_to_slot = [[0u8; V3_ENTITIES]; MAX_BATCH];

        // Pack active X rows into `norm_pack` temporarily (only 32 floats per row -> reuse first portion)
        let mut total_ent = 0usize;
        let mut total_core = 0usize;
        let x_stride = V3_ENTITIES * V3_X_DIM;

        for b in 0..batch_size {
            ent_starts[b] = total_ent;
            core_starts[b] = total_core;
            let m_off = b * V3_ENTITIES;
            let mut cnt = 0usize;
            let mut c_cnt = 0usize;
            for i in 0..V3_ENTITIES {
                if self.mask_buf[m_off + i] > 0.5 {
                    slot_to_local[b][i] = cnt as u8;
                    local_to_slot[b][cnt] = i as u8;
                    let src = b * x_stride + i * V3_X_DIM;
                    let dst = (total_ent + cnt) * V3_X_DIM;
                    self.norm_pack[dst..dst + V3_X_DIM]
                        .copy_from_slice(&self.x_buf[src..src + V3_X_DIM]);
                    cnt += 1;
                    if i < 5 {
                        c_cnt += 1;
                    }
                }
            }
            ent_counts[b] = cnt;
            core_counts[b] = c_cnt;
            total_ent += cnt;
            total_core += c_cnt;
        }
        ent_starts[batch_size] = total_ent;
        core_starts[batch_size] = total_core;
        if total_ent == 0 {
            return -2;
        }

        // 2. X projection (32 -> 96) + SIMD LayerNorm
        gemm_nt_rows_act(
            &self.norm_pack[..total_ent * V3_X_DIM],
            &self.x_proj.w,
            &self.x_proj.b,
            &mut self.h_pack[..total_ent * V3_D_MODEL],
            total_ent,
            V3_X_DIM,
            V3_D_MODEL,
            false,
            ACT_NONE,
        );
        for r in 0..total_ent {
            let off = r * V3_D_MODEL;
            layernorm_vec(
                &self.h_pack[off..off + V3_D_MODEL],
                &mut self.norm_pack[off..off + V3_D_MODEL],
                &self.in_norm.w,
                &self.in_norm.b,
                V3_D_MODEL,
            );
        }
        self.h_pack[..total_ent * V3_D_MODEL]
            .copy_from_slice(&self.norm_pack[..total_ent * V3_D_MODEL]);

        // 3. Project directed relation bias R (batch * 39 * 9, 8) -> (..., 48) and scatter into per-sample active B[l, h, i_loc, j_loc]
        let rel_rows = batch_size * V3_ENTITIES * V3_R_ANCHORS;
        let rel_out_d = V3_LAYERS * V3_N_HEADS * 2;
        gemm_nt_rows_act(
            &self.r_buf[..rel_rows * V3_R_DIM],
            &self.rel_proj_w,
            &[],
            &mut self.rel_flat[..rel_rows * rel_out_d],
            rel_rows,
            V3_R_DIM,
            rel_out_d,
            false,
            ACT_NONE,
        );

        let b_sample_stride = V3_LAYERS * V3_N_HEADS * V3_ENTITIES * V3_ENTITIES;
        self.attn_bias[..batch_size * b_sample_stride].fill(0.0);
        for b in 0..batch_size {
            let t_len = ent_counts[b];
            let sample_b_off = b * b_sample_stride;
            let sample_r_row0 = b * V3_ENTITIES * V3_R_ANCHORS;
            for i_slot in 0..V3_ENTITIES {
                let i_loc = slot_to_local[b][i_slot];
                if i_loc == 255 {
                    continue;
                }
                let i_loc_u = i_loc as usize;
                for a in 0..V3_R_ANCHORS {
                    let j_slot = 1 + a;
                    let j_loc = slot_to_local[b][j_slot];
                    if j_loc == 255 {
                        continue;
                    }
                    let j_loc_u = j_loc as usize;
                    let r_off = (sample_r_row0 + i_slot * V3_R_ANCHORS + a) * rel_out_d;
                    let rel_slice = &self.rel_flat[r_off..r_off + rel_out_d];
                    for lh in 0..(V3_LAYERS * V3_N_HEADS) {
                        let mat_off = sample_b_off + lh * (t_len * t_len);
                        self.attn_bias[mat_off + i_loc_u * t_len + j_loc_u] += rel_slice[lh];
                        if i_slot != j_slot {
                            self.attn_bias[mat_off + j_loc_u * t_len + i_loc_u] +=
                                rel_slice[V3_LAYERS * V3_N_HEADS + lh];
                        }
                    }
                }
            }
        }

        // 4. Six Unified Pre-LN Full-Entity Transformer layers with parallel Core-Strategic FFN
        let attn_scale = 1.0f32 / (V3_HEAD_DIM as f32).sqrt();
        for layer_idx in 0..V3_LAYERS {
            let blk = &self.blocks[layer_idx];
            // LN1
            for r in 0..total_ent {
                let off = r * V3_D_MODEL;
                layernorm_vec(
                    &self.h_pack[off..off + V3_D_MODEL],
                    &mut self.norm_pack[off..off + V3_D_MODEL],
                    &blk.norm1.w,
                    &blk.norm1.b,
                    V3_D_MODEL,
                );
            }
            // Fused QKV: (total_ent, 96) -> (total_ent, 192)
            gemm_nt_rows_act(
                &self.norm_pack[..total_ent * V3_D_MODEL],
                &blk.qkv.w,
                &blk.qkv.b,
                &mut self.qkv_pack[..total_ent * (V3_D_ATTN * 3)],
                total_ent,
                V3_D_MODEL,
                V3_D_ATTN * 3,
                false,
                ACT_NONE,
            );

            // Multi-head self-attention (4 heads x 16) with directed bias
            self.ctx_pack[..total_ent * V3_D_ATTN].fill(0.0);
            for b in 0..batch_size {
                let t_len = ent_counts[b];
                let r0 = ent_starts[b];
                let sample_b_off = b * b_sample_stride;
                for h in 0..V3_N_HEADS {
                    let h_off = h * V3_HEAD_DIM;
                    let lh = layer_idx * V3_N_HEADS + h;
                    let mat_off = sample_b_off + lh * (t_len * t_len);
                    for qi in 0..t_len {
                        let q_base = (r0 + qi) * (V3_D_ATTN * 3) + h_off;
                        let q_slice = &self.qkv_pack[q_base..q_base + V3_HEAD_DIM];
                        let bias_row = &self.attn_bias[mat_off + qi * t_len..mat_off + (qi + 1) * t_len];
                        let mut max_s = f32::NEG_INFINITY;
                        for ki in 0..t_len {
                            let k_base = (r0 + ki) * (V3_D_ATTN * 3) + V3_D_ATTN + h_off;
                            let s = dot_f32(
                                q_slice,
                                &self.qkv_pack[k_base..k_base + V3_HEAD_DIM],
                                V3_HEAD_DIM,
                            ) * attn_scale
                                + bias_row[ki];
                            self.attn_scores[ki] = s;
                            if s > max_s {
                                max_s = s;
                            }
                        }
                        let mut sum_e = 0.0f32;
                        for ki in 0..t_len {
                            let e = (self.attn_scores[ki] - max_s).exp();
                            self.attn_scores[ki] = e;
                            sum_e += e;
                        }
                        let inv_e = 1.0f32 / sum_e.max(1e-12);
                        let c_base = (r0 + qi) * V3_D_ATTN + h_off;
                        let dst = &mut self.ctx_pack[c_base..c_base + V3_HEAD_DIM];
                        for ki in 0..t_len {
                            let w = self.attn_scores[ki] * inv_e;
                            let v_base = (r0 + ki) * (V3_D_ATTN * 3) + V3_D_ATTN * 2 + h_off;
                            axpy_f32(
                                dst,
                                &self.qkv_pack[v_base..v_base + V3_HEAD_DIM],
                                w,
                                V3_HEAD_DIM,
                            );
                        }
                    }
                }
            }

            // O projection + Residual
            gemm_nt_rows_act(
                &self.ctx_pack[..total_ent * V3_D_ATTN],
                &blk.out_proj.w,
                &blk.out_proj.b,
                &mut self.h_pack[..total_ent * V3_D_MODEL],
                total_ent,
                V3_D_ATTN,
                V3_D_MODEL,
                true,
                ACT_NONE,
            );

            // LN2
            for r in 0..total_ent {
                let off = r * V3_D_MODEL;
                layernorm_vec(
                    &self.h_pack[off..off + V3_D_MODEL],
                    &mut self.norm_pack[off..off + V3_D_MODEL],
                    &blk.norm2.w,
                    &blk.norm2.b,
                    V3_D_MODEL,
                );
            }

            // Parallel FFN branch 1: All-Entity FFN (96 -> 96 ReLU -> 96 + Residual)
            gemm_nt_rows_act(
                &self.norm_pack[..total_ent * V3_D_MODEL],
                &blk.ffn_in.w,
                &blk.ffn_in.b,
                &mut self.ffn_pack[..total_ent * V3_FFN],
                total_ent,
                V3_D_MODEL,
                V3_FFN,
                false,
                ACT_RELU,
            );
            gemm_nt_rows_act(
                &self.ffn_pack[..total_ent * V3_FFN],
                &blk.ffn_out.w,
                &blk.ffn_out.b,
                &mut self.h_pack[..total_ent * V3_D_MODEL],
                total_ent,
                V3_FFN,
                V3_D_MODEL,
                true,
                ACT_NONE,
            );

            // Parallel FFN branch 2: Core-Strategic FFN on contiguous prefix 0..(1+player_count) (96 -> 576 ReLU -> 96)
            if total_core > 0 {
                for b in 0..batch_size {
                    let c_cnt = core_counts[b];
                    let src = ent_starts[b] * V3_D_MODEL;
                    let dst = core_starts[b] * V3_D_MODEL;
                    self.core_in_pack[dst..dst + c_cnt * V3_D_MODEL]
                        .copy_from_slice(&self.norm_pack[src..src + c_cnt * V3_D_MODEL]);
                }
                gemm_nt_rows_act(
                    &self.core_in_pack[..total_core * V3_D_MODEL],
                    &blk.core_in.w,
                    &blk.core_in.b,
                    &mut self.core_hid_pack[..total_core * V3_CORE_FFN],
                    total_core,
                    V3_D_MODEL,
                    V3_CORE_FFN,
                    false,
                    ACT_RELU,
                );
                gemm_nt_rows_act(
                    &self.core_hid_pack[..total_core * V3_CORE_FFN],
                    &blk.core_out.w,
                    &blk.core_out.b,
                    &mut self.core_out_pack[..total_core * V3_D_MODEL],
                    total_core,
                    V3_CORE_FFN,
                    V3_D_MODEL,
                    false,
                    ACT_NONE,
                );
                for b in 0..batch_size {
                    let c_cnt = core_counts[b];
                    let dst_base = ent_starts[b] * V3_D_MODEL;
                    let src_base = core_starts[b] * V3_D_MODEL;
                    axpy_f32(
                        &mut self.h_pack[dst_base..dst_base + c_cnt * V3_D_MODEL],
                        &self.core_out_pack[src_base..src_base + c_cnt * V3_D_MODEL],
                        1.0,
                        c_cnt * V3_D_MODEL,
                    );
                }
            }
        }

        // 5. Final LayerNorm -> h_pack holds H(T, 96)
        for r in 0..total_ent {
            let off = r * V3_D_MODEL;
            layernorm_vec(
                &self.h_pack[off..off + V3_D_MODEL],
                &mut self.norm_pack[off..off + V3_D_MODEL],
                &self.out_norm.w,
                &self.out_norm.b,
                V3_D_MODEL,
            );
        }
        self.h_pack[..total_ent * V3_D_MODEL]
            .copy_from_slice(&self.norm_pack[..total_ent * V3_D_MODEL]);

        // 6. Action Head (Active-Action Packing + Zero-Bandwidth Nonlinear F_nl)
        // 6a. Entity KV = act_kv(H_pack) -> (total_ent, 64) [K:32, V:32]
        gemm_nt_rows_act(
            &self.h_pack[..total_ent * V3_D_MODEL],
            &self.act_kv.w,
            &self.act_kv.b,
            &mut self.act_kv_pack[..total_ent * (V3_ACT_D * 2)],
            total_ent,
            V3_D_MODEL,
            V3_ACT_D * 2,
            false,
            ACT_NONE,
        );

        // 6b. Global action conditioning W_g([H[0], H[1]]) per sample
        for b in 0..batch_size {
            let r0 = ent_starts[b];
            let g_off = b * (V3_D_MODEL * 2);
            let g_loc = slot_to_local[b][0];
            if g_loc != 255 {
                let g_row = r0 + (g_loc as usize);
                self.act_g_in[g_off..g_off + V3_D_MODEL]
                    .copy_from_slice(&self.h_pack[g_row * V3_D_MODEL..(g_row + 1) * V3_D_MODEL]);
            } else {
                self.act_g_in[g_off..g_off + V3_D_MODEL].fill(0.0);
            }
            let p0_loc = slot_to_local[b][1];
            if p0_loc != 255 {
                let p0_row = r0 + (p0_loc as usize);
                self.act_g_in[g_off + V3_D_MODEL..g_off + V3_D_MODEL * 2]
                    .copy_from_slice(&self.h_pack[p0_row * V3_D_MODEL..(p0_row + 1) * V3_D_MODEL]);
            } else {
                self.act_g_in[g_off + V3_D_MODEL..g_off + V3_D_MODEL * 2].fill(0.0);
            }
        }
        gemm_nt_rows_act(
            &self.act_g_in[..batch_size * (V3_D_MODEL * 2)],
            &self.act_g.w,
            &self.act_g.b,
            &mut self.act_g_out[..batch_size * V3_ACT_D],
            batch_size,
            V3_D_MODEL * 2,
            V3_ACT_D,
            false,
            ACT_NONE,
        );

        // 6c. Pack active legal actions (D and StaticRef(H))
        let mut act_starts = [0usize; MAX_BATCH + 1];
        let mut act_ids = [[0u8; V3_ACTIONS]; MAX_BATCH];
        let mut act_counts = [0usize; MAX_BATCH];
        let mut total_act = 0usize;
        let d_stride = V3_ACTIONS * V3_D_DIM;

        for b in 0..batch_size {
            act_starts[b] = total_act;
            let l_off = b * V3_ACTIONS;
            let r0 = ent_starts[b];
            let mut ac = 0usize;
            for a in 0..V3_ACTIONS {
                if self.legal_buf[l_off + a] <= 0.5 {
                    continue;
                }
                act_ids[b][ac] = a as u8;
                let idx_flat = total_act + ac;
                let d_src = b * d_stride + a * V3_D_DIM;
                let d_dst = idx_flat * V3_D_DIM;
                self.act_d_pack[d_dst..d_dst + V3_D_DIM]
                    .copy_from_slice(&self.d_buf[d_src..d_src + V3_D_DIM]);

                let ref_dst = idx_flat * V3_D_MODEL;
                let ref_slice = &mut self.act_ref_pack[ref_dst..ref_dst + V3_D_MODEL];
                let e_idx = STATIC_ACT_ENTITY_IDX[a];
                if e_idx != 0xFF {
                    let loc = slot_to_local[b][e_idx as usize];
                    if loc != 255 {
                        let row = r0 + (loc as usize);
                        ref_slice.copy_from_slice(
                            &self.h_pack[row * V3_D_MODEL..(row + 1) * V3_D_MODEL],
                        );
                    } else {
                        ref_slice.fill(0.0);
                    }
                } else {
                    // Color-based actions (30..65): unsigned normalized mean of involved color entities
                    ref_slice.fill(0.0);
                    let dh = STATIC_ACT_DELTA_H[a];
                    let mut denom = 0.0f32;
                    for c in 0..5 {
                        if dh[c] != 0 {
                            denom += (dh[c].abs()) as f32;
                        }
                    }
                    let inv_d = if denom > 0.0 { 1.0 / denom } else { 0.0 };
                    for c in 0..5 {
                        if dh[c] != 0 {
                            let loc = slot_to_local[b][5 + c];
                            if loc != 255 {
                                let row = r0 + (loc as usize);
                                axpy_f32(
                                    ref_slice,
                                    &self.h_pack[row * V3_D_MODEL..(row + 1) * V3_D_MODEL],
                                    (dh[c].abs() as f32) * inv_d,
                                    V3_D_MODEL,
                                );
                            }
                        }
                    }
                }
                ac += 1;
            }
            act_counts[b] = ac;
            total_act += ac;
        }
        act_starts[batch_size] = total_act;

        if total_act > 0 {
            // q(a) = ReLU(W_d(D[a]) + W_ref(StaticRef(a)) + W_g(G))
            gemm_nt_rows_act(
                &self.act_d_pack[..total_act * V3_D_DIM],
                &self.act_d.w,
                &self.act_d.b,
                &mut self.act_q_pack[..total_act * V3_ACT_D],
                total_act,
                V3_D_DIM,
                V3_ACT_D,
                false,
                ACT_NONE,
            );
            gemm_nt_rows_act(
                &self.act_ref_pack[..total_act * V3_D_MODEL],
                &self.act_ref.w,
                &self.act_ref.b,
                &mut self.act_q_pack[..total_act * V3_ACT_D],
                total_act,
                V3_D_MODEL,
                V3_ACT_D,
                true,
                ACT_NONE,
            );
            for b in 0..batch_size {
                let g_vec = &self.act_g_out[b * V3_ACT_D..(b + 1) * V3_ACT_D];
                let a0 = act_starts[b];
                let ac = act_counts[b];
                for ai in 0..ac {
                    let q_off = (a0 + ai) * V3_ACT_D;
                    for d in 0..V3_ACT_D {
                        self.act_q_pack[q_off + d] = (self.act_q_pack[q_off + d] + g_vec[d]).max(0.0);
                    }
                }
            }

            // 6d. Cross-Attention (2 heads x 16) with in-graph zero-bandwidth exact F_nl(a, i)[8]
            let act_scale = 1.0f32 / (V3_ACT_HD as f32).sqrt();
            let r_sample_stride = V3_ENTITIES * V3_R_ANCHORS * V3_R_DIM;
            let nl_b0 = &self.act_nl_bias_w[0..V3_FNL_DIM];
            let nl_b1 = &self.act_nl_bias_w[V3_FNL_DIM..V3_FNL_DIM * 2];

            for b in 0..batch_size {
                let t_len = ent_counts[b];
                let r0 = ent_starts[b];
                let a0 = act_starts[b];
                let ac = act_counts[b];
                let x_base = b * x_stride;
                let r_base = b * r_sample_stride;

                // Read self chips, gold, and bank directly from X (O(1) contract offsets)
                let mut h_self = [0i32; 5];
                let mut bank = [0i32; 5];
                for c in 0..5 {
                    let c_off = x_base + (5 + c) * V3_X_DIM;
                    bank[c] = (self.x_buf[c_off + 6] * 7.0).round() as i32;
                    h_self[c] = (self.x_buf[c_off + 9] * 7.0).round() as i32;
                }
                let g0 = (self.x_buf[x_base + V3_X_DIM + 13] * 5.0).round() as i32;

                // Pre-extract per-local-entity integer card metadata for fast F_nl
                let mut ent_is_vis_card = [false; V3_ENTITIES];
                let mut ent_u_self = [[0i32; 5]; V3_ENTITIES];
                let mut ent_opp_m = [[0i32; 5]; V3_ENTITIES];
                let mut ent_sum_u = [0i32; V3_ENTITIES];
                let mut ent_d_old = [0i32; V3_ENTITIES];
                for i_loc in 0..t_len {
                    let slot = local_to_slot[b][i_loc] as usize;
                    let is_card = (10..22).contains(&slot) || (27..39).contains(&slot);
                    if is_card && self.x_buf[x_base + slot * V3_X_DIM + 9] > 0.5 {
                        ent_is_vis_card[i_loc] = true;
                        ent_d_old[i_loc] = (self.x_buf[x_base + slot * V3_X_DIM + 19] * 10.0).round() as i32;
                        ent_sum_u[i_loc] = (self.x_buf[x_base + slot * V3_X_DIM + 31] * 15.0).round() as i32;
                        for c in 0..5 {
                            let rc_off = r_base + (slot * V3_R_ANCHORS + (4 + c)) * V3_R_DIM;
                            ent_u_self[i_loc][c] = (self.r_buf[rc_off + 2] * 7.0).round() as i32;
                            ent_opp_m[i_loc][c] = (self.r_buf[rc_off + 6] * 7.0).round() as i32;
                        }
                    }
                }

                for ai in 0..ac {
                    let a = act_ids[b][ai] as usize;
                    let idx_flat = a0 + ai;
                    let is_gem_act = (30..66).contains(&a);
                    let is_buy_act = a < 12 || (27..30).contains(&a);
                    let self_ref_slot = STATIC_ACT_ENTITY_IDX[a] as usize;

                    let dh = STATIC_ACT_DELTA_H[a];
                    let dg: i32 = if a == 65 { -1 } else { 0 };
                    let mut h_new = [0i32; 5];
                    let mut total_after = (g0 + dg).max(0);
                    let g_new = total_after;
                    if is_gem_act {
                        for c in 0..5 {
                            h_new[c] = (h_self[c] + dh[c] as i32).max(0);
                            total_after += h_new[c];
                        }
                    }

                    // If buy action, find bonus color of bought card from R[src, 4+c, 1]
                    let mut buy_bonus_color: usize = 255;
                    if is_buy_act && self_ref_slot < V3_ENTITIES {
                        for c in 0..5 {
                            let rc_off = r_base + (self_ref_slot * V3_R_ANCHORS + (4 + c)) * V3_R_DIM;
                            if self.r_buf[rc_off + 1] > 0.5 {
                                buy_bonus_color = c;
                                break;
                            }
                        }
                    }

                    let q_off = idx_flat * V3_ACT_D;
                    let q0 = &self.act_q_pack[q_off..q_off + V3_ACT_HD];
                    let q1 = &self.act_q_pack[q_off + V3_ACT_HD..q_off + V3_ACT_D];

                    let mut max0 = f32::NEG_INFINITY;
                    let mut max1 = f32::NEG_INFINITY;

                    for i_loc in 0..t_len {
                        let slot = local_to_slot[b][i_loc] as usize;
                        let f_off = i_loc * V3_FNL_DIM;
                        let f = &mut self.fnl_buf[f_off..f_off + V3_FNL_DIM];
                        f.fill(0.0);

                        if is_gem_act && ent_is_vis_card[i_loc] {
                            let mut u_raw = g_new;
                            let mut opp_hits = 0i32;
                            for c in 0..5 {
                                let uc = ent_u_self[i_loc][c];
                                u_raw += if uc < h_new[c] { uc } else { h_new[c] };
                                let dhc = dh[c] as i32;
                                if dhc > 0
                                    && ent_opp_m[i_loc][c] > 0
                                    && (bank[c] - dhc) < ent_opp_m[i_loc][c]
                                {
                                    opp_hits += 1;
                                }
                            }
                            let u_eff = if total_after > 10 && u_raw > 10 {
                                10
                            } else {
                                u_raw
                            };
                            let d_post = (ent_sum_u[i_loc] - u_eff).max(0);
                            let d_old = ent_d_old[i_loc];
                            f[0] = ((d_old - d_post) as f32) / 6.0;
                            f[1] = if d_old > 0 && d_post == 0 { 1.0 } else { 0.0 };
                            f[2] = if d_old == 0 && d_post > 0 { 1.0 } else { 0.0 };
                            f[3] = (d_post as f32) / 10.0;
                            f[4] = (opp_hits as f32) / 3.0;
                            f[5] = if (1..=3).contains(&d_post) { 1.0 } else { 0.0 };
                        }

                        if self_ref_slot == slot {
                            f[6] = 1.0;
                        }

                        if buy_bonus_color < 5 && slot != self_ref_slot {
                            let rc_off = r_base
                                + (slot * V3_R_ANCHORS + (4 + buy_bonus_color)) * V3_R_DIM;
                            if ent_is_vis_card[i_loc] {
                                if self.r_buf[rc_off + 2] > 0.0 {
                                    f[7] = 0.5;
                                }
                            } else if (22..27).contains(&slot) {
                                if self.r_buf[rc_off + 5] > 0.5 {
                                    f[7] = 1.0;
                                } else if self.r_buf[rc_off + 1] > 0.0 {
                                    f[7] = 0.5;
                                }
                            }
                        }

                        let k_base = (r0 + i_loc) * (V3_ACT_D * 2);
                        let s0 = dot_f32(q0, &self.act_kv_pack[k_base..k_base + V3_ACT_HD], V3_ACT_HD)
                            * act_scale
                            + dot_f32(f, nl_b0, V3_FNL_DIM);
                        let s1 = dot_f32(
                            q1,
                            &self.act_kv_pack[k_base + V3_ACT_HD..k_base + V3_ACT_D],
                            V3_ACT_HD,
                        ) * act_scale
                            + dot_f32(f, nl_b1, V3_FNL_DIM);
                        self.act_scores_h0[i_loc] = s0;
                        self.act_scores_h1[i_loc] = s1;
                        if s0 > max0 {
                            max0 = s0;
                        }
                        if s1 > max1 {
                            max1 = s1;
                        }
                    }

                    let mut sum0 = 0.0f32;
                    let mut sum1 = 0.0f32;
                    for i_loc in 0..t_len {
                        let e0 = (self.act_scores_h0[i_loc] - max0).exp();
                        let e1 = (self.act_scores_h1[i_loc] - max1).exp();
                        self.act_scores_h0[i_loc] = e0;
                        self.act_scores_h1[i_loc] = e1;
                        sum0 += e0;
                        sum1 += e1;
                    }
                    let inv0 = 1.0f32 / sum0.max(1e-12);
                    let inv1 = 1.0f32 / sum1.max(1e-12);

                    let qc_off = idx_flat * (V3_ACT_D * 2);
                    self.act_qc_pack[qc_off..qc_off + V3_ACT_D]
                        .copy_from_slice(&self.act_q_pack[q_off..q_off + V3_ACT_D]);
                    let c_dst = &mut self.act_qc_pack[qc_off + V3_ACT_D..qc_off + V3_ACT_D * 2];
                    c_dst.fill(0.0);
                    let fp_off = idx_flat * V3_FNL_DIM;
                    let fp_dst = &mut self.act_fpool_pack[fp_off..fp_off + V3_FNL_DIM];
                    fp_dst.fill(0.0);

                    for i_loc in 0..t_len {
                        let w0 = self.act_scores_h0[i_loc] * inv0;
                        let w1 = self.act_scores_h1[i_loc] * inv1;
                        let v_base = (r0 + i_loc) * (V3_ACT_D * 2) + V3_ACT_D;
                        axpy_f32(
                            &mut c_dst[0..V3_ACT_HD],
                            &self.act_kv_pack[v_base..v_base + V3_ACT_HD],
                            w0,
                            V3_ACT_HD,
                        );
                        axpy_f32(
                            &mut c_dst[V3_ACT_HD..V3_ACT_D],
                            &self.act_kv_pack[v_base + V3_ACT_HD..v_base + V3_ACT_D],
                            w1,
                            V3_ACT_HD,
                        );
                        let f_off = i_loc * V3_FNL_DIM;
                        axpy_f32(
                            fp_dst,
                            &self.fnl_buf[f_off..f_off + V3_FNL_DIM],
                            w0,
                            V3_FNL_DIM,
                        );
                    }
                }
            }

            // 6e. Scoring MLP: act_hid = ReLU(W_s1([q, C]) + W_nl_pool(f_pool)), logit = W_s2(act_hid)
            gemm_nt_rows_act(
                &self.act_qc_pack[..total_act * (V3_ACT_D * 2)],
                &self.act_s1.w,
                &self.act_s1.b,
                &mut self.act_hid_pack[..total_act * V3_ACT_HID],
                total_act,
                V3_ACT_D * 2,
                V3_ACT_HID,
                false,
                ACT_NONE,
            );
            gemm_nt_rows_act(
                &self.act_fpool_pack[..total_act * V3_FNL_DIM],
                &self.act_nl_pool_w,
                &[],
                &mut self.act_hid_pack[..total_act * V3_ACT_HID],
                total_act,
                V3_FNL_DIM,
                V3_ACT_HID,
                true,
                ACT_NONE,
            );
            for v in &mut self.act_hid_pack[..total_act * V3_ACT_HID] {
                if *v < 0.0 {
                    *v = 0.0;
                }
            }
            gemm_nt_rows_act(
                &self.act_hid_pack[..total_act * V3_ACT_HID],
                &self.act_s2.w,
                &self.act_s2.b,
                &mut self.act_logit_pack[..total_act],
                total_act,
                V3_ACT_HID,
                1,
                false,
                ACT_NONE,
            );
        }

        // Masked softmax over legal actions per sample -> out_policy_probs
        self.out_policy_probs[..batch_size * V3_ACTIONS].fill(0.0);
        for b in 0..batch_size {
            let a0 = act_starts[b];
            let ac = act_counts[b];
            if ac == 0 {
                continue;
            }
            let mut max_l = f32::NEG_INFINITY;
            for ai in 0..ac {
                let l = self.act_logit_pack[a0 + ai];
                if l > max_l {
                    max_l = l;
                }
            }
            let mut sum_e = 0.0f32;
            let p_off = b * V3_ACTIONS;
            for ai in 0..ac {
                let e = (self.act_logit_pack[a0 + ai] - max_l).exp();
                let a = act_ids[b][ai] as usize;
                self.out_policy_probs[p_off + a] = e;
                sum_e += e;
            }
            let inv = 1.0f32 / sum_e.max(1e-12);
            for ai in 0..ac {
                let a = act_ids[b][ai] as usize;
                self.out_policy_probs[p_off + a] *= inv;
            }
        }

        // 7. Opponent-Contrast Value Head: [H[p], max_{q!=p, active} H[q], H[0]] (288 -> 64 ReLU -> 1)
        let mut val_starts = [0usize; MAX_BATCH + 1];
        let mut val_seats = [[0u8; 4]; MAX_BATCH];
        let mut val_counts = [0usize; MAX_BATCH];
        let mut total_val = 0usize;

        for b in 0..batch_size {
            val_starts[b] = total_val;
            let r0 = ent_starts[b];
            let mut active_p = [255usize; 4];
            let mut np = 0usize;
            for p in 0..4 {
                let loc = slot_to_local[b][1 + p];
                if loc != 255 {
                    active_p[np] = r0 + (loc as usize);
                    val_seats[b][np] = p as u8;
                    np += 1;
                }
            }
            val_counts[b] = np;
            let g_loc = slot_to_local[b][0];
            for pi in 0..np {
                let dst = (total_val + pi) * (V3_D_MODEL * 3);
                let hp_row = active_p[pi];
                self.val_in_pack[dst..dst + V3_D_MODEL]
                    .copy_from_slice(&self.h_pack[hp_row * V3_D_MODEL..(hp_row + 1) * V3_D_MODEL]);
                // max_{q != pi} H[q]
                let opp_dst = &mut self.val_in_pack[dst + V3_D_MODEL..dst + V3_D_MODEL * 2];
                opp_dst.fill(f32::NEG_INFINITY);
                for qi in 0..np {
                    if qi == pi {
                        continue;
                    }
                    let hq = &self.h_pack[active_p[qi] * V3_D_MODEL..(active_p[qi] + 1) * V3_D_MODEL];
                    for d in 0..V3_D_MODEL {
                        if hq[d] > opp_dst[d] {
                            opp_dst[d] = hq[d];
                        }
                    }
                }
                if np <= 1 {
                    opp_dst.fill(0.0);
                }
                if g_loc != 255 {
                    let g_row = r0 + (g_loc as usize);
                    self.val_in_pack[dst + V3_D_MODEL * 2..dst + V3_D_MODEL * 3]
                        .copy_from_slice(&self.h_pack[g_row * V3_D_MODEL..(g_row + 1) * V3_D_MODEL]);
                } else {
                    self.val_in_pack[dst + V3_D_MODEL * 2..dst + V3_D_MODEL * 3].fill(0.0);
                }
            }
            total_val += np;
        }
        val_starts[batch_size] = total_val;

        if total_val > 0 {
            gemm_nt_rows_act(
                &self.val_in_pack[..total_val * (V3_D_MODEL * 3)],
                &self.val_fc1.w,
                &self.val_fc1.b,
                &mut self.val_hid_pack[..total_val * V3_VAL_HID],
                total_val,
                V3_D_MODEL * 3,
                V3_VAL_HID,
                false,
                ACT_RELU,
            );
            gemm_nt_rows_act(
                &self.val_hid_pack[..total_val * V3_VAL_HID],
                &self.val_fc2.w,
                &self.val_fc2.b,
                &mut self.val_out_pack[..total_val],
                total_val,
                V3_VAL_HID,
                1,
                false,
                ACT_NONE,
            );
        }

        for b in 0..batch_size {
            let v0 = val_starts[b];
            let np = val_counts[b];
            let out_off = b * 4;
            for p in 0..4 {
                self.out_value_logits[out_off + p] = -1e9;
                self.out_win_probs[out_off + p] = 0.0;
            }
            let mut max_l = f32::NEG_INFINITY;
            for pi in 0..np {
                let raw = self.val_out_pack[v0 + pi];
                let capped = 12.0f32 * (raw / 12.0f32).tanh();
                let seat = val_seats[b][pi] as usize;
                self.out_value_logits[out_off + seat] = capped;
                let scaled = capped / temp;
                if scaled > max_l {
                    max_l = scaled;
                }
            }
            let mut sum_e = 0.0f32;
            for pi in 0..np {
                let seat = val_seats[b][pi] as usize;
                let e = (self.out_value_logits[out_off + seat] / temp - max_l).exp();
                self.out_win_probs[out_off + seat] = e;
                sum_e += e;
            }
            let inv = 1.0f32 / sum_e.max(1e-12);
            for pi in 0..np {
                let seat = val_seats[b][pi] as usize;
                self.out_win_probs[out_off + seat] *= inv;
            }
        }

        0
    }
}

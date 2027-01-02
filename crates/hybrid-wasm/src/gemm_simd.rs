//! Zero-dependency SIMD128 (f32x4) linear algebra & activation primitives for Splendor Hybrid Transformer.

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32::*;

/// High-precision erf approximation matching JS `erfApprox` (Abramowitz & Stegun 7.1.26, max err < 1.5e-7).
#[inline(always)]
pub fn gelu_exact(x: f32) -> f32 {
    const INV_SQRT2: f32 = core::f32::consts::FRAC_1_SQRT_2;
    let z = x * INV_SQRT2;
    let sign = if z < 0.0 { -1.0f32 } else { 1.0f32 };
    let ax = z.abs();
    let t = 1.0f32 / (1.0f32 + 0.3275911f32 * ax);
    let poly = ((((1.061405429f32 * t - 1.453152027f32) * t + 1.421413741f32) * t
        - 0.284496736f32)
        * t
        + 0.254829592f32)
        * t;
    let erf = sign * (1.0f32 - poly * (-ax * ax).exp());
    0.5f32 * x * (1.0f32 + erf)
}

/// Convert IEEE-754 binary16 bits to f32.
#[inline(always)]
pub fn f16_to_f32(half: u16) -> f32 {
    let sign = ((half & 0x8000) as u32) << 16;
    let exp = ((half >> 10) & 0x1f) as u32;
    let mut mant = (half & 0x03ff) as u32;

    if exp == 0 {
        if mant == 0 {
            return f32::from_bits(sign);
        }
        let mut shift = 0u32;
        while (mant & 0x0400) == 0 {
            mant <<= 1;
            shift += 1;
        }
        mant &= 0x03ff;
        let f32_exp = (127 - 15 - shift + 1) << 23;
        return f32::from_bits(sign | f32_exp | (mant << 13));
    }
    if exp == 31 {
        return f32::from_bits(sign | (0xff << 23) | (mant << 13));
    }
    let f32_exp = (exp + 112) << 23;
    f32::from_bits(sign | f32_exp | (mant << 13))
}

#[inline(always)]
#[cfg(target_arch = "wasm32")]
unsafe fn hsum_f32x4(v: v128) -> f32 {
    let shuf = i32x4_shuffle::<2, 3, 0, 1>(v, v);
    let sum1 = f32x4_add(v, shuf);
    let shuf2 = i32x4_shuffle::<1, 0, 3, 2>(sum1, sum1);
    f32x4_extract_lane::<0>(f32x4_add(sum1, shuf2))
}

pub const ACT_NONE: u8 = 0;
pub const ACT_GELU: u8 = 1;
pub const ACT_RELU: u8 = 2;

/// LayerNorm on a single vector `src[0..dim]` -> `dst[0..dim]` (SIMD128 f32x4 accelerated).
#[inline]
pub fn layernorm_vec(src: &[f32], dst: &mut [f32], w: &[f32], b: &[f32], dim: usize) {
    #[cfg(target_arch = "wasm32")]
    unsafe {
        let sp = src.as_ptr();
        let dp = dst.as_mut_ptr();
        let wp = w.as_ptr();
        let bp = b.as_ptr();

        let mut acc0 = f32x4_splat(0.0);
        let mut acc1 = f32x4_splat(0.0);
        let mut i = 0usize;
        while i + 8 <= dim {
            acc0 = f32x4_add(acc0, v128_load(sp.add(i) as *const v128));
            acc1 = f32x4_add(acc1, v128_load(sp.add(i + 4) as *const v128));
            i += 8;
        }
        acc0 = f32x4_add(acc0, acc1);
        while i + 4 <= dim {
            acc0 = f32x4_add(acc0, v128_load(sp.add(i) as *const v128));
            i += 4;
        }
        let mut sum = hsum_f32x4(acc0);
        while i < dim {
            sum += *sp.add(i);
            i += 1;
        }
        let mean = sum / (dim as f32);
        let vmean = f32x4_splat(mean);

        let mut vac0 = f32x4_splat(0.0);
        let mut vac1 = f32x4_splat(0.0);
        i = 0;
        while i + 8 <= dim {
            let d0 = f32x4_sub(v128_load(sp.add(i) as *const v128), vmean);
            let d1 = f32x4_sub(v128_load(sp.add(i + 4) as *const v128), vmean);
            vac0 = f32x4_add(vac0, f32x4_mul(d0, d0));
            vac1 = f32x4_add(vac1, f32x4_mul(d1, d1));
            i += 8;
        }
        vac0 = f32x4_add(vac0, vac1);
        while i + 4 <= dim {
            let d = f32x4_sub(v128_load(sp.add(i) as *const v128), vmean);
            vac0 = f32x4_add(vac0, f32x4_mul(d, d));
            i += 4;
        }
        let mut vsum = hsum_f32x4(vac0);
        while i < dim {
            let d = *sp.add(i) - mean;
            vsum += d * d;
            i += 1;
        }
        let inv_std = 1.0f32 / (vsum / (dim as f32) + 1e-5f32).sqrt();
        let vinv = f32x4_splat(inv_std);

        i = 0;
        while i + 4 <= dim {
            let vx = v128_load(sp.add(i) as *const v128);
            let vw = v128_load(wp.add(i) as *const v128);
            let vb = v128_load(bp.add(i) as *const v128);
            let norm = f32x4_mul(f32x4_sub(vx, vmean), vinv);
            v128_store(dp.add(i) as *mut v128, f32x4_add(f32x4_mul(norm, vw), vb));
            i += 4;
        }
        while i < dim {
            *dp.add(i) = (*sp.add(i) - mean) * inv_std * *wp.add(i) + *bp.add(i);
            i += 1;
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let mut sum = 0.0f32;
        for i in 0..dim {
            sum += src[i];
        }
        let mean = sum / (dim as f32);
        let mut vsum = 0.0f32;
        for i in 0..dim {
            let d = src[i] - mean;
            vsum += d * d;
        }
        let inv_std = 1.0f32 / (vsum / (dim as f32) + 1e-5f32).sqrt();
        for i in 0..dim {
            dst[i] = (src[i] - mean) * inv_std * w[i] + b[i];
        }
    }
}

/// Dot product of two slices of length `n` (SIMD128 accelerated on wasm32).
#[inline(always)]
pub fn dot_f32(a: &[f32], b: &[f32], n: usize) -> f32 {
    #[cfg(target_arch = "wasm32")]
    unsafe {
        let mut acc0 = f32x4_splat(0.0);
        let mut acc1 = f32x4_splat(0.0);
        let mut k = 0usize;
        let ap = a.as_ptr();
        let bp = b.as_ptr();
        while k + 8 <= n {
            let va0 = v128_load(ap.add(k) as *const v128);
            let vb0 = v128_load(bp.add(k) as *const v128);
            acc0 = f32x4_add(acc0, f32x4_mul(va0, vb0));
            let va1 = v128_load(ap.add(k + 4) as *const v128);
            let vb1 = v128_load(bp.add(k + 4) as *const v128);
            acc1 = f32x4_add(acc1, f32x4_mul(va1, vb1));
            k += 8;
        }
        acc0 = f32x4_add(acc0, acc1);
        while k + 4 <= n {
            let va = v128_load(ap.add(k) as *const v128);
            let vb = v128_load(bp.add(k) as *const v128);
            acc0 = f32x4_add(acc0, f32x4_mul(va, vb));
            k += 4;
        }
        let mut sum = hsum_f32x4(acc0);
        while k < n {
            sum += *ap.add(k) * *bp.add(k);
            k += 1;
        }
        sum
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let mut sum = 0.0f32;
        for k in 0..n {
            sum += a[k] * b[k];
        }
        sum
    }
}

/// Single-vector linear projection: `out[0..out_d] = x[0..in_d] @ w[out_d, in_d]^T + bias`.
#[inline]
pub fn linear_vec(
    x: &[f32],
    w: &[f32],
    bias: &[f32],
    out: &mut [f32],
    in_d: usize,
    out_d: usize,
    add_residual: bool,
    apply_gelu: bool,
) {
    #[cfg(target_arch = "wasm32")]
    unsafe {
        let xp = x.as_ptr();
        let wp = w.as_ptr();
        let bp = bias.as_ptr();
        let op = out.as_mut_ptr();
        let mut o = 0usize;
        while o + 4 <= out_d {
            let w0 = wp.add(o * in_d);
            let w1 = wp.add((o + 1) * in_d);
            let w2 = wp.add((o + 2) * in_d);
            let w3 = wp.add((o + 3) * in_d);
            let mut a0 = f32x4_splat(0.0);
            let mut a1 = f32x4_splat(0.0);
            let mut a2 = f32x4_splat(0.0);
            let mut a3 = f32x4_splat(0.0);
            let mut k = 0usize;
            while k + 4 <= in_d {
                let vx = v128_load(xp.add(k) as *const v128);
                a0 = f32x4_add(a0, f32x4_mul(vx, v128_load(w0.add(k) as *const v128)));
                a1 = f32x4_add(a1, f32x4_mul(vx, v128_load(w1.add(k) as *const v128)));
                a2 = f32x4_add(a2, f32x4_mul(vx, v128_load(w2.add(k) as *const v128)));
                a3 = f32x4_add(a3, f32x4_mul(vx, v128_load(w3.add(k) as *const v128)));
                k += 4;
            }
            let mut s0 = *bp.add(o) + hsum_f32x4(a0);
            let mut s1 = *bp.add(o + 1) + hsum_f32x4(a1);
            let mut s2 = *bp.add(o + 2) + hsum_f32x4(a2);
            let mut s3 = *bp.add(o + 3) + hsum_f32x4(a3);
            while k < in_d {
                let xv = *xp.add(k);
                s0 += xv * *w0.add(k);
                s1 += xv * *w1.add(k);
                s2 += xv * *w2.add(k);
                s3 += xv * *w3.add(k);
                k += 1;
            }
            if apply_gelu {
                s0 = gelu_exact(s0);
                s1 = gelu_exact(s1);
                s2 = gelu_exact(s2);
                s3 = gelu_exact(s3);
            }
            if add_residual {
                *op.add(o) += s0;
                *op.add(o + 1) += s1;
                *op.add(o + 2) += s2;
                *op.add(o + 3) += s3;
            } else {
                *op.add(o) = s0;
                *op.add(o + 1) = s1;
                *op.add(o + 2) = s2;
                *op.add(o + 3) = s3;
            }
            o += 4;
        }
        while o < out_d {
            let mut s = *bp.add(o) + dot_f32(x, &w[o * in_d..(o + 1) * in_d], in_d);
            if apply_gelu {
                s = gelu_exact(s);
            }
            if add_residual {
                *op.add(o) += s;
            } else {
                *op.add(o) = s;
            }
            o += 1;
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        for o in 0..out_d {
            let mut s = bias[o] + dot_f32(x, &w[o * in_d..(o + 1) * in_d], in_d);
            if apply_gelu {
                s = gelu_exact(s);
            }
            if add_residual {
                out[o] += s;
            } else {
                out[o] = s;
            }
        }
    }
}

/// Cache-tiled 2x4 register-blocked SIMD128 GEMM over packed active rows with fused activation:
/// `Y[m, out_d] = act(X[m, in_d] @ W[out_d, in_d]^T + bias[out_d])` for `m in 0..rows`.
/// `bias` may be empty (`bias.is_empty()`) for bias-free projections.
/// Outer-tiles `out_d` in 32-row blocks so weight slices stay resident in L1 cache across all `rows`.
pub fn gemm_nt_rows_act(
    x: &[f32],
    w: &[f32],
    bias: &[f32],
    out: &mut [f32],
    rows: usize,
    in_d: usize,
    out_d: usize,
    add_residual: bool,
    act: u8,
) {
    let has_bias = !bias.is_empty();
    #[cfg(target_arch = "wasm32")]
    unsafe {
        let xp = x.as_ptr();
        let wp = w.as_ptr();
        let bp = bias.as_ptr();
        let op = out.as_mut_ptr();
        let vzero = f32x4_splat(0.0);

        const O_TILE: usize = 32;
        let mut o0 = 0usize;
        while o0 < out_d {
            let o_end = (o0 + O_TILE).min(out_d);
            let mut r = 0usize;
            while r + 2 <= rows {
                let x0 = xp.add(r * in_d);
                let x1 = xp.add((r + 1) * in_d);
                let y0 = op.add(r * out_d);
                let y1 = op.add((r + 1) * out_d);

                let mut o = o0;
                while o + 4 <= o_end {
                    let w0 = wp.add(o * in_d);
                    let w1 = wp.add((o + 1) * in_d);
                    let w2 = wp.add((o + 2) * in_d);
                    let w3 = wp.add((o + 3) * in_d);

                    let mut c00 = vzero;
                    let mut c01 = vzero;
                    let mut c02 = vzero;
                    let mut c03 = vzero;
                    let mut c10 = vzero;
                    let mut c11 = vzero;
                    let mut c12 = vzero;
                    let mut c13 = vzero;

                    let mut k = 0usize;
                    while k + 4 <= in_d {
                        let vx0 = v128_load(x0.add(k) as *const v128);
                        let vx1 = v128_load(x1.add(k) as *const v128);

                        let vw0 = v128_load(w0.add(k) as *const v128);
                        c00 = f32x4_add(c00, f32x4_mul(vx0, vw0));
                        c10 = f32x4_add(c10, f32x4_mul(vx1, vw0));

                        let vw1 = v128_load(w1.add(k) as *const v128);
                        c01 = f32x4_add(c01, f32x4_mul(vx0, vw1));
                        c11 = f32x4_add(c11, f32x4_mul(vx1, vw1));

                        let vw2 = v128_load(w2.add(k) as *const v128);
                        c02 = f32x4_add(c02, f32x4_mul(vx0, vw2));
                        c12 = f32x4_add(c12, f32x4_mul(vx1, vw2));

                        let vw3 = v128_load(w3.add(k) as *const v128);
                        c03 = f32x4_add(c03, f32x4_mul(vx0, vw3));
                        c13 = f32x4_add(c13, f32x4_mul(vx1, vw3));

                        k += 4;
                    }

                    let vbias = if has_bias {
                        v128_load(bp.add(o) as *const v128)
                    } else {
                        vzero
                    };

                    let t0a = f32x4_add(i32x4_shuffle::<0, 2, 4, 6>(c00, c01), i32x4_shuffle::<1, 3, 5, 7>(c00, c01));
                    let t0b = f32x4_add(i32x4_shuffle::<0, 2, 4, 6>(c02, c03), i32x4_shuffle::<1, 3, 5, 7>(c02, c03));
                    let mut sum0 = f32x4_add(
                        f32x4_add(i32x4_shuffle::<0, 2, 4, 6>(t0a, t0b), i32x4_shuffle::<1, 3, 5, 7>(t0a, t0b)),
                        vbias,
                    );

                    let t1a = f32x4_add(i32x4_shuffle::<0, 2, 4, 6>(c10, c11), i32x4_shuffle::<1, 3, 5, 7>(c10, c11));
                    let t1b = f32x4_add(i32x4_shuffle::<0, 2, 4, 6>(c12, c13), i32x4_shuffle::<1, 3, 5, 7>(c12, c13));
                    let mut sum1 = f32x4_add(
                        f32x4_add(i32x4_shuffle::<0, 2, 4, 6>(t1a, t1b), i32x4_shuffle::<1, 3, 5, 7>(t1a, t1b)),
                        vbias,
                    );

                    if k == in_d && act != ACT_GELU {
                        if act == ACT_RELU {
                            sum0 = f32x4_max(sum0, vzero);
                            sum1 = f32x4_max(sum1, vzero);
                        }
                        if add_residual {
                            let prev0 = v128_load(y0.add(o) as *const v128);
                            let prev1 = v128_load(y1.add(o) as *const v128);
                            v128_store(y0.add(o) as *mut v128, f32x4_add(prev0, sum0));
                            v128_store(y1.add(o) as *mut v128, f32x4_add(prev1, sum1));
                        } else {
                            v128_store(y0.add(o) as *mut v128, sum0);
                            v128_store(y1.add(o) as *mut v128, sum1);
                        }
                    } else {
                        let mut s0 = [
                            f32x4_extract_lane::<0>(sum0),
                            f32x4_extract_lane::<1>(sum0),
                            f32x4_extract_lane::<2>(sum0),
                            f32x4_extract_lane::<3>(sum0),
                        ];
                        let mut s1 = [
                            f32x4_extract_lane::<0>(sum1),
                            f32x4_extract_lane::<1>(sum1),
                            f32x4_extract_lane::<2>(sum1),
                            f32x4_extract_lane::<3>(sum1),
                        ];
                        while k < in_d {
                            let xv0 = *x0.add(k);
                            let xv1 = *x1.add(k);
                            let wv = [*w0.add(k), *w1.add(k), *w2.add(k), *w3.add(k)];
                            for oi in 0..4 {
                                s0[oi] += xv0 * wv[oi];
                                s1[oi] += xv1 * wv[oi];
                            }
                            k += 1;
                        }
                        for oi in 0..4 {
                            let v0 = match act {
                                ACT_GELU => gelu_exact(s0[oi]),
                                ACT_RELU => s0[oi].max(0.0),
                                _ => s0[oi],
                            };
                            let v1 = match act {
                                ACT_GELU => gelu_exact(s1[oi]),
                                ACT_RELU => s1[oi].max(0.0),
                                _ => s1[oi],
                            };
                            if add_residual {
                                *y0.add(o + oi) += v0;
                                *y1.add(o + oi) += v1;
                            } else {
                                *y0.add(o + oi) = v0;
                                *y1.add(o + oi) = v1;
                            }
                        }
                    }
                    o += 4;
                }

                while o < o_end {
                    let wrow = &w[o * in_d..(o + 1) * in_d];
                    let bv = if has_bias { *bp.add(o) } else { 0.0 };
                    for ri in 0..2 {
                        let raw = bv + dot_f32(&x[(r + ri) * in_d..(r + ri + 1) * in_d], wrow, in_d);
                        let v = match act {
                            ACT_GELU => gelu_exact(raw),
                            ACT_RELU => raw.max(0.0),
                            _ => raw,
                        };
                        if add_residual {
                            *op.add((r + ri) * out_d + o) += v;
                        } else {
                            *op.add((r + ri) * out_d + o) = v;
                        }
                    }
                    o += 1;
                }

                r += 2;
            }

            while r < rows {
                let xr = &x[r * in_d..(r + 1) * in_d];
                let yr = &mut out[r * out_d..(r + 1) * out_d];
                for o in o0..o_end {
                    let bv = if has_bias { *bp.add(o) } else { 0.0 };
                    let raw = bv + dot_f32(xr, &w[o * in_d..(o + 1) * in_d], in_d);
                    let v = match act {
                        ACT_GELU => gelu_exact(raw),
                        ACT_RELU => raw.max(0.0),
                        _ => raw,
                    };
                    if add_residual {
                        yr[o] += v;
                    } else {
                        yr[o] = v;
                    }
                }
                r += 1;
            }
            o0 = o_end;
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    {
        for r in 0..rows {
            let xr = &x[r * in_d..(r + 1) * in_d];
            let yr = &mut out[r * out_d..(r + 1) * out_d];
            for o in 0..out_d {
                let bv = if has_bias { bias[o] } else { 0.0 };
                let raw = bv + dot_f32(xr, &w[o * in_d..(o + 1) * in_d], in_d);
                let v = match act {
                    ACT_GELU => gelu_exact(raw),
                    ACT_RELU => raw.max(0.0),
                    _ => raw,
                };
                if add_residual {
                    yr[o] += v;
                } else {
                    yr[o] = v;
                }
            }
        }
    }
}

/// Legacy wrapper preserving the exact v1 call signature.
#[inline(always)]
pub fn gemm_nt_rows(
    x: &[f32],
    w: &[f32],
    bias: &[f32],
    out: &mut [f32],
    rows: usize,
    in_d: usize,
    out_d: usize,
    add_residual: bool,
    apply_gelu: bool,
) {
    gemm_nt_rows_act(
        x,
        w,
        bias,
        out,
        rows,
        in_d,
        out_d,
        add_residual,
        if apply_gelu { ACT_GELU } else { ACT_NONE },
    );
}

/// SIMD128 `dst[0..n] += scale * src[0..n]`.
#[inline(always)]
pub fn axpy_f32(dst: &mut [f32], src: &[f32], scale: f32, n: usize) {
    #[cfg(target_arch = "wasm32")]
    unsafe {
        let dp = dst.as_mut_ptr();
        let sp = src.as_ptr();
        let vs = f32x4_splat(scale);
        let mut k = 0usize;
        while k + 4 <= n {
            let vd = v128_load(dp.add(k) as *const v128);
            let vv = v128_load(sp.add(k) as *const v128);
            v128_store(dp.add(k) as *mut v128, f32x4_add(vd, f32x4_mul(vs, vv)));
            k += 4;
        }
        while k < n {
            *dp.add(k) += scale * *sp.add(k);
            k += 1;
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        for k in 0..n {
            dst[k] += scale * src[k];
        }
    }
}

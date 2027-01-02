//! WASM C-ABI entrypoints for Splendor Hybrid Entity Transformer (SIMD128).

mod gemm_simd;
mod model;
mod model_v3;

use core::cell::UnsafeCell;
use core::slice;
use model::{HybridModel, MAX_BATCH};
use model_v3::UniGerV3Model;

struct ModelSlot(UnsafeCell<Option<HybridModel>>);
unsafe impl Sync for ModelSlot {}

struct ModelV3Slot(UnsafeCell<Option<UniGerV3Model>>);
unsafe impl Sync for ModelV3Slot {}

static MODEL: ModelSlot = ModelSlot(UnsafeCell::new(None));
static MODEL_V3: ModelV3Slot = ModelV3Slot(UnsafeCell::new(None));

#[inline(always)]
unsafe fn model_mut() -> Option<&'static mut HybridModel> {
    (*MODEL.0.get()).as_mut()
}

#[inline(always)]
unsafe fn model_ref() -> Option<&'static HybridModel> {
    (*MODEL.0.get()).as_ref()
}

#[inline(always)]
unsafe fn model_v3_mut() -> Option<&'static mut UniGerV3Model> {
    (*MODEL_V3.0.get()).as_mut()
}

#[inline(always)]
unsafe fn model_v3_ref() -> Option<&'static UniGerV3Model> {
    (*MODEL_V3.0.get()).as_ref()
}

#[no_mangle]
pub extern "C" fn max_batch_size() -> usize {
    MAX_BATCH
}

#[no_mangle]
pub extern "C" fn alloc_u8(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len);
    let ptr = v.as_mut_ptr();
    core::mem::forget(v);
    ptr
}

#[no_mangle]
pub extern "C" fn free_u8(ptr: *mut u8, len: usize) {
    if !ptr.is_null() && len > 0 {
        unsafe {
            let _ = Vec::from_raw_parts(ptr, 0, len);
        }
    }
}

#[no_mangle]
pub extern "C" fn alloc_u32(len: usize) -> *mut u32 {
    let mut v = Vec::<u32>::with_capacity(len);
    let ptr = v.as_mut_ptr();
    core::mem::forget(v);
    ptr
}

#[no_mangle]
pub extern "C" fn free_u32(ptr: *mut u32, len: usize) {
    if !ptr.is_null() && len > 0 {
        unsafe {
            let _ = Vec::from_raw_parts(ptr, 0, len);
        }
    }
}

#[no_mangle]
pub extern "C" fn init_v1_model(
    payload_ptr: *const u8,
    payload_len: usize,
    cfg_ptr: *const u32,
    cfg_len: usize,
    descs_ptr: *const u32,
    descs_len: usize,
) -> i32 {
    if payload_ptr.is_null() || cfg_ptr.is_null() || descs_ptr.is_null() {
        return -10;
    }
    let payload = unsafe { slice::from_raw_parts(payload_ptr, payload_len) };
    let cfg = unsafe { slice::from_raw_parts(cfg_ptr, cfg_len) };
    let descs = unsafe { slice::from_raw_parts(descs_ptr, descs_len) };
    match HybridModel::from_raw(payload, cfg, descs) {
        Ok(m) => {
            unsafe {
                *MODEL.0.get() = Some(m);
            }
            0
        }
        Err(code) => code,
    }
}

#[no_mangle]
pub extern "C" fn get_obs_ptr() -> *mut f32 {
    unsafe { model_mut().map_or(core::ptr::null_mut(), |m| m.obs_buf.as_mut_ptr()) }
}

#[no_mangle]
pub extern "C" fn get_emask_ptr() -> *mut f32 {
    unsafe { model_mut().map_or(core::ptr::null_mut(), |m| m.emask_buf.as_mut_ptr()) }
}

#[no_mangle]
pub extern "C" fn get_lmask_ptr() -> *mut f32 {
    unsafe { model_mut().map_or(core::ptr::null_mut(), |m| m.lmask_buf.as_mut_ptr()) }
}

#[no_mangle]
pub extern "C" fn get_out_policy_ptr() -> *const f32 {
    unsafe { model_ref().map_or(core::ptr::null(), |m| m.out_policy_probs.as_ptr()) }
}

#[no_mangle]
pub extern "C" fn get_out_value_logits_ptr() -> *const f32 {
    unsafe { model_ref().map_or(core::ptr::null(), |m| m.out_value_logits.as_ptr()) }
}

#[no_mangle]
pub extern "C" fn get_out_win_probs_ptr() -> *const f32 {
    unsafe { model_ref().map_or(core::ptr::null(), |m| m.out_win_probs.as_ptr()) }
}

#[no_mangle]
pub extern "C" fn forward_batch(batch_size: usize, value_temp: f32) -> i32 {
    unsafe {
        match model_mut() {
            Some(m) => m.forward_batch(batch_size, value_temp),
            None => -99,
        }
    }
}

#[no_mangle]
pub extern "C" fn init_v3_model(
    payload_ptr: *const u8,
    payload_len: usize,
    descs_ptr: *const u32,
    descs_len: usize,
) -> i32 {
    if payload_ptr.is_null() || descs_ptr.is_null() {
        return -10;
    }
    let payload = unsafe { slice::from_raw_parts(payload_ptr, payload_len) };
    let descs = unsafe { slice::from_raw_parts(descs_ptr, descs_len) };
    match UniGerV3Model::from_raw(payload, descs) {
        Ok(m) => {
            unsafe {
                *MODEL_V3.0.get() = Some(m);
            }
            0
        }
        Err(code) => code,
    }
}

#[no_mangle]
pub extern "C" fn get_v3_x_ptr() -> *mut f32 {
    unsafe { model_v3_mut().map_or(core::ptr::null_mut(), |m| m.x_buf.as_mut_ptr()) }
}

#[no_mangle]
pub extern "C" fn get_v3_r_ptr() -> *mut f32 {
    unsafe { model_v3_mut().map_or(core::ptr::null_mut(), |m| m.r_buf.as_mut_ptr()) }
}

#[no_mangle]
pub extern "C" fn get_v3_d_ptr() -> *mut f32 {
    unsafe { model_v3_mut().map_or(core::ptr::null_mut(), |m| m.d_buf.as_mut_ptr()) }
}

#[no_mangle]
pub extern "C" fn get_v3_mask_ptr() -> *mut f32 {
    unsafe { model_v3_mut().map_or(core::ptr::null_mut(), |m| m.mask_buf.as_mut_ptr()) }
}

#[no_mangle]
pub extern "C" fn get_v3_legal_ptr() -> *mut f32 {
    unsafe { model_v3_mut().map_or(core::ptr::null_mut(), |m| m.legal_buf.as_mut_ptr()) }
}

#[no_mangle]
pub extern "C" fn get_v3_out_policy_ptr() -> *const f32 {
    unsafe { model_v3_ref().map_or(core::ptr::null(), |m| m.out_policy_probs.as_ptr()) }
}

#[no_mangle]
pub extern "C" fn get_v3_out_value_logits_ptr() -> *const f32 {
    unsafe { model_v3_ref().map_or(core::ptr::null(), |m| m.out_value_logits.as_ptr()) }
}

#[no_mangle]
pub extern "C" fn get_v3_out_win_probs_ptr() -> *const f32 {
    unsafe { model_v3_ref().map_or(core::ptr::null(), |m| m.out_win_probs.as_ptr()) }
}

#[no_mangle]
pub extern "C" fn forward_v3_batch(batch_size: usize, value_temp: f32) -> i32 {
    unsafe {
        match model_v3_mut() {
            Some(m) => m.forward_batch(batch_size, value_temp),
            None => -99,
        }
    }
}

import type { MotionPreset } from "../types";

/**
 * 日光清雅工坊：短弧、柔和暖金拖尾、克制的 3D 翻面。
 * 所有运动只使用 transform / opacity，适合 60 FPS 合成长帧。
 */
export const daylightPreset: MotionPreset = {
  id: "daylight",
  label: "日光清雅工坊",
  gemDurationMs: 540,
  cardDurationMs: 620,
  refillDelayMs: 110,
  staggerMs: 58,
  arcLiftPx: 74,
  gemEasing: "cubic-bezier(0.36, 0.08, 0.24, 1)",
  cardEasing: "cubic-bezier(0.36, 0.08, 0.24, 1)",
  trailStyle: "soft-gold",
  rippleColor: "#e9cf9a",
  cardFlip3D: true,
  cardTiltDeg: 8,
};

export const DAYLIGHT_PRESET = daylightPreset;
export default daylightPreset;

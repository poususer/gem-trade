import type { MotionPreset } from "../types";

/**
 * 盛典华彩琉光：更高弧线、更长的璀璨虹光星芒、明显的 3D 翻牌。
 */
export const galaPreset: MotionPreset = {
  id: "gala",
  label: "盛典华彩琉光",
  gemDurationMs: 660,
  cardDurationMs: 720,
  refillDelayMs: 120,
  staggerMs: 72,
  arcLiftPx: 118,
  gemEasing: "cubic-bezier(0.34, 0.08, 0.22, 1)",
  cardEasing: "cubic-bezier(0.34, 0.08, 0.22, 1)",
  trailStyle: "prismatic-spark",
  rippleColor: "#f5d689",
  cardFlip3D: true,
  cardTiltDeg: 14,
};

export const GALA_PRESET = galaPreset;
export default galaPreset;

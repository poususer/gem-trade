import { assetUrl } from "../asset-url.ts";

export const GEM_SLUGS = [
  "ruby",
  "sapphire",
  "emerald",
  "moonstone",
  "amethyst",
  "gold",
] as const;

export const GEM_PALETTE: readonly (readonly [number, number, number])[] = [
  [0.92, 0.038, 0.125],
  [0.038, 0.28, 0.98],
  [0.038, 0.79, 0.45],
  [0.82, 0.89, 0.98],
  [0.54, 0.135, 0.82],
  [0.98, 0.66, 0.2],
];

const COLOR_ALIASES: Record<string, GemColorIndex> = {
  ruby: 0,
  red: 0,
  红宝石: 0,
  红晶: 0,
  红: 0,
  sapphire: 1,
  blue: 1,
  蓝宝石: 1,
  蓝晶: 1,
  蓝: 1,
  emerald: 2,
  green: 2,
  祖母绿: 2,
  翡翠: 2,
  绿: 2,
  moonstone: 3,
  opal: 3,
  white: 3,
  月光石: 3,
  月白: 3,
  白: 3,
  amethyst: 4,
  obsidian: 4,
  purple: 4,
  violet: 4,
  紫水晶: 4,
  紫晶: 4,
  紫: 4,
  gold: 5,
  amber: 5,
  bullion: 5,
  黄金: 5,
  金锭: 5,
  金: 5,
};

export function normalizeGemColor(color: GemColor | string): GemColorIndex {
  if (typeof color === "number" && Number.isFinite(color)) {
    return Math.max(0, Math.min(5, Math.trunc(color))) as GemColorIndex;
  }
  if (typeof color === "string") {
    const key = color.trim().toLowerCase();
    if (Object.hasOwn(COLOR_ALIASES, key)) return COLOR_ALIASES[key];
    const parsed = Number(key);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 5) return parsed as GemColorIndex;
  }
  return 0;
}

export function gemImagePath(color: GemColor | string): string {
  return assetUrl("/gems/" + GEM_SLUGS[normalizeGemColor(color)] + ".png");
}

export type GemColor = (typeof GEM_SLUGS)[number] | number;
export type GemColorIndex = 0 | 1 | 2 | 3 | 4 | 5;
export interface GemPose {
  pitch: number;
  yaw: number;
  roll: number;
}

export const BASE_ANGLES = [0.36, -0.44, 0.52, 0.35, -0.38, 0.62];
const dishAngles = [7, -8, 6, 5, -7, 9];

function slotOffset(seed: number) {
  return (((Math.trunc(seed || 0) % 3) + 3) % 3) - 1;
}

export function gemFallbackAngle(color: GemColor | string, inDish = false, seed = 0) {
  return inDish ? dishAngles[normalizeGemColor(color)] + slotOffset(seed) * 5 : 0;
}

export function defaultGemPose(color: GemColor | string, inDish = false, seed = 0): GemPose {
  const i = normalizeGemColor(color);
  const slotShift = inDish ? slotOffset(seed) * 0.1 : 0;
  return {
    pitch: inDish ? 0.49 : 0.36,
    yaw: (inDish ? 0.12 : -0.25) + slotShift * 0.55,
    roll: BASE_ANGLES[i] + (inDish ? 0.16 + slotShift : 0),
  };
}

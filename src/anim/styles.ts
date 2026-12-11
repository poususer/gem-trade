import type { AnimationStyleId } from "./types";

export const ANIMATION_STYLE_STORAGE_KEY = "atelier-anim-style";

export interface AnimationStyleOption {
  id: AnimationStyleId;
  label: string;
  shortLabel: string;
}

export const ANIMATION_STYLES: readonly AnimationStyleOption[] = [
  { id: "gpu", label: "GPU 华彩", shortLabel: "GPU" },
  { id: "daylight", label: "日光清雅", shortLabel: "日光" },
  { id: "gala", label: "盛典华彩", shortLabel: "盛典" },
  { id: "reduced", label: "减弱动效", shortLabel: "减弱" },
];

export interface AnimationStatus {
  style: AnimationStyleId;
  contextLost: boolean;
  message: string;
}

const DEFAULT_ANIMATION_STYLE: AnimationStyleId = "gpu";
const STYLE_IDS = new Set<AnimationStyleId>(
  ANIMATION_STYLES.map((option) => option.id),
);

export function readStoredStyle(): AnimationStyleId {
  if (typeof localStorage === "undefined") return DEFAULT_ANIMATION_STYLE;
  try {
    const stored = localStorage.getItem(ANIMATION_STYLE_STORAGE_KEY);
    return stored && STYLE_IDS.has(stored as AnimationStyleId)
      ? (stored as AnimationStyleId)
      : DEFAULT_ANIMATION_STYLE;
  } catch {
    return DEFAULT_ANIMATION_STYLE;
  }
}

export function persistAnimationStyle(style: AnimationStyleId): void {
  try {
    localStorage.setItem(ANIMATION_STYLE_STORAGE_KEY, style);
  } catch {
    // Storage can be unavailable in private or embedded contexts.
  }
}

export function normalizeAnimationStyle(value: unknown): AnimationStyleId {
  return typeof value === "string" && STYLE_IDS.has(value as AnimationStyleId)
    ? (value as AnimationStyleId)
    : readStoredStyle();
}

export function readAnimationStyle(): AnimationStyleId {
  return readStoredStyle();
}

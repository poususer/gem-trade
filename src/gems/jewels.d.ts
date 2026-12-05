import type { GemColor, GemPose } from "./visuals";

export function interpolateGemPose(from: GemPose, to: GemPose, t: number, lift?: number): GemPose;
export function onGemWebglStateChange(listener: (available: boolean) => void): () => void;
export function renderGemToCanvas(
  targetCanvas: HTMLCanvasElement,
  color: GemColor | string,
  pose: GemPose,
  cssSize?: number,
): boolean;

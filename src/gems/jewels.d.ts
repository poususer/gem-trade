import type { GemColor, GemPose } from "./visuals";

export function interpolateGemPose(from: GemPose, to: GemPose, t: number, lift?: number): GemPose;
export function onGemWebglStateChange(listener: (available: boolean) => void): () => void;
export function renderGemToCanvas(
  targetCanvas: HTMLCanvasElement,
  color: GemColor | string,
  pose: GemPose,
  cssSize?: number,
): boolean;

export interface StudioItem {
  obj: { visible: boolean };
  over: boolean;
  tilt: number;
}

export interface StudioController {
  create(colorIndex: number, target: Element, small?: boolean): StudioItem;
  move(item: StudioItem, to: Element, end?: () => void): void;
  remove(item: StudioItem): void;
  wake(): void;
  dispose(): void;
}

export function studio(canvas: HTMLCanvasElement): StudioController;

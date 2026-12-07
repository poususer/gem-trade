import {
  defaultGemPose,
  gemFallbackAngle,
  gemImagePath,
  getGemRenderer,
  inspectGemElement,
  loadGemRenderer,
  normalizeGemColor,
} from "./gems/visuals";
import type { GemColor, GemPose } from "./gems/visuals";
import { gemSound } from "./audio";

export interface RectLike {
  x?: number;
  y?: number;
  left?: number;
  top?: number;
  width: number;
  height: number;
}

export type GemFlightSource = Element | RectLike | null | undefined;
export type GemFlightVariant = "to-dish" | "to-bank" | "to-seat" | "custom";

export interface FlyGemOptions {
  /** Inferred from a source or destination GemStone when omitted. */
  color?: GemColor | string;
  variant?: GemFlightVariant;
  duration?: number;
  delay?: number;
  /** Capture from GemStone.getPose() before unmounting a source passed as a rect. */
  fromPose?: GemPose;
  /** Optional PNG rotations in degrees. */
  fromAngle?: number;
  restAngle?: number;
  /** Slot seed used for a plain destination or detached source. */
  slotIndex?: number;
  arcLift?: number;
  useWebgl?: boolean;
  /** Hide the destination GemStone (or the passed target when it has no GemStone). */
  hideTargetUntilLand?: boolean;
  playSound?: boolean;
  muted?: boolean;
  /** Called on landing or a reduced-motion snap. A canceled flight skips it. */
  onLand?: () => void;
}

export interface GemFlightHandle {
  finished: Promise<void>;
  cancel: () => void;
}

export const DAYLIGHT_GEM_EASING = "cubic-bezier(0.21, 0.7, 0.23, 1)";
const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.(REDUCED_MOTION).matches;
}

function daylightEase(progress: number): number {
  if (progress <= 0 || progress >= 1) return progress;
  // Invert the Bezier x coordinate, then read y at the same parameter.
  let lower = 0;
  let upper = 1;
  for (let step = 0; step < 15; step++) {
    const t = (lower + upper) / 2;
    const inv = 1 - t;
    const x = 3 * inv * inv * t * 0.21 + 3 * inv * t * t * 0.23 + t ** 3;
    if (x < progress) lower = t;
    else upper = t;
  }
  const t = (lower + upper) / 2;
  const inv = 1 - t;
  return 3 * inv * inv * t * 0.7 + 3 * inv * t * t + t ** 3;
}

function isElement(target: GemFlightSource): target is Element {
  return typeof Element !== "undefined" && target instanceof Element;
}

function measure(target: GemFlightSource) {
  if (!target) return null;
  const rect = isElement(target) ? target.getBoundingClientRect() : target;
  const size = Math.min(rect.width, rect.height);
  if (!Number.isFinite(size) || size <= 0) return null;
  return {
    x: (rect.left ?? rect.x ?? 0) + rect.width / 2,
    y: (rect.top ?? rect.y ?? 0) + rect.height / 2,
    size,
  };
}

const hiddenTargets = new WeakMap<HTMLElement, { flights: number; visibility: string }>();

function hideTarget(target: HTMLElement): () => void {
  let state = hiddenTargets.get(target);
  if (!state) {
    state = { flights: 0, visibility: target.style.visibility };
    hiddenTargets.set(target, state);
  }
  state.flights++;
  target.style.visibility = "hidden";
  return () => {
    if (--state.flights === 0) {
      target.style.visibility = state.visibility;
      hiddenTargets.delete(target);
    }
  };
}

/**
 * Fly one gem to a mounted destination. Pass an attached button containing a
 * GemStone to inherit its color and pose, or a viewport rect captured before
 * removing the source. The returned handle settles on landing, snap or cancellation.
 */
export function flyGemToTarget(
  fromElOrRect: GemFlightSource,
  toEl: GemFlightSource,
  options: FlyGemOptions = {},
): GemFlightHandle {
  const sourceGem = isElement(fromElOrRect) ? inspectGemElement(fromElOrRect) : null;
  const targetGem = isElement(toEl) ? inspectGemElement(toEl) : null;
  const color = normalizeGemColor(
    options.color ?? sourceGem?.getColorIndex() ?? targetGem?.getColorIndex() ?? 0,
  );
  const variant = options.variant ?? "to-dish";
  const toDish = variant === "to-dish";
  const fromDish = variant === "to-bank";
  const firstCue = fromDish ? "return" : "lift";
  const arrivalCue = toDish ? "land" : firstCue;
  const source = measure(sourceGem?.element ?? fromElOrRect);
  const destination = targetGem?.element ?? toEl;
  const initialTarget = measure(destination);
  const duration = options.duration ?? (fromDish ? 330 : variant === "to-seat" ? 450 : 410);
  const media = typeof window !== "undefined" ? window.matchMedia?.(REDUCED_MOTION) : undefined;

  let resolveFinished!: () => void;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  let settled = false;
  let frame = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ghost: HTMLDivElement | undefined;
  let restoreTarget: (() => void) | undefined;

  function settle(landed: boolean, playArrival: boolean) {
    if (settled) return;
    settled = true;
    if (frame) cancelAnimationFrame(frame);
    clearTimeout(timer);
    media?.removeEventListener?.("change", handleMotionChange);
    ghost?.remove();
    restoreTarget?.();
    resolveFinished();
    if (playArrival && options.playSound) {
      gemSound(color, arrivalCue, { muted: options.muted });
    }
    if (landed) options.onLand?.();
  }

  function handleMotionChange(event: MediaQueryListEvent) {
    if (event.matches) settle(true, toDish || !frame);
  }

  const handle = { finished, cancel: () => settle(false, false) };

  if (typeof document === "undefined" || media?.matches ||
      !source || !initialTarget || !Number.isFinite(duration) || duration <= 0) {
    queueMicrotask(() => settle(true, true));
    return handle;
  }

  if (options.hideTargetUntilLand && destination instanceof HTMLElement) {
    restoreTarget = hideTarget(destination);
  }
  media?.addEventListener?.("change", handleMotionChange);

  const slot = options.slotIndex ?? 0;
  const fromPose = options.fromPose ?? sourceGem?.getPose() ?? defaultGemPose(color, fromDish, slot);
  const toPose = targetGem?.getPose() ?? defaultGemPose(color, toDish, slot);
  const fromAngle = options.fromAngle ?? sourceGem?.getAngleDeg() ?? gemFallbackAngle(color, fromDish, slot);
  const toAngle = options.restAngle ?? targetGem?.getAngleDeg() ?? gemFallbackAngle(color, toDish, slot);
  const arc = options.arcLift ?? (fromDish ? 18 : 26);
  const renderSize = Math.max(source.size, initialTarget.size);
  // Start in the same rendering mode as a mounted source. Bare rects use the target preference.
  const useWebgl = options.useWebgl ?? sourceGem?.isWebglActive() ?? targetGem?.isWebglActive() ?? true;
  if (useWebgl) void loadGemRenderer();

  function startFlight() {
    if (media?.matches || !source || !initialTarget) {
      settle(true, true);
      return;
    }

    const layer = document.createElement("div");
    ghost = layer;
    layer.dataset.gemFlight = "";
    layer.setAttribute("aria-hidden", "true");
    Object.assign(layer.style, {
      position: "fixed",
      left: "0",
      top: "0",
      zIndex: "7",
      pointerEvents: "none",
      willChange: "transform",
    });

    const renderer = useWebgl ? getGemRenderer() : undefined;
    let canvas = renderer ? document.createElement("canvas") : null;
    if (canvas && !renderer?.renderGemToCanvas(canvas, color, fromPose, renderSize)) canvas = null;

    function showStone() {
      const visual = canvas ?? new Image();
      if (visual instanceof HTMLImageElement) {
        visual.src = gemImagePath(color);
        visual.alt = "";
        visual.draggable = false;
      }
      Object.assign(visual.style, {
        width: "100%",
        height: "100%",
        display: "block",
        objectFit: "contain",
      });
      layer.replaceChildren(visual);
    }

    function draw(x: number, y: number, size: number, angle: number, lift: number) {
      layer.style.width = layer.style.height = `${size}px`;
      layer.style.transform =
        `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%) rotate(${angle}deg)`;
      layer.style.filter = `drop-shadow(0 ${2 + 5 * lift}px ${3 + 5 * lift}px #362a1a47)`;
    }

    showStone();
    draw(source.x, source.y, source.size, canvas ? 0 : fromAngle, 0);
    document.body.append(layer);
    if (options.playSound) gemSound(color, firstCue, { muted: options.muted });

    const startedAt = performance.now();
    function tick(now: number) {
      if (settled || !source || !initialTarget) return;
      const progress = Math.min(1, Math.max(0, (now - startedAt) / duration));
      if (media?.matches || progress === 1) {
        settle(true, toDish);
        return;
      }
      const t = daylightEase(progress);
      const target = measure(destination) ?? initialTarget;
      const lift = 4 * t * (1 - t);
      if (canvas && renderer) {
        const pose = renderer.interpolateGemPose(fromPose, toPose, t, lift);
        if (!renderer.renderGemToCanvas(canvas, color, pose, renderSize)) {
          canvas = null;
          showStone();
        }
      }
      draw(
        source.x + (target.x - source.x) * t,
        source.y + (target.y - source.y) * t - arc * lift,
        source.size + (target.size - source.size) * t + 4 * lift,
        canvas ? 0 : fromAngle + (toAngle - fromAngle) * t + 6 * lift,
        lift,
      );
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
  }

  if (options.delay && options.delay > 0) timer = setTimeout(startFlight, options.delay);
  else startFlight();
  return handle;
}

export interface GlideCardOptions {
  duration?: number;
  direction?: "down" | "up";
  reducedMotion?: boolean;
  hideTarget?: HTMLElement | null;
  onArrive?: () => void;
}

export interface CardGlideHandle {
  finished: Promise<void>;
  cancel: () => void;
}

function cardGlideEase(progress: number): number {
  if (progress <= 0 || progress >= 1) return progress;
  let lower = 0;
  let upper = 1;
  for (let step = 0; step < 15; step++) {
    const t = (lower + upper) / 2;
    const inv = 1 - t;
    const x = 3 * inv * inv * t * 0.22 + 3 * inv * t * t * 0.24 + t ** 3;
    if (x < progress) lower = t;
    else upper = t;
  }
  const t = (lower + upper) / 2;
  const inv = 1 - t;
  return 3 * inv * inv * t * 0.86 + 3 * inv * t * t + t ** 3;
}

function normalizeBox(rect: RectLike | null | undefined) {
  if (!rect) return null;
  const left = rect.left ?? rect.x ?? 0;
  const top = rect.top ?? rect.y ?? 0;
  const { width, height } = rect;
  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return {
    left,
    top,
    width,
    height,
    cx: left + width / 2,
    cy: top + height / 2,
  };
}

/**
 * Smoothly glide a floating card clone between two viewport rects (FLIP).
 * Respects prefers-reduced-motion, returns a cancelable handle, and guarantees
 * the floating DOM node is removed and hidden target restored on settle/cancel/error.
 */
export function glideCardBetween(
  fromRect: RectLike,
  toRect: RectLike,
  cloneEl: HTMLElement,
  options: GlideCardOptions = {},
): CardGlideHandle {
  const from = normalizeBox(fromRect);
  const to = normalizeBox(toRect);
  const duration = options.duration ?? 350;
  const direction = options.direction ?? "down";
  const media =
    typeof window !== "undefined" ? window.matchMedia?.(REDUCED_MOTION) : undefined;

  let resolveFinished!: () => void;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  let settled = false;
  let frame = 0;
  let waapi: Animation | null = null;
  let restoreTarget: (() => void) | undefined;

  function settle(arrived: boolean) {
    if (settled) return;
    settled = true;
    if (frame) cancelAnimationFrame(frame);
    if (waapi) {
      try {
        waapi.cancel();
      } catch {
        // Ignore cleanup races.
      }
      waapi = null;
    }
    media?.removeEventListener?.("change", handleMotionChange);
    cloneEl.remove();
    restoreTarget?.();
    resolveFinished();
    if (arrived) options.onArrive?.();
  }

  function handleMotionChange(event: MediaQueryListEvent) {
    if (event.matches) settle(true);
  }

  const handle: CardGlideHandle = {
    finished,
    cancel: () => settle(false),
  };

  if (
    typeof document === "undefined" ||
    !from ||
    !to ||
    !Number.isFinite(duration) ||
    duration <= 0
  ) {
    cloneEl.remove();
    queueMicrotask(() => settle(true));
    return handle;
  }

  const reduced = options.reducedMotion === true || media?.matches === true;

  try {
    if (options.hideTarget instanceof HTMLElement) {
      restoreTarget = hideTarget(options.hideTarget);
    }
    if (!reduced) media?.addEventListener?.("change", handleMotionChange);

    cloneEl.dataset.cardGlide = "";
    cloneEl.setAttribute("aria-hidden", "true");
    cloneEl.inert = true;
    Object.assign(cloneEl.style, {
      position: "fixed",
      left: "0",
      top: "0",
      margin: "0",
      zIndex: "18",
      pointerEvents: "none",
      boxSizing: "border-box",
      transformOrigin: "center center",
      willChange: "transform, width, height, opacity",
      transition: "none",
      animation: "none",
    });

    if (reduced) {
      const reducedDuration = Math.max(240, Math.min(340, duration));
      const scaleX = from.width / Math.max(to.width, 1);
      const scaleY = from.height / Math.max(to.height, 1);
      const dx = to.cx - from.cx;
      const dy = to.cy - from.cy;
      const dist = Math.hypot(dx, dy);
      const maxGlide = 200;
      const ratio = dist > maxGlide ? maxGlide / dist : 1;
      const startX = to.cx - dx * ratio;
      const startY = to.cy - dy * ratio;
      cloneEl.style.width = `${to.width}px`;
      cloneEl.style.height = `${to.height}px`;
      cloneEl.style.boxShadow = "0 4px 12px rgba(42, 28, 14, 0.2)";
      document.body.append(cloneEl);
      if (typeof cloneEl.animate === "function") {
        waapi = cloneEl.animate(
          [
            {
              offset: 0,
              opacity: 0.15,
              transform: `translate3d(${startX - to.width / 2}px, ${startY - to.height / 2}px, 0) scale(${scaleX.toFixed(4)}, ${scaleY.toFixed(4)})`,
            },
            {
              offset: 0.25,
              opacity: 0.92,
              transform: `translate3d(${(startX + (to.cx - startX) * 0.32) - to.width / 2}px, ${(startY + (to.cy - startY) * 0.32) - to.height / 2}px, 0) scale(${(scaleX + (1 - scaleX) * 0.35).toFixed(4)}, ${(scaleY + (1 - scaleY) * 0.35).toFixed(4)})`,
            },
            {
              offset: 1,
              opacity: 0.98,
              transform: `translate3d(${to.cx - to.width / 2}px, ${to.cy - to.height / 2}px, 0) scale(1, 1)`,
            },
          ],
          {
            duration: reducedDuration,
            easing: "cubic-bezier(0.22, 1, 0.36, 1)",
            fill: "both",
          },
        );
        waapi.finished.then(
          () => settle(true),
          () => settle(false),
        );
        return handle;
      }
      setTimeout(() => settle(true), reducedDuration);
      return handle;
    }

    const arcLift = direction === "up" ? 14 : 10;
    const peakTilt = direction === "up" ? 1.5 : -1.8;

    const draw = (progress: number) => {
      const t = cardGlideEase(progress);
      const lift = 4 * t * (1 - t);
      const cx = from.cx + (to.cx - from.cx) * t;
      const cy = from.cy + (to.cy - from.cy) * t - arcLift * lift;
      const width = from.width + (to.width - from.width) * t;
      const height = from.height + (to.height - from.height) * t;
      const scale = 1 + 0.045 * lift;
      const tilt = peakTilt * Math.sin(progress * Math.PI);
      const blur = Math.round(6 + 22 * lift);
      const spreadY = Math.round(3 + 14 * lift);
      const shadowAlpha = (0.18 + 0.16 * lift).toFixed(2);

      cloneEl.style.width = `${width}px`;
      cloneEl.style.height = `${height}px`;
      cloneEl.style.transform = `translate3d(${cx - width / 2}px, ${cy - height / 2}px, 0) scale(${scale.toFixed(4)}) rotate(${tilt.toFixed(2)}deg)`;
      cloneEl.style.boxShadow = `0 ${spreadY}px ${blur}px rgba(42, 28, 14, ${shadowAlpha}), 0 2px 6px rgba(42, 28, 14, 0.16)`;
    };

    draw(0);
    document.body.append(cloneEl);

    const startedAt = performance.now();
    const tick = (now: number) => {
      if (settled) return;
      try {
        const progress = Math.min(1, Math.max(0, (now - startedAt) / duration));
        if (media?.matches || progress >= 1) {
          settle(true);
          return;
        }
        draw(progress);
        frame = requestAnimationFrame(tick);
      } catch {
        settle(false);
      }
    };
    frame = requestAnimationFrame(tick);
  } catch {
    settle(false);
  }

  return handle;
}

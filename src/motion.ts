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

export const DAYLIGHT_GEM_EASING = "cubic-bezier(0.36, 0.08, 0.24, 1)";
export const CARD_GLIDE_EASING = "cubic-bezier(0.38, 0.04, 0.22, 1)";
const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.(REDUCED_MOTION).matches;
}

function cubicBezierSample(
  progress: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  let lower = 0;
  let upper = 1;
  for (let step = 0; step < 18; step++) {
    const t = (lower + upper) / 2;
    const inv = 1 - t;
    const x = 3 * inv * inv * t * x1 + 3 * inv * t * t * x2 + t ** 3;
    if (x < progress) lower = t;
    else upper = t;
  }
  const t = (lower + upper) / 2;
  const inv = 1 - t;
  return 3 * inv * inv * t * y1 + 3 * inv * t * t * y2 + t ** 3;
}

function daylightEase(progress: number): number {
  return cubicBezierSample(progress, 0.36, 0.08, 0.24, 1);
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
  delay?: number;
  direction?: "down" | "up" | "fade-out";
  /** End rotation in degrees. A 90° turn swaps the clone's base width/height at rest. */
  endRotation?: number;
  reducedMotion?: boolean;
  zIndex?: number;
  slotKey?: string;
  hideTarget?: HTMLElement | null;
  onArrive?: () => void;
}

export interface CardGlideHandle {
  finished: Promise<void>;
  cancel: () => void;
  getCurrentRect: () => DOMRect | null;
}

export function cardGlideEase(progress: number): number {
  return cubicBezierSample(progress, 0.38, 0.04, 0.22, 1);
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
 * Pure GPU composited (transform + opacity only), gentle-start easing,
 * respects prefers-reduced-motion, returns a cancelable handle with live rect
 * query for mid-flight interruption, and guarantees cleanup on settle/cancel.
 */
export function glideCardBetween(
  fromRect: RectLike,
  toRect: RectLike,
  cloneEl: HTMLElement,
  options: GlideCardOptions = {},
): CardGlideHandle {
  const from = normalizeBox(fromRect);
  const to = normalizeBox(toRect);
  const direction = options.direction ?? "down";
  const delay = Math.max(0, Number.isFinite(options.delay) ? Number(options.delay) : 0);
  const duration =
    options.duration ??
    (direction === "fade-out" ? 220 : direction === "down" ? 390 : 370);
  const media =
    typeof window !== "undefined" ? window.matchMedia?.(REDUCED_MOTION) : undefined;

  let resolveFinished!: () => void;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waapi: Animation | null = null;
  let restoreTarget: (() => void) | undefined;

  function settle(arrived: boolean) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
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
    getCurrentRect: () => (cloneEl.isConnected ? cloneEl.getBoundingClientRect() : null),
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
  const endRotation = Number.isFinite(options.endRotation) ? Number(options.endRotation) : 0;
  const rotatedQuarterTurn = Math.abs(((endRotation % 180) + 180) % 180 - 90) < 0.01;

  try {
    if (options.hideTarget instanceof HTMLElement) {
      restoreTarget = hideTarget(options.hideTarget);
    }
    if (!reduced) media?.addEventListener?.("change", handleMotionChange);

    cloneEl.dataset.cardGlide = direction;
    if (options.slotKey) cloneEl.dataset.cardGlideKey = options.slotKey;
    cloneEl.setAttribute("aria-hidden", "true");
    cloneEl.inert = true;

    const baseWidth = direction === "fade-out" ? from.width : rotatedQuarterTurn ? to.height : to.width;
    const baseHeight = direction === "fade-out" ? from.height : rotatedQuarterTurn ? to.width : to.height;
    const baseZIndex = String(options.zIndex ?? (direction === "down" ? 22 : 18));

    Object.assign(cloneEl.style, {
      position: "fixed",
      left: "0",
      top: "0",
      width: `${baseWidth}px`,
      height: `${baseHeight}px`,
      margin: "0",
      zIndex: baseZIndex,
      pointerEvents: "none",
      boxSizing: "border-box",
      contain: "layout style paint",
      transformOrigin: "center center",
      willChange: "transform, opacity",
      transition: "none",
      animation: "none",
      boxShadow: reduced
        ? "0 4px 12px rgba(42, 28, 14, 0.18)"
        : "0 10px 22px rgba(42, 28, 14, 0.24), 0 2px 6px rgba(42, 28, 14, 0.14)",
    });

    if (direction === "fade-out") {
      const fadeDuration = reduced ? Math.min(200, duration) : duration;
      const startTx = from.cx - baseWidth / 2;
      const startTy = from.cy - baseHeight / 2;
      cloneEl.style.transform = `translate3d(${startTx}px, ${startTy}px, 0) scale(1)`;
      document.body.append(cloneEl);
      if (typeof cloneEl.animate === "function") {
        waapi = cloneEl.animate(
          [
            {
              offset: 0,
              opacity: 1,
              transform: `translate3d(${startTx}px, ${startTy}px, 0) scale(1)`,
            },
            {
              offset: 1,
              opacity: 0,
              transform: reduced
                ? `translate3d(${startTx}px, ${startTy}px, 0) scale(1)`
                : `translate3d(${startTx}px, ${startTy + 6}px, 0) scale(0.94)`,
            },
          ],
          {
            duration: fadeDuration,
            delay,
            easing: CARD_GLIDE_EASING,
            fill: "both",
          },
        );
        waapi.finished.then(
          () => settle(true),
          () => settle(false),
        );
      } else {
        timer = setTimeout(() => settle(true), fadeDuration + delay);
      }
      return handle;
    }

    const scaleX0 = from.width / Math.max(baseWidth, 1);
    const scaleY0 = from.height / Math.max(baseHeight, 1);

    if (reduced) {
      const reducedDuration = Math.max(260, Math.min(320, duration));
      const dx = to.cx - from.cx;
      const dy = to.cy - from.cy;
      const dist = Math.hypot(dx, dy);
      const maxGlide = 220;
      const ratio = dist > maxGlide ? maxGlide / dist : 1;
      const startX = to.cx - dx * ratio;
      const startY = to.cy - dy * ratio;
      const startTransform = `translate3d(${(startX - baseWidth / 2).toFixed(2)}px, ${(startY - baseHeight / 2).toFixed(2)}px, 0) scale(${scaleX0.toFixed(4)}, ${scaleY0.toFixed(4)}) rotate(0deg)`;
      cloneEl.style.transform = startTransform;
      cloneEl.style.opacity = "0.22";
      document.body.append(cloneEl);
      if (typeof cloneEl.animate === "function") {
        waapi = cloneEl.animate(
          [
            {
              offset: 0,
              opacity: 0.22,
              transform: startTransform,
            },
            {
              offset: 0.28,
              opacity: 0.94,
              transform: `translate3d(${(startX + (to.cx - startX) * 0.26 - baseWidth / 2).toFixed(2)}px, ${(startY + (to.cy - startY) * 0.26 - baseHeight / 2).toFixed(2)}px, 0) scale(${(scaleX0 + (1 - scaleX0) * 0.28).toFixed(4)}, ${(scaleY0 + (1 - scaleY0) * 0.28).toFixed(4)}) rotate(${(endRotation * 0.16).toFixed(2)}deg)`,
            },
            {
              offset: 1,
              opacity: 1,
              transform: `translate3d(${(to.cx - baseWidth / 2).toFixed(2)}px, ${(to.cy - baseHeight / 2).toFixed(2)}px, 0) scale(1, 1) rotate(${endRotation.toFixed(2)}deg)`,
            },
          ],
          {
            duration: reducedDuration,
            delay,
            easing: CARD_GLIDE_EASING,
            fill: "both",
          },
        );
        waapi.finished.then(
          () => settle(true),
          () => settle(false),
        );
      } else {
        timer = setTimeout(() => settle(true), reducedDuration + delay);
      }
      return handle;
    }

    const arcLift = direction === "up" ? 13 : 9;
    const peakTilt = direction === "up" ? 1.4 : -1.6;
    const steps = 24;
    const frames: Keyframe[] = [];
    for (let i = 0; i <= steps; i++) {
      const raw = i / steps;
      const t = cardGlideEase(raw);
      const lift = 4 * t * (1 - t);
      const cx = from.cx + (to.cx - from.cx) * t;
      const cy = from.cy + (to.cy - from.cy) * t - arcLift * lift;
      const boost = 1 + 0.036 * lift;
      const sx = (scaleX0 + (1 - scaleX0) * t) * boost;
      const sy = (scaleY0 + (1 - scaleY0) * t) * boost;
      const tilt = peakTilt * Math.sin(raw * Math.PI) + endRotation * t;
      frames.push({
        offset: raw,
        opacity: 1,
        transform: `translate3d(${(cx - baseWidth / 2).toFixed(2)}px, ${(cy - baseHeight / 2).toFixed(2)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)}) rotate(${tilt.toFixed(2)}deg)`,
      });
    }

    cloneEl.style.transform = String(frames[0].transform);
    document.body.append(cloneEl);

    if (typeof cloneEl.animate === "function") {
      waapi = cloneEl.animate(frames, {
        duration,
        delay,
        easing: "linear",
        fill: "both",
      });
      waapi.finished.then(
        () => settle(true),
        () => settle(false),
      );
      // Safety net in case WAAPI never resolves in headless/backgrounded tabs.
      timer = setTimeout(() => settle(true), duration + delay + 350);
    } else {
      timer = setTimeout(() => settle(true), duration + delay);
    }
  } catch {
    settle(false);
  }

  return handle;
}

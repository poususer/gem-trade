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

export function flyGemsBatch(
  flights: readonly { from: GemFlightSource; to: GemFlightSource; options?: FlyGemOptions }[],
  staggerMs = 65,
): GemFlightHandle[] {
  return flights.map(({ from, to, options }, index) =>
    flyGemToTarget(from, to, {
      ...options,
      delay: (options?.delay ?? 0) + index * staggerMs,
    }),
  );
}

export function fly(
  event: { seat: number; type: string; cs?: number[]; target?: string },
  seats: HTMLElement | null,
) {
  if (!seats || prefersReducedMotion()) return;
  const end = seats.children[event.seat]?.getBoundingClientRect();
  if (!end || !event.target || !["buy", "reserve"].includes(event.type)) return;
  const id = CSS.escape(event.target);
  const source = document.querySelector(`[data-card="${id}"], [data-card-id="${id}"]`);
  if (!source) return;
  const from = source.getBoundingClientRect();
  const item = source.cloneNode(true) as HTMLElement;
  if (typeof item.animate !== "function") return;
  item.setAttribute("aria-hidden", "true");
  item.inert = true;
  Object.assign(item.style, {
    position: "fixed",
    pointerEvents: "none",
    left: `${from.x}px`,
    top: `${from.y}px`,
    width: `${from.width}px`,
    height: `${from.height}px`,
    zIndex: "7",
    margin: "0",
    animation: "none",
  });
  document.body.append(item);
  const dx = end.x + end.width / 2 - from.x - from.width / 2;
  const dy = end.y + end.height / 2 - from.y - from.height / 2;
  const animation = item.animate(
    [
      { transform: "translate(0, 0) scale(1)", opacity: 0.95 },
      { transform: `translate(${dx}px, ${dy}px) scale(.3)`, opacity: 0 },
    ],
    { duration: 480, easing: DAYLIGHT_GEM_EASING, fill: "both" },
  );
  animation.onfinish = animation.oncancel = () => item.remove();
}

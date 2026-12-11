import type { AnchorBox, TransitionEvent } from "./types";

const SEAT_ANCHOR_RE = /^seat:(\d+):(.+)$/;
const NOBLE_ANCHOR_RE = /^noble:(.+)$/;

function escapeAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, "\\$&");
}

function getDefaultRoot(root?: ParentNode | null): ParentNode | null {
  if (root) return root;
  return typeof document !== "undefined" ? document : null;
}

export function isVisibleRect(rect: Pick<DOMRectReadOnly, "left" | "top" | "width" | "height"> | null | undefined): boolean {
  if (!rect) return false;
  return (
    Number.isFinite(rect.left) &&
    Number.isFinite(rect.top) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0.5 &&
    rect.height > 0.5
  );
}

export function rectToAnchorBox(
  rect: Pick<DOMRectReadOnly, "left" | "top" | "width" | "height"> | null | undefined,
  element: HTMLElement | null = null,
  fallback = false,
): AnchorBox | null {
  if (!rect || !isVisibleRect(rect)) return null;
  return {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    cx: rect.left + rect.width / 2,
    cy: rect.top + rect.height / 2,
    fallback,
    element,
  };
}

export function measureAnchorElement(el: Element | null | undefined, fallback = false): AnchorBox | null {
  if (!(el instanceof HTMLElement) || !el.isConnected) return null;
  // Fast visibility check without forcing per-node getComputedStyle on hidden elements.
  if (el.style.visibility === "hidden" || el.style.display === "none") return null;
  const rect = el.getBoundingClientRect();
  if (!isVisibleRect(rect)) return null;
  if (el.offsetParent === null && typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return null;
    }
  }
  return rectToAnchorBox(rect, el, fallback);
}

function queryAnchorBox(root: ParentNode, id: string, fallback = false): AnchorBox | null {
  const selector = `[data-fly-anchor="${escapeAttrValue(id)}"]`;
  const candidates = root.querySelectorAll(selector);
  for (let i = 0; i < candidates.length; i++) {
    const box = measureAnchorElement(candidates[i], fallback);
    if (box) return box;
  }
  return null;
}

/**
 * Capture viewport-coordinate boxes ONLY for anchors referenced by incoming events.
 * Avoids scanning and forcing style/layout measurements on ~75 unrelated DOM anchors every turn.
 */
export function captureAnchorSnapshot(
  root?: ParentNode | null,
  events?: readonly TransitionEvent[],
): Map<string, AnchorBox> {
  const snapshot = new Map<string, AnchorBox>();
  const scope = getDefaultRoot(root);
  if (!scope) return snapshot;

  if (events && events.length > 0) {
    const keys = new Set<string>();
    for (const event of events) {
      keys.add(`seat:${event.seat}:badge`);
      for (const move of event.moves) {
        if (move.from) keys.add(move.from);
        if (move.to) keys.add(move.to);
        const seatFrom = SEAT_ANCHOR_RE.exec(move.from);
        if (seatFrom) keys.add(`seat:${seatFrom[1]}:badge`);
        const seatTo = SEAT_ANCHOR_RE.exec(move.to);
        if (seatTo) keys.add(`seat:${seatTo[1]}:badge`);
        if (NOBLE_ANCHOR_RE.test(move.from) || NOBLE_ANCHOR_RE.test(move.to)) {
          keys.add("noble:cabinet");
        }
      }
    }
    for (const id of keys) {
      const box = queryAnchorBox(scope, id, false);
      if (box) snapshot.set(id, box);
    }
    return snapshot;
  }

  const nodes = scope.querySelectorAll<HTMLElement>("[data-fly-anchor]");
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    const id = el.dataset.flyAnchor;
    if (!id || snapshot.has(id)) continue;
    const box = measureAnchorElement(el, false);
    if (box) snapshot.set(id, box);
  }
  return snapshot;
}

function fromSnapshot(snapshot: Map<string, AnchorBox> | undefined, id: string, fallback = false): AnchorBox | null {
  const cached = snapshot?.get(id);
  if (!cached || !isVisibleRect(cached)) return null;
  return fallback && !cached.fallback ? { ...cached, fallback: true } : cached;
}

function resolveDirect(
  id: string,
  root: ParentNode | null,
  snapshot: Map<string, AnchorBox> | undefined,
  preferSnapshot: boolean,
  fallback = false,
): AnchorBox | null {
  if (preferSnapshot) {
    const snap = fromSnapshot(snapshot, id, fallback);
    if (snap) return snap;
  }
  if (root) {
    const live = queryAnchorBox(root, id, fallback);
    if (live) return live;
  }
  if (!preferSnapshot) {
    const snap = fromSnapshot(snapshot, id, fallback);
    if (snap) return snap;
  }
  return null;
}

export interface ResolveAnchorOptions {
  root?: ParentNode | null;
  snapshot?: Map<string, AnchorBox>;
  preferSnapshot?: boolean;
}

export function resolveAnchor(id: string, options: ResolveAnchorOptions = {}): AnchorBox | null {
  if (!id) return null;
  const root = getDefaultRoot(options.root);
  const snapshot = options.snapshot;
  const preferSnapshot = options.preferSnapshot === true;

  const direct = resolveDirect(id, root, snapshot, preferSnapshot, false);
  if (direct) return direct;

  const seatMatch = SEAT_ANCHOR_RE.exec(id);
  if (seatMatch && seatMatch[2] !== "badge") {
    const badgeId = `seat:${seatMatch[1]}:badge`;
    const badgeBox = resolveDirect(badgeId, root, snapshot, preferSnapshot, true);
    if (badgeBox) return badgeBox;
  }

  const nobleMatch = NOBLE_ANCHOR_RE.exec(id);
  if (nobleMatch && nobleMatch[1] !== "cabinet") {
    const cabinetBox = resolveDirect("noble:cabinet", root, snapshot, preferSnapshot, true);
    if (cabinetBox) return cabinetBox;
    if (root) {
      const cameosEl = root.querySelector(".dl-cameos");
      const cameosBox = measureAnchorElement(cameosEl, true);
      if (cameosBox) return cameosBox;
    }
  }

  return null;
}

export function createAnchorResolver(
  getRoot?: () => ParentNode | null | undefined,
): (id: string, snapshot?: Map<string, AnchorBox>) => AnchorBox | null {
  return (id: string, snapshot?: Map<string, AnchorBox>) =>
    resolveAnchor(id, {
      root: getRoot ? getRoot() : undefined,
      snapshot,
    });
}

import { assetUrl } from "./asset-url";
import { gemCue, playCue, unlock } from "./audio";
import { CARD_GLIDE_EASING } from "./motion";
import type { Card, Player } from "./types";

export const GOLD = 5;
export const GEM_TINTS = ["#e04b63", "#4a88e0", "#3fb98c", "#cfe0f4", "#b07ae0", "#f0c451"] as const;
export const GEM_IMAGES = ["ruby", "sapphire", "emerald", "moonstone", "amethyst", "gold"].map(
  (name) => assetUrl(`/gems/${name}.png`),
);

export function sumCounts(counts: readonly number[]): number {
  let total = 0;
  for (let i = 0; i < counts.length; i++) total += counts[i];
  return total;
}

export function calculateCardPayment(card: Card, buyer: Player) {
  const discounts = [0, 0, 0, 0, 0];
  const stones = [0, 0, 0, 0, 0];
  const gaps = [0, 0, 0, 0, 0];
  let goldRequired = 0;
  for (let color = 0; color < 5; color++) {
    const price = card.cost[color] ?? 0;
    const disc = Math.min(price, buyer.bonus[color] ?? 0);
    const payable = price - disc;
    const paid = Math.min(payable, buyer.chips[color] ?? 0);
    const gap = payable - paid;
    discounts[color] = disc;
    stones[color] = paid;
    gaps[color] = gap;
    goldRequired += gap;
  }
  const gold = Math.min(goldRequired, buyer.chips[GOLD] ?? 0);
  return { discounts, stones, gaps, gold, missing: goldRequired - gold };
}

export function canAffordCard(card: Card, buyer: Player | undefined): boolean {
  if (!buyer) return false;
  let goldNeed = 0;
  const { bonus, chips } = buyer;
  const cost = card.cost;
  for (let color = 0; color < 5; color++) {
    const net = cost[color] - (bonus[color] ?? 0);
    if (net > 0) {
      const gap = net - (chips[color] ?? 0);
      if (gap > 0) goldNeed += gap;
    }
  }
  return goldNeed <= (chips[GOLD] ?? 0);
}

export function playCardGlideCue(muted: boolean | undefined, direction: "down" | "up", delay = 0) {
  if (muted || typeof AudioContext === "undefined") return;
  unlock();
  playCue(direction === "down" ? "card-glide-down" : "card-glide-up", { muted, delay });
}

export function playGemLandCue(muted: boolean | undefined, color: number, slot: number) {
  if (muted || typeof AudioContext === "undefined") return;
  unlock();
  gemCue(color, slot, { muted });
}

export function playDishCueSound(muted: boolean | undefined, cue: "dish-return" | "dish-clear") {
  if (muted || typeof AudioContext === "undefined") return;
  unlock();
  playCue(cue, { muted });
}

export function cloneCardNodeForGlide(source: HTMLElement): HTMLElement {
  const clone = source.cloneNode(true) as HTMLElement;
  clone.classList.remove("dl-inspected-slot");
  clone.classList.add("dl-card-ghost");
  clone.removeAttribute("data-card-slot");
  clone.removeAttribute("data-fly-anchor");
  clone.removeAttribute("aria-pressed");
  clone.removeAttribute("style");
  clone.querySelector(".dl-slot-label")?.remove();
  if (clone.classList.contains("dl-blind-peek")) {
    const face = clone.querySelector(".dl-blind-flip-back > *");
    const flip = clone.querySelector(".dl-blind-flip");
    if (face && flip) flip.replaceWith(face);
    clone.classList.remove("dl-blind-peek");
  }
  return clone;
}

export function triggerDishLandingEffect(
  dishButton: HTMLElement | null,
  color: number,
  reduced: boolean,
  dishRipples: Set<HTMLElement>,
) {
  if (!dishButton || !dishButton.isConnected) return;
  const tint = GEM_TINTS[color] ?? GEM_TINTS[0];

  if (!reduced && typeof dishButton.animate === "function") {
    dishButton.animate(
      [
        { offset: 0, transform: "translateY(0) scale(1)" },
        { offset: 0.28, transform: "translateY(3px) scale(0.88)" },
        { offset: 0.65, transform: "translateY(-2px) scale(1.08)" },
        { offset: 1, transform: "translateY(0) scale(1)" },
      ],
      { duration: 280, easing: "cubic-bezier(0.34, 1.56, 0.64, 1)" },
    );
  }

  const ring = document.createElement("span");
  ring.className = `dl-dish-ripple${reduced ? " dl-dish-ripple--soft" : ""}`;
  ring.setAttribute("aria-hidden", "true");
  ring.style.setProperty("--dl-ripple-tint", tint);
  dishButton.append(ring);
  dishRipples.add(ring);
  const cleanup = () => {
    ring.remove();
    dishRipples.delete(ring);
  };
  if (typeof ring.animate === "function") {
    const anim = ring.animate(
      reduced
        ? [
            { offset: 0, opacity: 0, transform: "translate(-50%, -50%) scale(0.7)" },
            { offset: 0.35, opacity: 0.85, transform: "translate(-50%, -50%) scale(1.05)" },
            { offset: 1, opacity: 0, transform: "translate(-50%, -50%) scale(1.22)" },
          ]
        : [
            { offset: 0, opacity: 0, transform: "translate(-50%, -50%) scale(0.4)" },
            { offset: 0.22, opacity: 0.92, transform: "translate(-50%, -50%) scale(0.86)" },
            { offset: 1, opacity: 0, transform: "translate(-50%, -50%) scale(1.55)" },
          ],
      { duration: reduced ? 300 : 420, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "both" },
    );
    anim.finished.catch(() => undefined).finally(cleanup);
  } else {
    setTimeout(cleanup, 360);
  }
}

export function captureDishButtonRects(panEl: HTMLElement | null, excludeId?: number): Map<number, DOMRect> {
  const rects = new Map<number, DOMRect>();
  if (!panEl) return rects;
  const buttons = panEl.querySelectorAll<HTMLElement>("button[data-dish-id]");
  for (let i = 0; i < buttons.length; i++) {
    const btn = buttons[i];
    const id = Number(btn.dataset.dishId);
    if (!Number.isFinite(id) || id === excludeId) continue;
    const rect = btn.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) rects.set(id, rect);
  }
  return rects;
}

export function runDishFlipAnimation(
  panEl: HTMLElement | null,
  prevRects: Map<number, DOMRect>,
  reduced: boolean,
) {
  if (!panEl || prevRects.size === 0) return;
  const buttons = panEl.querySelectorAll<HTMLElement>("button[data-dish-id]");
  for (let i = 0; i < buttons.length; i++) {
    const btn = buttons[i];
    const id = Number(btn.dataset.dishId);
    const prev = prevRects.get(id);
    if (!prev || typeof btn.animate !== "function") continue;
    const next = btn.getBoundingClientRect();
    const dx = prev.left - next.left;
    const dy = prev.top - next.top;
    if (Math.hypot(dx, dy) < 0.5) continue;
    btn.animate(
      [
        { transform: `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0)` },
        { transform: "translate3d(0, 0, 0)" },
      ],
      { duration: reduced ? 190 : 260, easing: CARD_GLIDE_EASING },
    );
  }
}

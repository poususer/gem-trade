import type { Card } from "./types";

// Same ordering as Card.bonus on the server.
const CARD_COLORS = ["red", "blue", "green", "white", "purple"] as const;
const NOBLE_PREFIXES = ["雕金师", "琉璃师", "镶嵌师", "星图师", "珠宝师"] as const;

export function cardArtUrl(card: Pick<Card, "tier" | "bonus">, horizontal = false): string {
  return `/window/card-t${card.tier + 1}-${CARD_COLORS[card.bonus]}${horizontal ? "-h" : ""}.webp`;
}

export function cardBackUrl(tier: number): string {
  return `/window/back-t${tier + 1}.webp`;
}

export function nobleArtUrl(id: string): string {
  return `/window/noble-${id}.webp`;
}

// Claimed nobles are sent as names in Player.honors.
export function honorArtUrl(name: string): string | undefined {
  const prefix = name.slice(0, -2);
  const index = NOBLE_PREFIXES.findIndex((candidate) => candidate === prefix);
  const suffix = name.slice(-2);
  if (index < 0 || (suffix !== "之印" && suffix !== "之徽")) return undefined;
  return nobleArtUrl(`g${index + (suffix === "之徽" ? 5 : 0)}`);
}

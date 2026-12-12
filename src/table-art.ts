import type { Card } from "./types";
import { assetUrl } from "./asset-url.ts";

// Same ordering as Card.bonus on the server.
const CARD_COLORS = ["red", "blue", "green", "white", "purple"] as const;
const NOBLE_NAMES = [
  "琉璃大公夫人",
  "红晶公爵",
  "翡翠女伯爵",
  "月白总督",
  "紫晶主教夫人",
  "雕金大师",
  "星图女爵",
  "海运大商",
  "珠宝鉴赏家",
  "金库执政官",
] as const;

export function cardArtUrl(card: Pick<Card, "tier" | "bonus">, horizontal = false): string {
  return assetUrl(`/window/card-t${card.tier + 1}-${CARD_COLORS[card.bonus]}${horizontal ? "-h" : ""}.webp`);
}

export function cardBackUrl(tier: number): string {
  return assetUrl(`/window/back-t${tier + 1}.webp`);
}

export function nobleArtUrl(id: string): string {
  return assetUrl(`/window/noble-${id}.webp`);
}

// Claimed nobles are sent as names in Player.honors.
export function honorArtUrl(name: string): string | undefined {
  const index = NOBLE_NAMES.findIndex((candidate) => candidate === name);
  return index < 0 ? undefined : nobleArtUrl(`g${index}`);
}

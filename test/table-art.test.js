import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createGame } from "../server/game.js";
import { cardArtUrl, cardBackUrl, honorArtUrl, nobleArtUrl } from "../src/table-art.ts";

async function readWebp(url) {
  const data = await readFile(new URL(`../public${url}`, import.meta.url));
  assert.equal(data.toString("ascii", 0, 4), "RIFF", url);
  assert.equal(data.toString("ascii", 8, 12), "WEBP", url);
  return data;
}

test("所有发展牌按级别和永久折扣色映射到 15 组横竖画作", async () => {
  const game = createGame();
  const colors = ["red", "blue", "green", "white", "purple"];
  const cards = [...game.market.flat(), ...game.decks.flat()];
  const assets = new Set();
  for (const card of cards) {
    const prefix = `/window/card-t${card.tier + 1}-${colors[card.bonus]}`;
    assert.equal(cardArtUrl(card), `${prefix}.webp`);
    assert.equal(cardArtUrl(card, true), `${prefix}-h.webp`);
    assets.add(cardArtUrl(card));
    assets.add(cardArtUrl(card, true));
  }
  assert.equal(assets.size, 30);
  await Promise.all([...assets].map(readWebp));
});

test("10 位贵族在柜台、飞行和以名字表示的已获印章中使用同一张透明椭圆图", async () => {
  const goals = new Map();
  for (let seed = 1; seed <= 24; seed++) {
    let value = seed;
    const game = createGame(() => {
      value = (1664525 * value + 1013904223) >>> 0;
      return value / 2 ** 32;
    });
    for (const goal of game.goals) goals.set(goal.id, goal.name);
  }
  assert.equal(goals.size, 10);
  for (let i = 0; i < 10; i++) {
    const id = `g${i}`;
    const url = `/window/noble-${id}.webp`;
    assert.equal(nobleArtUrl(id), url);
    assert.equal(honorArtUrl(goals.get(id)), url);
    const data = await readWebp(url);
    assert.equal(data.toString("ascii", 12, 16), "VP8X", url);
    assert.ok(data[20] & 0x10, `${url} 需要透明通道`);
  }
});

test("三个牌堆和盲留牌按级别映射到独立牌背", async () => {
  for (let tier = 0; tier < 3; tier++) {
    const url = `/window/back-t${tier + 1}.webp`;
    assert.equal(cardBackUrl(tier), url);
    await readWebp(url);
  }
});

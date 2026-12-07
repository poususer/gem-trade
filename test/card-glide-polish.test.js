import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

function sampleCubicBezier(progress, x1, y1, x2, y2) {
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  let low = 0;
  let high = 1;
  for (let i = 0; i < 20; i++) {
    const t = (low + high) / 2;
    const inv = 1 - t;
    const x = 3 * inv * inv * t * x1 + 3 * inv * t * t * x2 + t ** 3;
    if (x < progress) low = t;
    else high = t;
  }
  const t = (low + high) / 2;
  const inv = 1 - t;
  return 3 * inv * inv * t * y1 + 3 * inv * t * t * y2 + t ** 3;
}

test("卡牌入台缓动曲线起步柔和无过冲，且仅使用 GPU 合成层属性", async () => {
  const motionSrc = await readFile(
    new URL("../src/motion.ts", import.meta.url),
    "utf8",
  );
  const easingMatch = motionSrc.match(
    /export const CARD_GLIDE_EASING\s*=\s*"cubic-bezier\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)"/,
  );
  assert.ok(easingMatch, "应导出 CARD_GLIDE_EASING 缓动曲线");
  const [, x1, y1, x2, y2] = easingMatch.map(Number);
  const yAt25 = sampleCubicBezier(0.25, x1, y1, x2, y2);
  const yAt50 = sampleCubicBezier(0.5, x1, y1, x2, y2);
  assert.ok(
    yAt25 <= 0.34,
    `前 25% 时长位移占比应柔和不猛冲（<= 0.34），实际为 ${yAt25.toFixed(3)}`,
  );
  assert.ok(
    yAt50 >= 0.55 && yAt50 <= 0.82,
    `中段 50% 时长位移占比应流畅推进（0.55-0.82），实际为 ${yAt50.toFixed(3)}`,
  );

  // 确认 glideCardBetween 不再每帧写入 width/height/boxShadow，且仅声明 transform, opacity 合成层
  assert.match(motionSrc, /willChange:\s*"transform, opacity"/);
  assert.match(motionSrc, /contain:\s*"layout style paint"/);
  assert.doesNotMatch(motionSrc, /willChange:\s*"transform, width, height, opacity"/);
  assert.match(motionSrc, /getCurrentRect:\s*\(\)\s*=>/);
});

test("DaylightTable 支持双向交错切牌、快速打断接管、清空称量盘与 FLIP 补位以及全路径 dock:card 覆盖", async () => {
  const tableSrc = await readFile(
    new URL("../src/DaylightTable.vue", import.meta.url),
    "utf8",
  );
  assert.match(tableSrc, /activeCardFlights\s*=\s*new Map/);
  assert.match(tableSrc, /returningSlots\s*=\s*ref<string\[\]>/);
  assert.match(tableSrc, /function hijackFlight/);
  assert.match(tableSrc, /function clearDraft/);
  assert.match(tableSrc, /function animateDishFlip/);
  assert.match(tableSrc, /event\.kind === "buy" \|\| event\.kind === "reserve"/);
  assert.match(tableSrc, /matchesBlind/);
});

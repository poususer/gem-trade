// 局势评估视觉对比方案的临时预览状态。拍板后整体删除本文件、切版浮标与落选方案。
import { reactive } from "vue";

export type WinRateVariant = "a" | "b" | "c";
export type WinRateDemo = "live" | "p2" | "p3" | "p4" | "think" | "fast" | "off";
type DemoKey = "p2" | "p3" | "p4";

export const WINRATE_VARIANTS: readonly { id: WinRateVariant; name: string; hint: string }[] = [
  { id: "a", name: "嵌宝铜轨", hint: "一条嵌满切面宝石的黄铜长轨，宝石越宽优势越大" },
  { id: "b", name: "怀表徽章", hint: "每席一枚黄铜怀表徽章，环弧越满胜面越大，居首者戴金钻" },
  { id: "c", name: "绒面悬针", hint: "墨绿绒面小橱窗：悬针天平量出你与最强对手的差距" },
];

export const WINRATE_DEMOS: readonly { id: WinRateDemo; label: string }[] = [
  { id: "live", label: "实况" },
  { id: "p2", label: "2人" },
  { id: "p3", label: "3人" },
  { id: "p4", label: "4人" },
  { id: "think", label: "推演中" },
  { id: "fast", label: "快评" },
  { id: "off", label: "已关闭" },
];

export const DEMO_NAMES = ["你", "沉香", "云岫", "墨阶"] as const;

const STORAGE_KEY = "gem-winrate-variant";

function loadVariant(): WinRateVariant {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === "a" || stored === "b" || stored === "c") return stored;
  } catch { /* 隐私模式下忽略 */ }
  return "a";
}

export const winratePreview = reactive({
  variant: loadVariant(),
  demo: "p4" as WinRateDemo,
  lastOn: "p4" as Exclude<WinRateDemo, "live" | "off">,
  panelOpen: true,
  barCollapsed: false,
  refreshing: false,
  turn: 1,
  rates: {
    p2: [58.3, 41.7],
    p3: [41.2, 33.5, 25.3],
    p4: [34.8, 28.1, 22.6, 14.5],
  } as Record<DemoKey, number[]>,
});

export function setWinRateVariant(variant: WinRateVariant) {
  winratePreview.variant = variant;
  try { localStorage.setItem(STORAGE_KEY, variant); } catch { /* 同上 */ }
}

export function setWinRateDemo(demo: WinRateDemo) {
  winratePreview.demo = demo;
  winratePreview.barCollapsed = false;
  winratePreview.refreshing = false;
  winratePreview.turn = 1;
  if (demo !== "live" && demo !== "off") winratePreview.lastOn = demo;
}

export function toggleDemoEnabled() {
  setWinRateDemo(winratePreview.demo === "off" ? winratePreview.lastOn : "off");
}

export function demoKey(): DemoKey {
  const demo = winratePreview.demo === "off" ? winratePreview.lastOn : winratePreview.demo;
  if (demo === "p2") return "p2";
  if (demo === "p3" || demo === "fast") return "p3";
  return "p4";
}

let refreshTimer = 0;

/** 模拟一次“重新推演”：先进入计算中，再换一组新数值并轮到下一席。 */
export function refreshDemo() {
  if (winratePreview.demo === "live" || winratePreview.demo === "off") return;
  window.clearTimeout(refreshTimer);
  winratePreview.refreshing = true;
  refreshTimer = window.setTimeout(() => {
    const key = demoKey();
    const current = winratePreview.rates[key];
    const raw = current.map((rate) => Math.max(4, rate + (Math.random() - 0.5) * 22));
    const total = raw.reduce((sum, rate) => sum + rate, 0);
    const next = raw.map((rate) => Math.round((rate / total) * 1000) / 10);
    next[0] = Math.round((100 - next.slice(1).reduce((sum, rate) => sum + rate, 0)) * 10) / 10;
    winratePreview.rates[key] = next;
    winratePreview.turn = (winratePreview.turn + 1) % next.length;
    winratePreview.refreshing = false;
  }, 1500);
}

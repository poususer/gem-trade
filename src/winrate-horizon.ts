// 横版局势评估的展示模型：把实况 / 演示数据统一整理成各视觉方案共用的只读视图。
import { formatWinRatePercent } from "./table-copy";

export interface HEntry {
  seat: number;
  name: string;
  isMe: boolean;
  isTurn: boolean;
  rate: number | null;
}

export interface HSeat {
  seat: number;
  index: number;
  name: string;
  isMe: boolean;
  isTurn: boolean;
  isLead: boolean;
  rate: number | null;
  rateText: string;
  /** 在整条轨道上占的份额（0-100，缺数据时均分） */
  widthPct: number;
  /** 与居首者的差（<=0，居首为 0） */
  behind: number | null;
  tone: number;
}

export type VerdictTone = "lead" | "even" | "trail";

export interface HView {
  enabled: boolean;
  collapsed: boolean;
  thinking: boolean;
  degraded: boolean;
  hasData: boolean;
  standalone: boolean;
  demo: boolean;
  seats: HSeat[];
  me: HSeat | null;
  /** 除己方外按评估从高到低排序 */
  rivals: HSeat[];
  /** 己方与最强对手的差距（正为领先） */
  gap: number | null;
  gapText: string;
  verdict: { label: string; tone: VerdictTone } | null;
  /** 悬针角度，-70 ~ 70 */
  gaugeAngle: number;
  aria: string;
  pulse: number;
}

export function signed(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  if (rounded === 0) return "±0.0";
  return `${rounded > 0 ? "+" : "−"}${Math.abs(rounded).toFixed(1)}`;
}

export function makeHorizontalView(args: {
  entries: HEntry[];
  label: string;
  enabled: boolean;
  collapsed: boolean;
  thinking: boolean;
  degraded: boolean;
  hasData: boolean;
  standalone: boolean;
  demo: boolean;
  pulse: number;
}): HView {
  const { entries, hasData } = args;
  const count = Math.max(1, entries.length);
  const rates = entries.map((entry) => (hasData ? entry.rate : null));
  const known = rates.filter((rate): rate is number => rate != null);
  const total = known.reduce((sum, rate) => sum + Math.max(0, rate), 0);
  const top = known.length ? Math.max(...known) : null;

  const seats: HSeat[] = entries.map((entry, index) => {
    const rate = rates[index];
    return {
      seat: entry.seat,
      index,
      name: entry.name,
      isMe: entry.isMe,
      isTurn: entry.isTurn,
      isLead: rate != null && top != null && rate === top && known.filter((r) => r === top).length === 1,
      rate,
      rateText: rate == null ? "--.-%" : formatWinRatePercent(rate),
      widthPct: rate == null || total <= 0 ? 100 / count : (Math.max(0, rate) / total) * 100,
      behind: rate == null || top == null ? null : rate - top,
      tone: entry.seat % 4,
    };
  });

  const me = seats.find((seat) => seat.isMe) ?? null;
  const rivals = seats
    .filter((seat) => !seat.isMe)
    .sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1));
  const bestRival = rivals.find((seat) => seat.rate != null) ?? null;
  const gap = me?.rate != null && bestRival?.rate != null ? me.rate - bestRival.rate : null;

  // 人数越少、同样差距越悬殊：阈值随人数收紧。
  const edge = 8 - Math.min(4, Math.max(2, count));
  const big = edge * 3.5;
  let verdict: HView["verdict"] = null;
  if (gap != null) {
    if (gap >= big) verdict = { label: "大优", tone: "lead" };
    else if (gap >= edge) verdict = { label: "领先", tone: "lead" };
    else if (gap > -edge) verdict = { label: "胶着", tone: "even" };
    else if (gap > -big) verdict = { label: "稍逊", tone: "trail" };
    else verdict = { label: "落后", tone: "trail" };
  }
  const full = big * 1.5;
  const gaugeAngle = gap == null ? 0 : Math.max(-70, Math.min(70, (gap / full) * 70));

  let aria: string;
  if (!args.enabled) aria = `${args.label}已关闭`;
  else if (!hasData) aria = `${args.label}推演中`;
  else {
    aria = `${args.label}（参考）：` + seats
      .map((seat) => `${seat.name}${seat.isMe ? "（你）" : ""} ${seat.rateText}`)
      .join("，");
  }

  return {
    enabled: args.enabled,
    collapsed: args.collapsed,
    thinking: args.thinking,
    degraded: args.degraded,
    hasData,
    standalone: args.standalone,
    demo: args.demo,
    seats,
    me,
    rivals,
    gap,
    gapText: gap == null ? "" : signed(gap),
    verdict,
    gaugeAngle,
    aria,
    pulse: args.pulse,
  };
}

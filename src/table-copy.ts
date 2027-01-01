import { LOCAL_AI_TIERS, WINRATE_DEPTH_PROFILES, localAiLabel } from "../server/local-ai-catalog.js";
import type { ModelGroup } from "./model-search";
import { colors, labels, standaloneBuild, type Action, type AiFault, type Card, type FirstPlayerMode, type Game, type GoalSlot, type ModelChoice, type PlayerCount, type ReserveCard, type ReturnSuggestion, type Seat, type WinRateAnalysis, type WinRateCandidate } from "./types";

/**
 * 横竖双模牌桌共用的文案表与格式化函数。
 * 统一「筹码/宝石」「已取下检视」「规则指南」「席位条」「对手详情」等文稿，
 * 确保横版（DaylightTable）与竖版（PortraitTable）改动一处同步生效。
 */

export const GRADES = ["Ⅰ", "Ⅱ", "Ⅲ"] as const;
export const NOBLE_FAME_TEXT = "声望 3";
export const NOBLE_FAME_BADGE = "★3";
export const NOBLE_TIP = "集齐以下已购发展牌提供的永久折扣（不消耗宝石筹码），回合结束时该贵族自动来访并赠予 3 点声望。";
export const ALPHAZERO_ANALYSIS_LABEL = "AlphaZero 胜率分析";
export const ALPHAZERO_ASSESSMENT_REFERENCE = "胜率分析（参考）";
export const ALPHAZERO_ASSESSMENT_NOTE =
  "由神经网络与 MCTS 推演得到，仅供局势参考，不等同于校准后的统计胜率。";

export const RULE_STRATEGY_GROUP: ModelGroup = {
  label: "内置策略（规则脚本）",
  options: LOCAL_AI_TIERS.filter(({ engine }) => engine === "rule").map(({ id, label }) => ({
    value: `builtin:${id}`,
    label,
  })),
};
export const ALPHAZERO_GROUP: ModelGroup = {
  label: "AlphaZero（按搜索步数）",
  options: LOCAL_AI_TIERS.filter(({ engine }) => engine === "alphazero").map(({ id, label }) => ({
    value: `builtin:${id}`,
    label,
  })),
};
export const LOCAL_AI_GROUP: ModelGroup = {
  label: "本地对手（内置策略 / AlphaZero）",
  options: LOCAL_AI_TIERS.map(({ id, label }) => ({ value: `builtin:${id}`, label })),
};
export const LOCAL_AI_LADDER = LOCAL_AI_TIERS.map(({ label }) => label).join(" → ");

export function formatThoughtModel(model: string): string {
  return LOCAL_AI_TIERS.find(({ id }) => id === model)?.label ?? model;
}

export function rescueModelGroups(choices: readonly ModelChoice[], fault: AiFault | null): ModelGroup[] {
  const external: ModelGroup = { options: [] };
  const local: ModelGroup = { label: LOCAL_AI_GROUP.label, options: [] };
  for (const { provider, model } of choices) {
    if (provider === fault?.provider && model === fault.model) continue;
    const value = `${provider}:${model}`;
    if (provider === "builtin") {
      local.options.push({ value, label: localAiLabel(model) });
    } else {
      external.options.push({ value, label: `${labels[provider]} · ${model}` });
    }
  }
  return [external, local].filter(({ options }) => options.length > 0);
}

export type TableNotice = {
  kind: "turn" | "warn" | "hint";
  title: string;
  detail?: string;
  mark?: string;
  suffix?: string;
  gem?: string;
};

const turnNotice = (title: string, detail: string, mark: string): TableNotice => ({ kind: "turn", title, detail, mark });
const warning = (title: string, detail?: string, mark?: string): TableNotice => ({ kind: "warn", title, detail, mark });
const hintNotice = (title: string, detail?: string): TableNotice => ({ kind: "hint", title, detail });

export const TABLE_COPY = {
  brand: {
    title: "璀璨宝石",
    developer: "保修仔",
    roundLabel: (round: number) => `第 ${round} 轮`,
  },
  sections: {
    seats: "玩家席位",
    market: "发展牌",
    bank: "宝石池",
    nobles: "贵族",
    workbench: "推拉工作台",
    rail: "玩家与对手信息",
    reserves: "我的预留",
  },
  layout: {
    toPortrait: "切换竖版",
    toPortraitTitle: "切换到竖卡牌桌",
    toHorizontal: "切换横版",
    toHorizontalTitle: "切换到横版牌桌",
  },
  buttons: {
    buy: "购买",
    backToTake: "返回取石",
    cancelBlind: "取消盲留",
    confirmTake: "确认拿取",
    clear: "清空",
    pass: "跳过回合",
    returnChipPrefix: "归还 · 持有 ",
    claimNoble: "领取贵族",
    backToLobby: "返回大厅",
    playAgain: "再开一局",
    close: "关闭",
    confirm: "确定",
    cancel: "取消",
    restartFull: "重开一局",
    endFull: "提前结束",
    rules: "玩法指南",
    aiAway: "交给 AI 托管",
    aiBack: "接回操作",
    results: "对局结算",
    log: "行动记录",
    mute: "静音",
    unmute: "开启声音",
    menuWithIcon: "☰ 牌桌菜单",
    menuAria: "牌桌菜单",
  },
  host: {
    controlsTitle: standaloneBuild ? "对局控制" : "房主控制",
    restartTitle: "保留当前席位配置，立刻重开一局",
    endTitle: "按当前声望提前结束并结算",
    confirmRestart: "确认重开新局？",
    confirmEnd: "提前结束并结算？",
    waitHostRestart: "等待房主重开",
  },
  anim: {
    title: "动画风格",
    gpuDegraded: "GPU 已降级为 DOM 流光",
  },
  cards: {
    fame: (score: number) => "声望 " + score,
    bonusTitle: (color: number) => "永久" + colors[color] + "折扣",
    free: "免费",
  },
  slots: {
    inspecting: "已取下检视",
    confirming: "确认中",
    reserveFullPill: "满 3/3",
    reserveFullTitle: "预留槽已满 3/3",
    deckRemaining: (count: number) => `余 ${count}`,
  },
  actionPending: "正在提交行动，请稍候",
  dock: {
    dishTitle: "称量盘",
    undoStone: (color: number) => "撤回" + colors[color],
    reserveStoneLabel: "预留",
    dishEmpty: "待取石",
    dishSelected: (count: number) => `已选 ${count} 枚`,
    reserveModePrompt: "点市场明牌检视并预留；点左侧牌堆移入称量盘确认盲留。",
    reserveModePromptNoGold: "场上已无黄金，本次预留不会获得黄金：点市场明牌或左侧牌堆进入确认。",
    reserveTargetHighlighted: "预留目标已高亮：点市场明牌检视并预留；点左侧牌堆移入称量盘确认盲留。",
    reserveTargetHighlightedNoGold: "场上已无黄金，本次预留不会获得黄金：点市场明牌或左侧牌堆进入确认。",
    goldReserveButtonTitle: "点击开启预留模式：点明牌预留或点牌堆盲留",
    paymentAria: "付款折抵",
    paymentGroups: {
      discounts: "永久折扣",
      stones: "彩石实付",
      gold: "黄金补差",
    },
    blindDockNote: (tier: number, remaining: number) =>
      `盲留 ${GRADES[tier]} 级牌堆顶牌（余 ${remaining} 张）· 牌面不可见`,
  },
  phases: {
    returnTitle: "归还筹码",
    returnGuide: (overflow: number) => `回合末最多持有 10 枚，还需归还 ${overflow} 枚。`,
    nobleTitle: "领取贵族",
    nobleGuide: "选择一位已达门槛的贵族。",
  },
  notices: {
    turn: (round: number) => turnNotice("轮到你了", `ROUND ${String(round).padStart(2, "0")} · 第 ${round} 轮`, "YOUR TURN"),
    hotseatTurn: (name: string, round: number) => turnNotice(`轮到 ${name} 了`, `ROUND ${String(round).padStart(2, "0")} · 同屏热座`, "PASS & PLAY"),
    noble: (seat: string, noble: string) => turnNotice("贵族来访 +3 声望", `${noble} · ${seat}`, "NOBLE VISIT"),
    finalRound: turnNotice("最后一轮", "已有席位达到 15 声望 · 完成本轮后结算", "FINAL ROUND"),
    back: turnNotice("已收回席位", "由你继续操作", "SEAT RECLAIMED"),
    reserveFull: warning("预留槽已满", "购买一张预留牌后可再预留", "3/3"),
    noGoldReserveMode: warning("场上已无黄金", "本次预留不会获得黄金，仅保留卡牌", "0 金"),
    noGoldBlindReserve: warning("场上已无黄金", "牌堆顶牌已放上称量盘，本次盲留不会获得黄金", "0 金"),
    noGoldReserveConfirm: warning("场上已无黄金", "本次留牌不会获得黄金，再次点击确认", "0 金"),
    pairShort: (color: number, count: number) => warning("同色余量不足 4 枚", `${colors[color]}拿取前有 ${count} 枚，本回合不能连拿两枚`),
    overflow: warning("持石超过 10 枚", "请先归还超出的宝石"),
    cannotBuy: (detail: string) => warning("宝石不足，无法购买", detail),
    emptyDeck: (tier: number) => warning("牌堆已空", `${GRADES[tier]} 级已无可盲留的发展牌`),
    notYourTurn: (detail: string) => warning("非你的回合，暂不可操作", detail),
    blocked: (detail: string) => warning("暂不可操作", detail),
    rejected: (detail: string) => warning("操作未完成", detail),
    rateLimited: (seconds?: number, detail?: string) =>
      warning(
        "操作过于频繁",
        detail || (seconds ? `请 ${Math.max(1, seconds)} 秒后重试` : "请稍后重试"),
      ),
    capacityFull: (detail?: string) =>
      warning("当前服务器繁忙", detail || "请稍后重试"),
    disconnected: warning("连接中断", "正在重连…"),
    connectionFailed: warning("连接失败", "请重试"),
    replaced: warning("连接已替换", "该席位已在其他页面连接"),
    aiFault: (seat: string, reason?: string) => warning("AI 行动暂停", reason
      ? `${seat} · ${reason}`
      : `${seat}的模型未能完成操作`),
    aiDegraded: (fallback?: string) => hintNotice(
      "付费模型暂不可用，已切换本地 AI 继续对局",
      fallback === "rule-bot" ? "当前由规则 AI 接管本回合" : "当前由 AlphaZero 轻量档接管本回合",
    ),
    paidAiUnavailable: "暂不可用",
    waitingReconnect: (seat: string) => warning("等待玩家重连", seat),
    waitHostStart: hintNotice("等待房主开启对局"),
    waitHostRestart: hintNotice("等待房主开始新一局"),
    configDenied: (detail?: string) => warning("模型配置不可用", detail || "仅本机回环地址可查看或修改模型配置"),
    configRemote: "模型密钥配置仅支持在宿主机本机（127.0.0.1）打开修改",
    configNeedModel: "外部大模型尚未配置，请由房主在宿主机本机（127.0.0.1）打开模型配置。内置策略与 AlphaZero 随时可用",
    lowStock: (gem: string): TableNotice => ({
      kind: "hint", title: "该色库存不足 4 枚", detail: "只能取 ", mark: "1", suffix: " 枚", gem,
    }),
    distinctOnly: hintNotice("每种颜色各限一枚", "请继续取不同色的宝石"),
    blindReserve: hintNotice("牌堆顶牌已放上称量盘", "请确认盲留"),
    copied: hintNotice("已复制邀请链接"),
    layout: (layout: "portrait" | "horizontal") => hintNotice(`已切换${layout === "portrait" ? "竖版" : "横版"}`),
    animation: (label: string) => hintNotice("已切换动画风格", label),
    mute: (muted: boolean) => hintNotice(muted ? "已开启静音" : "已关闭静音"),
    away: hintNotice("已交给 AI 托管"),
    restarted: hintNotice("已重开新局"),
    firstSeat: (name: string) => hintNotice("本局先手", `由「${name}」率先行动`),
    reopenedLobby: standaloneBuild ? hintNotice("已返回单机工坊") : hintNotice("已回到候场", "房主可开始新局"),
    hostHandoff: (notice: string) => hintNotice(notice, "房主交接"),
    hostTransfer: (seconds: number) => warning("房主暂时离线", `${Math.max(0, seconds)} 秒后自动移交房主`),
  },
  overlays: {
    seatTitle: "席位详情",
    nobleTitle: "贵族说明",
    modelTitle: "模型 API 配置",
    copyTitle: "手动复制邀请链接",
    copyHelp: "按 Ctrl+C / Cmd+C 或长按，复制下方已全选的邀请链接。",
    inviteLink: "邀请链接",
    selectLink: "全选链接",
    you: "你",
    first: "先手",
    seatTab: (name: string, score: number, own: boolean, first = false) =>
      `${name}，声望 ${score}${first ? "，本局先手" : ""}${own ? "，你的席位" : ""}`,
    prestige: "声望",
    winner: "本局胜者",
    rankings: "最终排名",
    viewTable: "查看牌桌",
    devCards: (count: number) => `发展牌 ${count}`,
    nobleCount: (count: number) => `贵族 ${count}`,
    logCount: (count: number) => `共 ${count} 条`,
    guideGoal: "谁先攒够 15 点声望就赢——买高分牌、吸引贵族 +3 声望，买下的牌会永久打折，越买越便宜",
    guideTurnTitle: "轮到你了，每回合只做 1 件事",
    guideTurnActions: [
      {
        number: "壹",
        title: "拿宝石",
        body: "拿 3 颗不同色，或某色余量 ≥4 时连拿 2 颗同色；最多留 10 颗。",
        gems: ["ruby", "sapphire", "emerald"],
      },
      {
        number: "贰",
        title: "买牌变强",
        body: "发绿光的就是现在买得起的；买下卡牌，下次购买永久减 1 颗卡牌右上角宝石颜色费用。",
        gems: ["moonstone", "ruby"],
      },
      {
        number: "叁",
        title: "预留 + 拿万能金",
        body: "预留 1 张牌，最多 3 张，同时白拿 1 颗可顶任意颜色的万能黄金。",
        gems: ["gold"],
      },
    ],
  },
  rules: {
    title: "玩法指南",
  },
  empty: {
    noLog: "暂无行动记录。",
    noNobles: "贵族均已到访",
    emptySeat: "空位",
  },
  rescue: {
    ariaLabel: "牌局救援",
    retrying: "正在重试当前模型…",
    retryModel: "重试当前模型",
    healthyModelsAria: "可切换的健康模型",
    selectModel: "选择可用模型",
    switchModel: "切换模型并继续",
    ruleTurn: "内置策略代打本回合",
    ruleGame: "内置策略托管剩余对局",
  },
  results: {
    title: "对局结算",
    review: "终局复盘",
    reviewTitle: "胜负手回看",
    viewResults: "查看结算",
    reviewHint: "终局复盘使用公开信息，关闭局内胜率分析也可使用。",
  },
  seatTray: {
    firstBadge: "先手",
    inspectHint: "点击查看对手详情",
    inspectSelfHint: "点击查看我的发展牌与预留",
    fame: (score: number) => `声望 ${score}`,
    boughtShort: (count: number) => `${count}牌`,
    boughtTitle: (count: number) => `已购发展牌 ${count} 张`,
    chipTitle: (color: number, count: number) => `${colors[color]}筹码 ${count}`,
    bonusTitle: (color: number, count: number) => `${colors[color]}永久折扣 ${count}`,
    reserveBacksTitle: (count: number) => `预留牌背 ${count}/3 张`,
    mobileTopChip: (color: number, count: number) => `最多持有：${colors[color]} ${count}`,
    mobileNoChip: "暂无筹码",
    mobileTopBonus: (color: number, count: number) => `最强折扣：${colors[color]} ${count}`,
    mobileNoBonus: "暂无折扣",
    mobileReserve: (count: number) => `预留 ${count}/3`,
    interruptAria: "打断思考并改由内置策略行动",
    interruptTitle: "打断当前模型思考，立即改由内置策略替代行动",
    interruptModalLabel: "打断并改由内置策略",
  },
  rivalModal: {
    tabsAria: "切换席位",
    fallbackName: "对手",
    bannerAria: "声望对照",
    selfScore: (score: number) => "你 · 声望 " + score,
    rivalScore: (score: number) => "对手 · 声望 " + score,
    boughtAria: (isSelf = false) => (isSelf ? "我的已购发展牌" : "对手已购发展牌公开卡廊"),
    boughtHeading: (isSelf = false) => (isSelf ? "已购发展牌 · 卡面" : "已购发展牌 · 公开卡面"),
    boughtCount: (count: number) => `${count} 张`,
    boughtColorGroupAria: (color: number, count: number) => `${colors[color]}发展牌 ${count} 张`,
    boughtEmpty: (hasBought: boolean, isSelf = false) =>
      `${isSelf ? "尚未购入发展牌" : "尚未公开购牌"}${hasBought ? "，等待状态同步…" : ""}`,
    reservesAria: (count: number, isSelf = false) =>
      `${isSelf ? "我的" : "对手"}预留牌 ${count} 张，上限 3 张`,
    reservesHeading: "预留牌 · 明留 / 盲留",
    visibleTag: "明留",
    blindTag: "盲留",
    honorsAria: (isSelf = false) => `${isSelf ? "我的" : "对手"}贵族印章与购牌收藏`,
    honorsHeading: "贵族印章",
    noHonors: "尚无贵族到访",
    emptySeal: "印",
  },
} as const;

export function formatSeatName(seatData?: Seat): string {
  if (!seatData || seatData.kind === "empty") return TABLE_COPY.empty.emptySeat;
  if (seatData.kind === "ai" && seatData.provider === "builtin") {
    const tier = localAiLabel(seatData.model);
    if (seatData.name !== tier && !seatData.name.startsWith(`${tier} `)) return `${seatData.name}（${tier}）`;
  }
  return seatData.name;
}

export function formatSeatStatus(seatData?: Seat): string {
  if (seatData?.kind === "human") {
    if (seatData.away) return seatData.awayModel?.provider === "builtin"
      ? `${localAiLabel(seatData.awayModel.model)}托管` : "AI 托管";
    if (!seatData.online) return "离线";
  }
  return "";
}

export function formatTurnStatus(params: {
  online: boolean;
  connectionStatus?: string;
  done?: boolean;
  hasFault: boolean;
  retrying?: boolean;
  waitingSeatName?: string | null;
  hasGame: boolean;
  busy?: boolean;
  turnSeatName?: string;
  thinkingModel?: string;
  isMyTurn: boolean;
  isAway: boolean;
  phase?: string;
}): string {
  if (!params.online) return params.connectionStatus || "连接中断，正在重连…";
  if (params.done) return "对局结束";
  if (params.hasFault) return params.retrying ? TABLE_COPY.rescue.retrying : "AI 行动暂停";
  if (params.waitingSeatName) return `等待 ${params.waitingSeatName} 重连`;
  if (!params.hasGame) return "";
  if (params.busy) {
    const name = params.turnSeatName ?? "";
    const model = params.thinkingModel;
    return `${name}${model && !name.includes(model) ? `（${model}）` : ""} 正在思考…`;
  }
  if (!params.isMyTurn) return `等待 ${params.turnSeatName ?? ""} 行动`;
  if (params.isAway) return "当前席位由 AI 托管";
  if (params.phase === "return") return TABLE_COPY.phases.returnTitle;
  if (params.phase === "goal") return TABLE_COPY.phases.nobleTitle;
  return "你的回合";
}

export function formatMainActionBlock(actionBlock: string, phase?: string): string {
  if (actionBlock) return actionBlock;
  if (phase === "return") return "请先归还超出的筹码";
  if (phase === "goal") return "请先选择一位贵族";
  return "";
}

export function formatHostTransferNotice(secondsLeft: number): string {
  return `房主已离线，${Math.max(0, secondsLeft)} 秒后自动移交房主`;
}

export function formatReservationLabel(goldBankCount: number, confirmingNoGold = false): string {
  if (goldBankCount > 0) return "预留 · 得 1 金";
  return confirmingNoGold ? "仍要预留（无黄金）" : "仅预留（无黄金）";
}

export function formatBlindReserveLabel(goldBankCount: number, confirmingNoGold = false): string {
  if (goldBankCount > 0) return "确认盲留 · 得 1 金";
  return confirmingNoGold ? "仍要盲留（无黄金）" : "确认盲留 · 仅预留";
}

export function formatReserveReadyHint(goldBankCount: number, confirmingNoGold = false): string {
  if (goldBankCount > 0) return "预留无需付款，可得 1 枚黄金。";
  return confirmingNoGold
    ? "场上已无黄金，本次留牌不会获得黄金，再次点击确认。"
    : "场上已无黄金，本次留牌不会获得黄金。";
}

export function formatReserveBlock(reserveFull: boolean, mainActionBlock: string): string {
  return reserveFull ? "预留已满 3/3" : mainActionBlock;
}

export function formatDeckTitle(params: {
  tier: number;
  canBlind: boolean;
  goldBankCount: number;
  reserveFull: boolean;
  deckCount: number;
  mainActionBlock: string;
}): string {
  if (params.canBlind) {
    return params.goldBankCount > 0
      ? `点击将 ${GRADES[params.tier]} 级顶牌移入称量盘确认盲留 · 得 1 枚黄金`
      : `点击将 ${GRADES[params.tier]} 级顶牌移入称量盘确认盲留（牌面不可见）`;
  }
  if (params.reserveFull) return TABLE_COPY.slots.reserveFullTitle;
  if (!params.deckCount) return `${GRADES[params.tier]} 级牌堆已空`;
  return params.mainActionBlock || "当前不能盲留这张牌";
}

export function formatDeckAriaLabel(tier: number, deckCount: number, canBlind: boolean): string {
  return `${GRADES[tier]} 级牌堆，剩余 ${deckCount} 张${canBlind ? "，点击移入称量盘确认盲留" : ""}`;
}

export function formatBlindDockAriaLabel(tier: number, deckCount: number): string {
  return `盲留 ${GRADES[tier]} 级牌，剩余 ${deckCount} 张`;
}

export function formatShortage(gaps: readonly number[], missing: number, goldUsed: number): string {
  if (!missing) return "";
  const gapParts = gaps.flatMap((count, color) => (count ? [`${colors[color]}×${count}`] : []));
  if (gapParts.length === 1) {
    const colorIndex = gaps.findIndex((count) => count > 0);
    return `还差 ${colors[colorIndex]}×${missing}`;
  }
  return goldUsed ? `还差 ${missing} 枚（可补 ${gapParts.join("、")}）` : `还差 ${gapParts.join("、")}`;
}

export function formatBuyBlock(mainActionBlock: string, shortage: string, hasBuyAction: boolean): string {
  return mainActionBlock || shortage || (!hasBuyAction ? "这张牌暂不可购买" : "");
}

export function formatSelectedReserveBlock(params: {
  reserveBlock: string;
  isBlindDeckEmpty: boolean;
  hasReserveAction: boolean;
}): string {
  return (
    params.reserveBlock ||
    (params.isBlindDeckEmpty ? "这个牌堆已空" : "") ||
    (!params.hasReserveAction ? "这张牌暂不可预留" : "")
  );
}

export function formatTakeGuide(params: {
  mainActionBlock: string;
  hasTakeActions: boolean;
  pairPicked: boolean;
  hasTakeChoice: boolean;
  draftLength: number;
  canPickFirstDraft: boolean;
  maxDistinct: number;
}): string {
  if (params.mainActionBlock) return params.mainActionBlock;
  if (!params.hasTakeActions) return "宝石池已没有可取的彩石，请选择其他行动。";
  if (params.pairPicked) return "同色两枚已选齐，可确认拿取或点盘中宝石撤回。";
  if (params.hasTakeChoice) {
    return params.draftLength === 1 && params.canPickFirstDraft
      ? "可确认拿取一枚，或再选一枚同色。"
      : "可确认拿取。点盘中宝石可撤回。";
  }
  if (!params.draftLength) {
    return params.maxDistinct < 3
      ? `池中只剩 ${params.maxDistinct} 种颜色，每色可拿一枚。`
      : "任拿 3 颗不同色宝石，或同色余量 ≥4 时连拿 2 颗。";
  }
  return params.draftLength === 1 && params.canPickFirstDraft
    ? "可再取一枚同色，或继续选其他颜色。"
    : `再选 ${params.maxDistinct - params.draftLength} 种不同颜色。`;
}

export function formatPickBlock(params: {
  color: number;
  mainActionBlock: string;
  pairPicked: boolean;
  draftLength: number;
  bankCount: number;
  colorDraftCount: number;
  takeGuide: string;
}): string {
  if (params.mainActionBlock) return params.mainActionBlock;
  if (params.pairPicked) return "已选两枚同色，本回合不能再拿第三枚。";
  if (params.draftLength === 3) return "称量盘已选满三枚。点盘中宝石可撤回。";
  if (!params.bankCount) return `${colors[params.color]}已取空。`;
  if (params.colorDraftCount && params.draftLength > 1) return "不同颜色各限一枚。点盘中宝石可撤回。";
  if (params.colorDraftCount && params.bankCount < 4) {
    return `${colors[params.color]}拿取前只有 ${params.bankCount} 枚，至少有 4 枚才能双取。`;
  }
  return params.takeGuide;
}

export function formatCostText(counts: readonly number[]): string {
  return counts.flatMap((count, color) => (count ? [`${colors[color]} ${count}`] : [])).join("、");
}

export function formatCardShortName(card: Card): string {
  const tier = GRADES[card.tier] ?? GRADES[0];
  const bonus = card.bonus >= 0 ? colors[card.bonus] : "发展";
  return `${tier}级 ${card.points}分 ${bonus}牌`;
}

export function formatCardAriaLabel(card: Card, affordable?: boolean): string {
  const cost = formatCostText(card.cost) || "免费";
  const bonus = card.bonus >= 0 ? `，永久${colors[card.bonus]}折扣` : "";
  const buyable = affordable ? "，可直接购买" : "";
  return `${formatCardShortName(card)}，声望 ${card.points}，原价 ${cost}${bonus}${buyable}`;
}

export function formatMarketCardTitle(card: Card, affordable: boolean): string {
  return affordable ? "绿光牌：现在就能买" : `${formatCardShortName(card)} · 点击检视`;
}

export function formatReserveCardTitle(card: ReserveCard, affordable: boolean): string {
  if (card.blind) {
    return affordable ? "绿光盲留牌：悬停翻看，现在就能买" : "盲留发展牌 · 悬停翻看 / 点击检视";
  }
  return affordable ? "绿光预留牌：现在就能买" : formatCardShortName(card);
}

export function formatReservePillText(reserveFull: boolean, count: number): string {
  return reserveFull ? TABLE_COPY.slots.reserveFullPill : `${count}/3`;
}

export function formatReservePillTitle(reserveFull: boolean, count: number): string {
  return reserveFull ? TABLE_COPY.slots.reserveFullTitle : `预留槽 ${count}/3`;
}

export function formatReservePillAria(reserveFull: boolean, count: number): string {
  return reserveFull ? "预留已满 3 张" : `已预留 ${count} 张，上限 3 张`;
}

export function formatBankStoneAria(params: {
  color: number;
  isGold: boolean;
  count: number;
  canPick: boolean;
}): string {
  if (params.isGold) {
    return `预留一张牌，${params.count ? `黄金 ${params.count}` : "无黄金"}`;
  }
  return `${colors[params.color]}，余 ${params.count} 枚${params.canPick ? "" : "，查看取石限制"}`;
}

export function formatBankStoneTitle(color: number, isGold: boolean): string {
  return isGold ? TABLE_COPY.dock.goldReserveButtonTitle : `${colors[color]} · 点击放入称量盘`;
}

export function formatBankStoneLabel(color: number, isGold: boolean, count: number): string {
  if (isGold) return `预留一张牌 · ${count ? `金 ${count}` : "无黄金"}`;
  return `${colors[color]} ×${count}`;
}

export function formatNobleRequirement(color: number, owned: number, required: number): string {
  return `${colors[color]}发展牌 · 已购 ${owned} / 需 ${required} 张`;
}

export function formatNobleAriaLabel(name: string): string {
  return `${name}，${NOBLE_FAME_TEXT}，查看领取门槛`;
}

export function formatClaimedNobleLabel(ownerName: string): string {
  return `已归 ${ownerName}`;
}

export function formatClaimedNobleAriaLabel(nobleName: string, ownerName: string): string {
  return `${nobleName}，已由 ${ownerName} 招揽`;
}

export function formatClaimedNobleTitle(nobleName: string, ownerName: string): string {
  return `${nobleName} · 已归 ${ownerName}`;
}

export function resolveNobleSlots(
  game: Pick<Game, "goals" | "goalSlots" | "players">,
): GoalSlot[] {
  if (Array.isArray(game.goalSlots) && game.goalSlots.length > 0) {
    return game.goalSlots;
  }
  const active: GoalSlot[] = (game.goals ?? []).map((goal) => ({
    ...goal,
    claimedBy: null,
  }));
  const targetCount = Math.min(10, Math.max(active.length, (game.players?.length ?? 0) + 1));
  if (active.length >= targetCount) return active;
  const claimed: GoalSlot[] = [];
  (game.players ?? []).forEach((player, seat) => {
    for (const honor of player.honors ?? []) {
      if (active.length + claimed.length >= targetCount) break;
      claimed.push({
        id: `claimed-${seat}-${claimed.length}`,
        name: honor,
        cost: [0, 0, 0, 0, 0],
        claimedBy: seat,
      });
    }
  });
  return [...active, ...claimed];
}

export function formatRecentAction(seatName: string, label: string): string {
  return `${seatName} · ${label}`;
}

export function formatRecentActionTitle(seatName?: string, label?: string): string {
  return seatName && label ? `最近：${seatName} · ${label}` : "展开行动记录";
}

export function formatPrestigeGap(scoreDiff: number): string {
  if (scoreDiff > 0) return `落后 ${scoreDiff}`;
  if (scoreDiff < 0) return `领先 ${-scoreDiff}`;
  return "持平 0";
}

export function formatVisibleReserveTitle(card: Card): string {
  return `${formatCardShortName(card)} · ${TABLE_COPY.rivalModal.visibleTag} · 声望 ${card.points}`;
}

export function formatBoughtCardTitle(card: Card): string {
  const price = card.cost.reduce((total, count) => total + count, 0);
  const cost = price ? `需 ${price} 宝石` : "免费";
  return `${formatCardShortName(card)} · 声望 ${card.points} · ${cost}`;
}

export function formatSeatAriaSummary(params: {
  name: string;
  score: number;
  totalChips: number;
  bought: number;
  reserveCount: number;
  statusText?: string;
  isSelf?: boolean;
  isFirst?: boolean;
}): string {
  const firstPart = params.isFirst ? "，本局先手" : "";
  const statusPart = params.statusText ? `，${params.statusText}` : "";
  const actionPart = `，${params.isSelf ? TABLE_COPY.seatTray.inspectSelfHint : TABLE_COPY.seatTray.inspectHint}`;
  return `${params.name}，声望 ${params.score}，筹码 ${params.totalChips} 枚，已购 ${params.bought} 张，预留 ${params.reserveCount} 张${firstPart}${statusPart}${actionPart}`;
}

export function formatSeatTitle(name: string, statusText?: string, isSelf?: boolean, isFirst?: boolean): string {
  const firstPart = isFirst ? ` · ${TABLE_COPY.seatTray.firstBadge}` : "";
  if (isSelf) {
    return `${name}${firstPart}${statusText ? ` · ${statusText}` : ""} · ${TABLE_COPY.seatTray.inspectSelfHint}`;
  }
  return `${name}${firstPart} · ${TABLE_COPY.seatTray.inspectHint}`;
}

export const FIRST_PLAYER_MODE_OPTIONS: ReadonlyArray<{
  readonly value: FirstPlayerMode;
  readonly label: string;
  readonly hint: string;
}> = [
  { value: "random", label: "随机先手", hint: "每局开局或再来一局时等概率抽取先手席位" },
  { value: "seat", label: "按座位顺序", hint: "每局固定由第 1 席率先行动" },
];

export const PLAYER_COUNT_OPTIONS: readonly PlayerCount[] = [2, 3, 4];

export const PLAYER_COUNT_RULES: Record<PlayerCount, { gems: number; nobles: number }> = {
  2: { gems: 4, nobles: 3 },
  3: { gems: 5, nobles: 4 },
  4: { gems: 7, nobles: 5 },
};

export function formatPlayerCountRuleHint(playerCount: number): string {
  const count = (playerCount === 2 || playerCount === 3 || playerCount === 4 ? playerCount : 4) as PlayerCount;
  const { gems, nobles } = PLAYER_COUNT_RULES[count];
  return `每色 ${gems} 宝石 · ${nobles} 位贵族`;
}

export const WINRATE_ENABLED_STORAGE_KEY = "atelier-winrate-enabled";

export type HorizontalWinRateStyle = "rail" | "medals";
export const HORIZONTAL_WINRATE_STYLES: readonly { id: HorizontalWinRateStyle; label: string }[] = [
  { id: "rail", label: "进度条" },
  { id: "medals", label: "怀表徽章" },
];
export const HORIZONTAL_WINRATE_STYLE_STORAGE_KEY = "atelier-winrate-horizontal-style";

export function readHorizontalWinRateStyle(): HorizontalWinRateStyle {
  try {
    return localStorage.getItem(HORIZONTAL_WINRATE_STYLE_STORAGE_KEY) === "medals" ? "medals" : "rail";
  } catch {
    return "rail";
  }
}

export function writeHorizontalWinRateStyle(style: HorizontalWinRateStyle): void {
  try {
    localStorage.setItem(HORIZONTAL_WINRATE_STYLE_STORAGE_KEY, style);
  } catch {
    // ignore storage errors
  }
}

export function readStandaloneWinRateEnabled(): boolean {
  try {
    return localStorage.getItem(WINRATE_ENABLED_STORAGE_KEY) !== "0";
  } catch {
    return true;
  }
}

export function writeStandaloneWinRateEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(WINRATE_ENABLED_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // ignore storage errors
  }
}

export function formatWinRatePercent(value: number): string {
  const num = Number(value);
  if (!Number.isFinite(num)) return "--.-%";
  const normalized = Math.abs(num) < 0.05 ? 0 : num;
  return `${normalized.toFixed(1)}%`;
}

export function formatWinRateDelta(delta: number): string {
  const num = Number(delta);
  if (!Number.isFinite(num)) return "0.0%";
  const rounded = Math.round(num * 10) / 10;
  if (rounded > 0) return `+${rounded.toFixed(1)}%`;
  if (rounded < 0) return `${rounded.toFixed(1)}%`;
  return "0.0%";
}

export function formatCandidateSource(source: WinRateCandidate["source"]): string {
  if (source === "mcts") return "树搜";
  if (source === "terminal") return "终局";
  return "浅评";
}

export function formatActionTypeLabel(type: string): string {
  switch (type) {
    case "buy": return "购买";
    case "take": return "拿取";
    case "reserve": return "预留";
    case "blind": return "盲留";
    case "return": return "归还";
    case "goal": return "贵族";
    case "pass": return "跳过";
    default: return type;
  }
}

export function formatWinRateMeta(meta: WinRateAnalysis["meta"]): string {
  if (meta.source === "terminal") return "终局精确结算";
  if (meta.source === "nn_only") return "神经网络快评（降级）";
  const simsText = `${meta.sims} 次推演 · ${meta.elapsedMs} ms`;
  return meta.degraded ? `${simsText} · 部分结果` : simsText;
}

export function isWinRateAnalysisMatching(
  analysis: WinRateAnalysis | null | undefined,
  game: Pick<Game, "gameId" | "seq"> | null | undefined,
  viewerSeat: number,
): boolean {
  return Boolean(
    analysis &&
    game &&
    analysis.gameId === game.gameId &&
    analysis.seq === game.seq &&
    analysis.viewerSeat === viewerSeat,
  );
}

export function groupLegalActionsForDropdown(actions: readonly Action[]): ModelGroup[] {
  const buckets: Array<{ label: string; types: Set<string>; options: { value: string; label: string }[] }> = [
    { label: "购买发展牌", types: new Set(["buy"]), options: [] },
    { label: "拿取宝石", types: new Set(["take"]), options: [] },
    { label: "预留 / 盲留", types: new Set(["reserve", "blind"]), options: [] },
    { label: "其他动作", types: new Set(["return", "goal", "pass"]), options: [] },
  ];
  for (const action of actions) {
    const bucket = buckets.find((entry) => entry.types.has(action.type)) ?? buckets[3];
    bucket.options.push({ value: action.id, label: action.label || action.id });
  }
  return buckets.filter((entry) => entry.options.length > 0).map(({ label, options }) => ({ label, options }));
}

export function findCandidateWinRate(
  analysis: WinRateAnalysis | null | undefined,
  actionId: string | undefined,
): WinRateCandidate | null {
  if (!analysis || !actionId) return null;
  if (analysis.queriedAction?.actionId === actionId) return analysis.queriedAction;
  return analysis.candidates.find((cand) => cand.actionId === actionId) ?? null;
}

export function formatWinRateDepthButton(depth: "fast" | "deep", overrideSims?: number): string {
  const profile = depth === "deep" ? WINRATE_DEPTH_PROFILES.deep : WINRATE_DEPTH_PROFILES.fast;
  const sims = Number.isFinite(overrideSims) && (overrideSims ?? 0) > 0 ? Math.trunc(overrideSims!) : profile.sims;
  return `${profile.label} (${sims})`;
}

export function formatFollowUpReturnHint(suggestion: ReturnSuggestion | null | undefined): string {
  if (!suggestion?.label) return "";
  return `随后${suggestion.label}`;
}

export function formatReturnPlanBanner(plan: ReturnSuggestion | null | undefined): string {
  if (!plan?.label) return "";
  return `AZ 推荐：${plan.label}`;
}

export function formatHoveredWinRateHint(
  analysis: WinRateAnalysis | null | undefined,
  entries: ReadonlyArray<{ prefix?: string; actionId?: string }>,
): string {
  if (!analysis) return "";
  const parts: string[] = [];
  for (const entry of entries) {
    const hit = findCandidateWinRate(analysis, entry.actionId);
    if (!hit) continue;
    const base = `${formatWinRatePercent(hit.winRate)} (${formatWinRateDelta(hit.delta)})`;
    const ret = formatFollowUpReturnHint(hit.followUpReturn);
    const summary = ret ? `${base} · ${ret}` : base;
    parts.push(entry.prefix ? `${entry.prefix} ${summary}` : summary);
  }
  return parts.length ? `AZ 评估：${parts.join(" · ")}` : "";
}

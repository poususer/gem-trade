import { defineAsyncComponent } from "vue";

export const LobbyView = defineAsyncComponent(() => import("./LobbyView.vue"));
export const PortraitTable = defineAsyncComponent(() => import("./PortraitTable.vue"));
export const DaylightTable = defineAsyncComponent(() => import("./DaylightTable.vue"));
export const TableStage = defineAsyncComponent(() => import("./TableStage.vue"));
export const ModelConfigModal = defineAsyncComponent(() => import("./ModelConfigModal.vue"));
export const AiTableControls = defineAsyncComponent(() => import("./AiTableControls.vue"));
export const GemStone = defineAsyncComponent(() => import("./GemStone.vue"));
export const TableRulebook = defineAsyncComponent(() => import("./TableRulebook.vue"));

let prefetched = false;

/** Gently warm lobby & preferred table chunks during idle time after first paint. */
export function prefetchGameViews(preferredLayout: "portrait" | "horizontal"): void {
  if (prefetched || typeof window === "undefined") return;
  prefetched = true;
  const run = () => {
    void import("./LobbyView.vue");
    void import("./TableStage.vue");
    void import("./GemStone.vue");
    void import("./AiTableControls.vue");
    if (preferredLayout === "horizontal") void import("./DaylightTable.vue");
    else void import("./PortraitTable.vue");
  };
  const ric = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number })
    .requestIdleCallback;
  if (typeof ric === "function") ric(run, { timeout: 2500 });
  else setTimeout(run, 1200);
}

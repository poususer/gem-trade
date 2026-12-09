<script setup lang="ts">
import { ref, watch } from "vue";
import type { ExternalProvider, ModelConfig, ProviderInfo } from "./types";
import "./daylight-lobby.css";

const props = defineProps<{
  open: boolean;
  notice?: string;
}>();

const emit = defineEmits<{
  close: [];
  denied: [message: string];
}>();

interface ProviderDraft {
  url: string;
  model: string;
  models: string;
  apiKey: string;
  clearKey: boolean;
}

const providerIds: ExternalProvider[] = ["bailian", "ollama"];
const providerTitles: Record<ExternalProvider, string> = {
  bailian: "阿里云百炼 API",
  ollama: "Docker Ollama",
};

const persist = ref(true);
const busy = ref(false);
const refreshing = ref(false);
const msg = ref("");
const error = ref("");
const config = ref<ModelConfig | null>(null);
const draft = ref<Record<ExternalProvider, ProviderDraft>>({
  bailian: { url: "", model: "", models: "", apiKey: "", clearKey: false },
  ollama: { url: "", model: "", models: "", apiKey: "", clearKey: false },
});

function applyConfig(data: ModelConfig) {
  config.value = data;
  for (const id of providerIds) {
    const p = data.providers?.[id];
    if (!p) continue;
    draft.value[id] = {
      url: p.url || "",
      model: p.model || "",
      models: (p.models || []).join(", "),
      apiKey: "",
      clearKey: false,
    };
  }
}

function statusLabel(p: ProviderInfo): string {
  if (p.status === "ok") return "已连接";
  if (p.status === "error") return "连接失败";
  if (p.status === "unconfigured") return "未配置";
  return "待检测";
}

async function loadConfig() {
  error.value = "";
  msg.value = "";
  try {
    const response = await fetch("/api/model-config", { cache: "no-store" });
    const data = await response.json().catch(() => ({}));
    if (response.status === 403) {
      emit("denied", data.error || "仅本机可查看或修改模型配置");
      emit("close");
      return;
    }
    if (!response.ok) throw Error(data.error || "读取模型配置失败");
    applyConfig(data);
  } catch (e) {
    error.value = e instanceof Error ? e.message : "读取模型配置失败";
  }
}

async function refreshOnly() {
  if (busy.value || refreshing.value) return;
  refreshing.value = true;
  error.value = "";
  msg.value = "正在刷新连接状态与模型列表…";
  try {
    const response = await fetch("/api/model-config/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 403) {
      emit("denied", data.error || "仅本机可刷新模型配置");
      emit("close");
      return;
    }
    if (!response.ok) throw Error(data.error || "刷新检测失败");
    applyConfig(data);
    msg.value = "已完成连接检测与模型刷新";
  } catch (e) {
    msg.value = "";
    error.value = e instanceof Error ? e.message : "刷新检测失败";
  } finally {
    refreshing.value = false;
  }
}

function buildPayload() {
  const bailianDraft = draft.value.bailian;
  const bailian: Record<string, unknown> = {
    url: bailianDraft.url.trim(),
    model: bailianDraft.model.trim(),
    models: bailianDraft.models
      .split(/[,\n]/)
      .map((item) => item.trim())
      .filter(Boolean),
  };
  if (bailianDraft.clearKey) {
    bailian.clearKey = true;
  } else if (bailianDraft.apiKey.trim()) {
    bailian.apiKey = bailianDraft.apiKey.trim();
  }

  const ollamaDraft = draft.value.ollama;
  const ollama: Record<string, unknown> = {
    url: ollamaDraft.url.trim(),
    model: ollamaDraft.model.trim(),
  };

  return { bailian, ollama };
}

async function saveAndRefresh() {
  if (busy.value || refreshing.value) return;
  busy.value = true;
  error.value = "";
  msg.value = "正在保存配置并检测连接…";
  try {
    let response = await fetch("/api/model-config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        providers: buildPayload(),
        persist: persist.value,
      }),
    });
    let data = await response.json().catch(() => ({}));
    if (response.status === 403) {
      emit("denied", data.error || "仅本机可修改模型配置");
      emit("close");
      return;
    }
    if (!response.ok) throw Error(data.error || "保存模型配置失败");

    response = await fetch("/api/model-config/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    data = await response.json().catch(() => ({}));
    if (!response.ok) throw Error(data.error || "连接检测失败");

    applyConfig(data);
    msg.value = persist.value
      ? "已保存并写回本机 .env，候场选座列表已同步更新"
      : "已在当前服务生效，候场选座列表已同步更新";
  } catch (e) {
    msg.value = "";
    error.value = e instanceof Error ? e.message : "保存模型配置失败";
  } finally {
    busy.value = false;
  }
}

function pickDefaultModel(id: ExternalProvider, modelName: string) {
  draft.value[id].model = modelName;
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) loadConfig();
  },
  { immediate: true },
);
</script>

<template>
  <div v-if="open" class="shade daylight-config" @click.self="emit('close')">
    <section
      class="modal configModal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="model-config-title"
    >
      <div class="configTitlebar">
        <h2 id="model-config-title">模型 API 配置</h2>
        <button type="button" class="close" @click="emit('close')">关闭</button>
      </div>
      <p class="configHint">
        仅本机回环访问可修改。API Key 仅保存在本机服务端，界面只显示脱敏标识；保存后候场席位模型列表立即生效。
      </p>

      <div
        v-if="notice || (config && !config.providers.bailian?.available && !config.providers.ollama?.available)"
        class="configMsg"
        role="status"
      >
        {{ notice || "外部大模型暂未就绪：请配置阿里云百炼 API Key 或启动本机 Ollama 服务；内置规则 AI 随时可用。" }}
      </div>

      <div v-if="error" class="configError" role="alert">{{ error }}</div>
      <div v-if="msg" class="configMsg" role="status">{{ msg }}</div>

      <div v-if="!config" class="configLoading">正在读取本机模型配置…</div>
      <template v-else>
        <div class="configgrid">
          <article
            v-for="id in providerIds"
            :key="id"
            class="providerCard"
          >
            <template v-if="config.providers[id]">
              <div class="providerHead">
                <h3>{{ providerTitles[id] }}</h3>
                <span class="badge" :class="config.providers[id].status">
                  {{ statusLabel(config.providers[id]) }}
                  <template v-if="config.providers[id].latencyMs != null">
                    · {{ config.providers[id].latencyMs }} ms
                  </template>
                </span>
              </div>

              <p class="providerMeta">
                {{ config.providers[id].message || "尚未检测连接" }}
              </p>

              <label>
                服务地址
                <input
                  v-model="draft[id].url"
                  spellcheck="false"
                  :placeholder="
                    id === 'bailian'
                      ? 'https://dashscope.aliyuncs.com/compatible-mode/v1'
                      : 'http://127.0.0.1:11435'
                  "
                />
              </label>

              <label>
                默认模型
                <input
                  v-model="draft[id].model"
                  spellcheck="false"
                  :placeholder="id === 'bailian' ? 'qwen4-max' : 'qwen3.5:4b'"
                />
              </label>

              <template v-if="id === 'bailian'">
                <label>
                  可选模型清单（逗号或换行分隔）
                  <textarea
                    v-model="draft.bailian.models"
                    rows="3"
                    spellcheck="false"
                    placeholder="qwen4-max, glm-5.4, kimi-k3.1-pro..."
                  ></textarea>
                </label>

                <label>
                  API Key
                  <input
                    v-model="draft.bailian.apiKey"
                    type="password"
                    autocomplete="off"
                    :disabled="draft.bailian.clearKey"
                    :placeholder="
                      config.providers.bailian.hasKey
                        ? `留空保留已配置 Key（${config.providers.bailian.keyHint}）`
                        : '输入阿里云百炼 API Key'
                    "
                  />
                </label>

                <label
                  v-if="config.providers.bailian.hasKey"
                  class="clearKeyCheck"
                >
                  <input
                    type="checkbox"
                    v-model="draft.bailian.clearKey"
                    @change="
                      if (draft.bailian.clearKey) draft.bailian.apiKey = '';
                    "
                  />
                  <span>清除已保存的 Key（当前：{{ config.providers.bailian.keyHint }}）</span>
                </label>
              </template>

              <p v-else class="providerHint">
                模型列表自动从 Docker Ollama 的 <code>/api/tags</code> 发现，点击下方模型可设为默认模型。
              </p>

              <div class="modelchipsWrap">
                <span class="chipsLabel">
                  {{
                    id === "bailian"
                      ? `当前已生效模型（${config.providers[id].models.length}）`
                      : `已发现对话模型（${config.providers[id].models.length}）`
                  }}
                </span>
                <div class="modelchips">
                  <button
                    v-for="m in config.providers[id].models"
                    :key="m"
                    type="button"
                    class="chipBtn"
                    :class="{ active: draft[id].model === m }"
                    @click="pickDefaultModel(id, m)"
                  >
                    {{ m }}
                  </button>
                  <span
                    v-if="!config.providers[id].models.length"
                    class="empty"
                  >
                    {{ id === "ollama" ? "未检测到 Ollama 对话模型，请确认服务已启动" : "尚未配置可用模型清单" }}
                  </span>
                </div>
              </div>
            </template>
          </article>
        </div>

        <div class="configbar">
          <label class="check">
            <input type="checkbox" v-model="persist" />
            <span>同步写入本机 .env（已被 Git 忽略）</span>
          </label>
          <div class="configActions">
            <button
              type="button"
              :disabled="busy || refreshing"
              @click="refreshOnly"
            >
              {{ refreshing ? "检测中…" : "刷新检测" }}
            </button>
            <button
              type="button"
              class="saveConfigBtn"
              :disabled="busy || refreshing"
              @click="saveAndRefresh"
            >
              {{ busy ? "保存检测中…" : "保存并检测" }}
            </button>
          </div>
        </div>
      </template>
    </section>
  </div>
</template>

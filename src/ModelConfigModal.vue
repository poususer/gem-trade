<script setup lang="ts">
import BrassDialog from "./BrassDialog.vue";
import ThemeDropdown from "./ThemeDropdown.vue";
import { TABLE_COPY, type TableNotice } from "./table-copy";
import { ref, watch } from "vue";
import type { ExternalProvider, ModelConfig, ProviderInfo } from "./types";
import "./daylight-lobby.css";

const props = defineProps<{ open: boolean; notice?: string }>();
const emit = defineEmits<{ close: []; denied: [message: string]; notice: [notice: TableNotice] }>();

interface ProviderDraft {
  url: string;
  model: string;
  models: string[];
  apiKey: string;
  clearKey: boolean;
  selectionEdited: boolean;
  defaultEdited: boolean;
}

const providerIds: ExternalProvider[] = ["bailian", "ollama"];
const providerTitles = { bailian: "阿里云百炼 API", ollama: "Docker Ollama" };
function emptyDraft(): ProviderDraft {
  return { url: "", model: "", models: [], apiKey: "", clearKey: false, selectionEdited: false, defaultEdited: false };
}

const draft = ref({ bailian: emptyDraft(), ollama: emptyDraft() });
const config = ref<ModelConfig | null>(null);
const persist = ref(true);
const loading = ref(false);
const busy = ref(false);
const refreshing = ref(false);

function applyConfig(data: ModelConfig) {
  config.value = data;
  for (const id of providerIds) {
    const p = data.providers[id];
    draft.value[id] = {
      url: p.url, model: p.model, models: [...p.models], apiKey: "", clearKey: false,
      selectionEdited: false, defaultEdited: false,
    };
  }
}

function modelGroups(p: ProviderInfo, entry: ProviderDraft) {
  return [{ options: [...new Set([...p.catalog, ...entry.models])]
    .map((model) => ({ value: model, label: model })) }];
}

function toggleModel(entry: ProviderDraft, model: string) {
  entry.selectionEdited = true;
  entry.models = entry.models.includes(model)
    ? entry.models.filter((value) => value !== model)
    : [...entry.models, model];
  if (!entry.models.includes(entry.model)) entry.model = entry.models[0] ?? "";
}

function selectDefault(entry: ProviderDraft, model: string) {
  entry.defaultEdited = true;
  entry.model = model;
}

function statusLabel(p: ProviderInfo): string {
  return { ok: "已连接", error: "连接失败", unconfigured: "未配置", unknown: "待检测" }[p.status];
}

function feedback(title: string, detail?: string) {
  if (props.open) emit("notice", { kind: "hint", title, detail });
}

function showError(e: unknown, fallback: string) {
  if (props.open) emit("notice", TABLE_COPY.notices.rejected(e instanceof Error ? e.message : fallback));
}

async function request(path: string, fallback: string, method = "GET", body?: object): Promise<ModelConfig | null> {
  const response = await fetch("/api/model-config" + path, {
    method,
    cache: "no-store",
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 403) {
    emit("denied", data.error || "仅本机可查看或修改模型配置");
    emit("close");
    return null;
  }
  if (!response.ok) throw Error(data.error || fallback);
  return data;
}

async function loadConfig() {
  if (loading.value || busy.value || refreshing.value) return;
  loading.value = true;
  try {
    const data = await request("", "读取模型配置失败");
    if (!data) return;
    applyConfig(data);
    if (providerIds.every((id) => !data.providers[id].available)) {
      feedback("外部大模型暂未就绪",
        props.notice || "请配置阿里云百炼 API Key 或启动本机 Ollama 服务。内置规则 AI 随时可用。");
    }
  } catch (e) {
    showError(e, "读取模型配置失败");
  } finally {
    loading.value = false;
  }
}

async function refreshOnly(provider?: ExternalProvider) {
  if (busy.value || refreshing.value || loading.value) return;
  refreshing.value = true;
  try {
    const data = await request("/refresh", "刷新检测失败", "POST", { provider });
    if (!data) return;
    config.value = data;
    for (const id of providerIds) {
      const entry = draft.value[id];
      if (entry.selectionEdited) continue;
      entry.models = [...data.providers[id].models];
      if (!entry.defaultEdited || !entry.models.includes(entry.model)) entry.model = data.providers[id].model;
    }
    feedback("已刷新连接与模型目录", provider ? data.providers[provider].message : undefined);
  } catch (e) {
    showError(e, "刷新检测失败");
  } finally {
    refreshing.value = false;
  }
}

async function saveAndRefresh() {
  if (busy.value || refreshing.value || loading.value) return;
  busy.value = true;
  try {
    const providers: Partial<Record<ExternalProvider, object>> = {};
    for (const id of providerIds) {
      const entry = draft.value[id];
      providers[id] = {
        url: entry.url.trim(),
        ...(entry.selectionEdited ? { models: entry.models, model: entry.model } : {}),
        ...(entry.defaultEdited ? { model: entry.model } : {}),
        ...(entry.clearKey ? { clearKey: true } : entry.apiKey.trim() ? { apiKey: entry.apiKey.trim() } : {}),
      };
    }
    const saved = await request("", "保存模型配置失败", "PUT", { providers, persist: persist.value });
    if (!saved) return;
    applyConfig(saved);
    const refreshed = await request("/refresh", "连接检测失败", "POST", {});
    if (!refreshed) return;
    applyConfig(refreshed);
    feedback("已保存模型配置", persist.value
      ? "已写回本机配置，候场选座列表已同步更新"
      : "候场选座列表已同步更新");
  } catch (e) {
    showError(e, "保存模型配置失败");
  } finally {
    busy.value = false;
  }
}

watch(() => props.open, (isOpen) => { if (isOpen) void loadConfig(); }, { immediate: true });
</script>

<template>
  <BrassDialog :open="open" :title="TABLE_COPY.overlays.modelTitle" @close="emit('close')">
    <form class="brass-config" autocomplete="off" @submit.prevent="saveAndRefresh">
      <p class="configHint">API Key 仅保存在本机服务端。保存后，勾选的模型会出现在候场选座列表中。</p>
      <div v-if="loading" class="configLoading" aria-live="polite">正在读取本机模型配置…</div>
      <button v-else-if="!config" type="button" @click="loadConfig">重新读取配置</button>
      <template v-else>
        <div class="configgrid">
          <article v-for="(entry, id) in draft" :key="id" class="providerCard">
            <div class="providerHead">
              <h3>{{ providerTitles[id] }}</h3>
              <span class="providerStatus" :class="config.providers[id].status">
                {{ statusLabel(config.providers[id]) }}
                <template v-if="config.providers[id].latencyMs != null">
                  · {{ config.providers[id].latencyMs }} ms
                </template>
              </span>
            </div>
            <p class="providerMeta">{{ config.providers[id].message }}</p>

            <label>
              服务地址
              <input v-model="entry.url" spellcheck="false" :disabled="busy"
                :placeholder="id === 'bailian' ? 'https://dashscope.aliyuncs.com/compatible-mode/v1' : 'http://127.0.0.1:11435'" />
            </label>
            <template v-if="id === 'bailian'">
              <label>
                API Key
                <input
                  v-model="entry.apiKey" type="password" autocomplete="off"
                  :disabled="busy || entry.clearKey"
                  :placeholder="config.providers[id].hasKey ? '留空保留已配置 Key' : '输入阿里云百炼 API Key'"
                />
              </label>
              <label v-if="config.providers[id].hasKey" class="clearKeyCheck">
                <input v-model="entry.clearKey" type="checkbox" :disabled="busy"
                  @change="entry.apiKey = entry.clearKey ? '' : entry.apiKey" />
                <span>清除已保存的 Key（当前：{{ config.providers[id].keyHint }}）</span>
              </label>
            </template>

            <div class="providerField">
              <span>生效模型</span>
              <ThemeDropdown
                inline :label="providerTitles[id] + ' 生效模型'" placeholder="勾选模型"
                :groups="modelGroups(config.providers[id], entry)" :selected="entry.models"
                :disabled="busy" @toggle="toggleModel(entry, $event)"
              >
                <template #empty>
                  <div v-if="!config.providers[id].catalog.length" class="providerEmpty">
                    <span>{{ id === "ollama" ? "未检测到 Ollama 对话模型" : "尚未取得模型目录" }}</span>
                    <button type="button" :disabled="refreshing" @click="refreshOnly(id)">
                      {{ refreshing ? "检测中…" : "刷新检测" }}
                    </button>
                  </div>
                </template>
              </ThemeDropdown>
            </div>

            <div v-if="entry.models.length" class="providerField">
              <span>默认模型</span>
              <ThemeDropdown
                inline :label="providerTitles[id] + ' 默认模型'" placeholder="选择默认模型"
                :groups="[{ options: entry.models.map(model => ({ value: model, label: model })) }]"
                :value="entry.model" :disabled="busy" @choose="selectDefault(entry, $event)"
              />
            </div>
          </article>
        </div>
        <div class="configbar">
          <label class="check">
            <input v-model="persist" type="checkbox" :disabled="busy" />
            <span>同步写入本机 .env（已被 Git 忽略）</span>
          </label>
          <div class="configActions">
            <button type="button" :disabled="busy || refreshing" @click="refreshOnly()">
              {{ refreshing ? "检测中…" : "刷新检测" }}
            </button>
            <button type="submit" class="brass-primary" :disabled="busy || refreshing">
              {{ busy ? "保存检测中…" : "保存并检测" }}
            </button>
          </div>
        </div>
      </template>
    </form>
  </BrassDialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import AlphaZeroNotice from "../AlphaZeroNotice.vue";
import BrassDialog from "../BrassDialog.vue";
import ThemeDropdown from "../ThemeDropdown.vue";
import { LOCAL_AI_LADDER } from "../table-copy";
import {
  DEFAULT_THINKING_LEVEL,
  THINKING_LEVEL_OPTIONS,
  normalizeThinkingLevel,
} from "../../server/thinking-level.js";
import type { ThinkingLevel } from "../types";
import { getStandaloneProviderInfo, testStandaloneApiConnection, updateStandaloneApiConfig } from "./llm-client";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [] }>();
const info = ref(getStandaloneProviderInfo());
const address = ref("");
const apiKey = ref("");
const clearKey = ref(false);
const modelName = ref("");
const models = ref<string[]>([]);
const catalog = ref<string[]>([]);
const thinkingLevel = ref<ThinkingLevel>(DEFAULT_THINKING_LEVEL);
const busy = ref(false);
const error = ref("");
const groups = computed(() => [{ options: catalog.value.map(value => ({ value, label: value })) }]);
const thinkingGroups = [{ options: THINKING_LEVEL_OPTIONS.map(({ value, label }) => ({ value, label })) }];
const thinkingHint = computed(() =>
  THINKING_LEVEL_OPTIONS.find((item) => item.value === thinkingLevel.value)?.hint ?? "",
);

function resetDraft() {
  info.value = getStandaloneProviderInfo();
  address.value = info.value.url;
  models.value = [...info.value.models];
  catalog.value = [...info.value.catalog];
  thinkingLevel.value = normalizeThinkingLevel(info.value.thinkingLevel);
  clearKey.value = false;
  modelName.value = apiKey.value = error.value = "";
}
watch(() => props.open, resetDraft, { immediate: true });

function toggle(model: string) {
  models.value = models.value.includes(model)
    ? models.value.filter(item => item !== model)
    : [...models.value, model];
}

function add() {
  const model = modelName.value.trim();
  if (!model) return;
  if (!catalog.value.includes(model)) catalog.value.unshift(model);
  if (!models.value.includes(model)) models.value.unshift(model);
  modelName.value = "";
}

function remove(model: string) {
  catalog.value = catalog.value.filter(item => item !== model);
  models.value = models.value.filter(item => item !== model);
}

async function save(test = false) {
  if (busy.value) return;
  try {
    add();
    updateStandaloneApiConfig({
      url: address.value, apiKey: apiKey.value, clearKey: clearKey.value,
      models: models.value, catalog: catalog.value, thinkingLevel: thinkingLevel.value,
    });
    resetDraft();
    if (test) {
      busy.value = true;
      await testStandaloneApiConnection();
      resetDraft();
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "配置保存失败";
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <BrassDialog :open="open" title="OpenAI 兼容 API 配置" @close="emit('close')">
    <form class="brass-config" autocomplete="off" @submit.prevent="save()">
      <article class="providerCard">
        <div class="providerHead">
          <h3>浏览器直连</h3>
          <span class="providerStatus" :class="error ? 'error' : info.status">
            {{ busy ? "检测中…" : error ? "请检查配置" : { ok: "连接正常", unknown: "未测试", unconfigured: "未配置", error: "请检查配置" }[info.status] }}
            <template v-if="!error && info.latencyMs != null"> · {{ info.latencyMs }} ms</template>
          </span>
        </div>
        <p class="providerMeta" role="status">{{ error || info.message }}</p>
        <label>服务地址（Base URL）
          <input v-model="address" spellcheck="false" maxlength="2048" :disabled="busy" required />
        </label>
        <label>API Key
          <input v-model="apiKey" type="password" autocomplete="off" maxlength="2048" :disabled="busy || clearKey"
            :placeholder="info.hasKey ? '地址不变时留空保留已保存的 Key' : '输入 API Key'" />
        </label>
        <label v-if="info.hasKey" class="clearKeyCheck">
          <input v-model="clearKey" type="checkbox" class="theme-check" :disabled="busy" @change="apiKey = ''" />
          <span>清除已保存的 Key</span>
        </label>
        <div class="providerField">
          <span>自定义模型名</span>
          <div class="model-entry">
            <input v-model="modelName" aria-label="自定义模型名" spellcheck="false" :disabled="busy"
              placeholder="输入接口支持的模型 ID" @keydown.enter.prevent="add" />
            <button type="button" :disabled="busy || !modelName.trim()" @click="add">添加</button>
          </div>
        </div>
        <div class="providerField">
          <span>生效模型</span>
          <ThemeDropdown label="生效模型" searchable placeholder="勾选模型" :groups="groups" :selected="models"
            :disabled="busy" @toggle="toggle" />
          <div class="active-models">
            <button v-for="model in models" :key="model" type="button" :disabled="busy"
              :aria-label="`删除模型 ${model}`" @click="remove(model)">{{ model }} ×</button>
          </div>
        </div>
        <div class="providerField">
          <span>思考强度</span>
          <ThemeDropdown
            label="思考强度"
            placeholder="极简思考 · 默认"
            :groups="thinkingGroups"
            :value="thinkingLevel"
            match-trigger-width
            :disabled="busy"
            @choose="thinkingLevel = normalizeThinkingLevel($event)"
          />
          <p class="providerMeta thinking-hint">{{ thinkingHint }}</p>
        </div>
      </article>
      <p class="configHint">保存和测试都会将密钥明文保存在此浏览器。请只在私人设备上使用可信服务。直接打开文件时，接口需允许来自 file:// 的跨域请求（CORS）。</p>
      <p class="configHint">本地 AI 无需联网或 API Key。可在候场席位和局内选择难度，由易到难为 {{ LOCAL_AI_LADDER }}。</p>
      <AlphaZeroNotice class="configHint" />
      <div class="configbar">
        <div class="configActions">
          <button type="button" :disabled="busy" @click="save(true)">测试连通性并拉取模型</button>
          <button type="submit" class="brass-primary" :disabled="busy">保存</button>
        </div>
      </div>
    </form>
  </BrassDialog>
</template>

<style scoped>
.model-entry { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; }
.active-models { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
.active-models button { min-height: 28px; padding: 3px 9px; overflow-wrap: anywhere; font-size: 13px; }
.configHint { margin-top: 12px; }
.thinking-hint { margin: 2px 0 0; font-size: 12px; }
.configbar { justify-content: flex-end; }
</style>

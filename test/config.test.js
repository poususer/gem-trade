import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { maskSecret, parseEnv, upsertEnv } from "../server/env.js";
import {
  applyModelConfig,
  defaultModel,
  getModelConfigView,
  getProvidersView,
  getRescueModels,
  refreshModels,
  updateModelConfig,
} from "../server/models.js";

test("解析 .env 的注释、引号和 export 前缀", () => {
  const parsed = parseEnv(`
# comment
PLAIN=value
QUOTED="hello world"
SINGLE='a # b'
export EXPORTED=1
INLINE=value # trailing
EMPTY=
`);
  assert.deepEqual(parsed, {
    PLAIN: "value",
    QUOTED: "hello world",
    SINGLE: "a # b",
    EXPORTED: "1",
    INLINE: "value",
    EMPTY: "",
  });
  assert.equal(parseEnv("\uFEFFBOM=1").BOM, "1");
});

test("脱敏只保留 Key 前缀", () => {
  assert.equal(maskSecret("sk-ws-unit-test-secret"), "sk-ws-***");
  assert.equal(maskSecret(""), "");
});

test("模型配置视图不回传明文 Key，留空更新保留原 Key", () => {
  const secret = "sk-ws-unit-test-only";
  updateModelConfig({
    bailian: {
      model: "qwen-plus",
      models: ["qwen-plus", "qwen3.5-plus"],
      apiKey: secret,
    },
  });
  let view = getModelConfigView();
  assert.ok(!JSON.stringify(view).includes(secret));
  assert.equal(view.providers.bailian.hasKey, true);
  assert.equal(view.providers.bailian.keyHint, "sk-ws-***");
  assert.ok(!("key" in view.providers.bailian));
  assert.ok(!("apiKey" in view.providers.bailian));
  updateModelConfig({ bailian: { model: "qwen3.5-plus" } });
  view = getModelConfigView();
  assert.equal(view.providers.bailian.hasKey, true);
  assert.ok(!JSON.stringify(view).includes(secret));
});

test("upsertEnv 保留其它行并更新允许的配置", () => {
  const dir = mkdtempSync(join(tmpdir(), "gem-trade-env-"));
  const file = join(dir, ".env");
  writeFileSync(file, "# keep\nGAME_PORT=18080\nBAILIAN_MODEL=old\n", "utf8");
  upsertEnv(file, {
    BAILIAN_MODEL: "qwen-plus",
    BAILIAN_MODELS: "qwen-plus,qwen3.5-plus",
    OLLAMA_URL: "http://127.0.0.1:11435",
  });
  const text = readFileSync(file, "utf8");
  assert.match(text, /# keep/);
  assert.match(text, /GAME_PORT=18080/);
  assert.match(text, /BAILIAN_MODEL=qwen-plus/);
  assert.match(text, /BAILIAN_MODELS=qwen-plus,qwen3.5-plus/);
  assert.match(text, /OLLAMA_URL=http:\/\/127.0.0.1:11435/);
  rmSync(dir, { recursive: true, force: true });
});

test("persist 失败时回滚内存配置", () => {
  const before = getModelConfigView().providers.bailian;
  assert.throws(
    () =>
      applyModelConfig(
        { bailian: { url: "http://127.0.0.1:9", model: "rollback-test" } },
        {
          persist: true,
          persistFn: () => {
            throw Error("disk unavailable");
          },
        },
      ),
    /disk unavailable/,
  );
  const after = getModelConfigView().providers.bailian;
  assert.deepEqual(after, before);
});

test("百炼目录失败时仍保留已保存模型，默认补席可使用内置规则 AI", async (t) => {
  const models = ["fixture-a", "fixture-b"];
  applyModelConfig({
    bailian: { model: models[0], models, apiKey: "fixture-config-key" },
  });
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const { providers } = await refreshModels();
  assert.equal(providers.bailian.status, "error");
  assert.match(providers.bailian.message, /HTTP 503/);
  assert.equal(providers.bailian.available, true);
  assert.deepEqual(providers.bailian.models, models);
  assert.deepEqual(getProvidersView().bailian.models, models);
  assert.deepEqual(defaultModel(), { provider: "builtin", model: "rule-bot" });
  assert.deepEqual(getRescueModels(), [
    ...models.map((model) => ({ provider: "bailian", model })),
    { provider: "builtin", model: "rule-bot" },
  ]);
});

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { handleModelConfigApi } from "../server/config-api.js";
import {
  applyModelConfig,
  getModelConfigView,
  refreshModels,
} from "../server/models.js";

const fixtureKey = "sk-ws-fixture";
applyModelConfig({ bailian: { apiKey: fixtureKey } });

async function startApi(remoteAddress) {
  const operations = {
    getModelConfigView,
    applyModelConfig: (patch, options) => applyModelConfig(patch, options),
    refreshModels: (provider) => provider === undefined ? getModelConfigView() : refreshModels(provider),
    broadcastAll() {},
  };
  const server = http.createServer(async (req, res) => {
    if (remoteAddress)
      Object.defineProperty(req.socket, "remoteAddress", {
        value: remoteAddress,
        configurable: true,
      });
    const path = new URL(req.url, "http://game").pathname;
    await handleModelConfigApi(req, res, path, operations);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  return {
    port,
    base: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

async function request(url, options = {}) {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

function json(method, body, origin) {
  return {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(origin ? { Origin: origin } : {}),
    },
    body: JSON.stringify(body),
  };
}

test("非回环地址访问模型配置接口返回 403", async () => {
  const api = await startApi("192.168.1.50");
  try {
    let response = await request(api.base + "/api/model-config");
    assert.equal(response.status, 403);
    response = await request(
      api.base + "/api/model-config",
      json("PUT", { providers: {} }),
    );
    assert.equal(response.status, 403);
    response = await request(
      api.base + "/api/model-config/refresh",
      json("POST", {}),
    );
    assert.equal(response.status, 403);
  } finally {
    await api.close();
  }
});

test("本机回环可读写且响应不含明文 Key", async () => {
  const api = await startApi();
  try {
    const current = await request(api.base + "/api/model-config");
    assert.equal(current.status, 200);
    assert.ok(!JSON.stringify(current.body).includes(fixtureKey));
    assert.equal(current.body.providers.bailian.keyHint, "sk-ws-***");

    const providers = Object.fromEntries(
      Object.entries(current.body.providers).map(([id, provider]) => [
        id,
        {
          url: provider.url,
          model: provider.model,
          models: provider.models,
        },
      ]),
    );
    const saved = await request(
      api.base + "/api/model-config",
      json("PUT", { providers, persist: false }, api.base),
    );
    assert.equal(saved.status, 200);
    assert.equal(saved.body.persisted, false);
    assert.ok(!JSON.stringify(saved.body).includes(fixtureKey));

    const refreshed = await request(
      api.base + "/api/model-config/refresh",
      json("POST", {}, api.base),
    );
    assert.equal(refreshed.status, 200);
    assert.ok(refreshed.body.providers.ollama);
  } finally {
    await api.close();
  }
});

test("跨站 Origin 或非 JSON 写请求返回 403", async () => {
  const api = await startApi();
  try {
    let response = await request(
      api.base + "/api/model-config",
      json("PUT", { providers: {} }, "http://evil.example"),
    );
    assert.equal(response.status, 403);
    response = await request(
      api.base + "/api/model-config/refresh",
      json("POST", {}, `http://192.168.1.223:${api.port}`),
    );
    assert.equal(response.status, 403);
    response = await request(api.base + "/api/model-config", {
      method: "PUT",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });
    assert.equal(response.status, 403);
  } finally {
    await api.close();
  }
});

test("模型配置只公开百炼和 Ollama，并拒绝已移除的供应商", async () => {
  const api = await startApi();
  try {
    const base = api.base + "/api/model-config";
    const current = await request(base);
    assert.equal(current.status, 200);
    assert.deepEqual(Object.keys(current.body.providers).sort(), ["bailian", "ollama"]);
    for (const provider of ["deepseek", "gpt", "builtin", "constructor"]) {
      const saved = await request(base, json("PUT", { providers: {
        bailian: { model: "must-not-change" },
        [provider]: { model: "removed" },
      } }, api.base));
      const refreshed = await request(base + "/refresh", json("POST", { provider }, api.base));
      assert.deepEqual(saved, { status: 400, body: { error: "未知模型供应商" } });
      assert.deepEqual(refreshed, saved);
    }
    assert.deepEqual(await request(base), current);
  } finally {
    await api.close();
  }
});

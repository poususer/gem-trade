import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { test } from "node:test";

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

function startApp(port, appVersion) {
  const child = spawn(process.execPath, ["server/app.js"], {
    env: {
      ...process.env,
      PORT: String(port),
      APP_VERSION: appVersion,
      OLLAMA_URL: "",
      BAILIAN_API_KEY: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Server start timeout. stderr=${stderr}`));
    }, 10000);
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("SPLENDOR listening on")) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}). stderr=${stderr}`));
    });
  });
}

function runSmoke(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["scripts/cd-smoke.mjs", ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += String(c); });
    child.stderr.on("data", (c) => { stderr += String(c); });
    child.once("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

test("/healthz 端点与 scripts/cd-smoke.mjs 冒烟链路", async () => {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = await startApp(port, "sha-test123");
  try {
    const res = await fetch(`${baseUrl}/healthz`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.version, "sha-test123");
    assert.equal(typeof body.uptimeSec, "number");
    assert.equal(typeof body.rooms, "number");

    const headRes = await fetch(`${baseUrl}/healthz`, { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal(await headRes.text(), "");

    const postRes = await fetch(`${baseUrl}/healthz`, { method: "POST" });
    assert.equal(postRes.status, 405);

    const passRun = await runSmoke([
      "--url", baseUrl,
      "--expected-version", "sha-test123",
      "--timeout-ms", "10000",
    ]);
    assert.equal(passRun.code, 0, `smoke failed: ${passRun.stderr}`);
    assert.match(passRun.stdout, /\[cd-smoke\] PASS/);

    const failRun = await runSmoke([
      "--url", baseUrl,
      "--expected-version", "wrong-version",
      "--timeout-ms", "2000",
      "--interval-ms", "200",
    ]);
    assert.notEqual(failRun.code, 0);
    assert.match(failRun.stderr, /版本不匹配/);
  } finally {
    proc.kill();
  }
});

test("公网档 /healthz 瘦身、紧凑 JSON、豁免来源门且兼容 scripts/cd-smoke.mjs", async () => {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ["server/app.js"], {
    env: {
      ...process.env,
      PORT: String(port),
      PUBLIC_ORIGIN: baseUrl,
      APP_VERSION: "sha-pub123",
      OLLAMA_URL: "",
      BAILIAN_API_KEY: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`Server start timeout. stderr=${stderr}`));
    }, 10000);
    proc.stdout.on("data", (chunk) => {
      if (String(chunk).includes("SPLENDOR listening on")) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}). stderr=${stderr}`));
    });
  });

  try {
    const res = await fetch(`${baseUrl}/healthz`, {
      headers: { Origin: "https://untrusted.example.com" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    const raw = await res.text();
    assert.match(raw, /^\{"ok":true,"version":"sha-pub123","uptimeSec":\d+,"profile":"public"\}$/);
    const body = JSON.parse(raw);
    assert.deepEqual(Object.keys(body), ["ok", "version", "uptimeSec", "profile"]);

    const headRes = await fetch(`${baseUrl}/healthz`, { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal(await headRes.text(), "");

    const postRes = await fetch(`${baseUrl}/healthz`, { method: "POST" });
    assert.equal(postRes.status, 405);

    const passRun = await runSmoke([
      "--url", baseUrl,
      "--expected-version", "sha-pub123",
      "--timeout-ms", "10000",
    ]);
    assert.equal(passRun.code, 0, `public smoke failed: ${passRun.stderr}`);
    assert.match(passRun.stdout, /\[cd-smoke\] PASS/);

    const failRun = await runSmoke([
      "--url", baseUrl,
      "--expected-version", "wrong-ver",
      "--timeout-ms", "2000",
      "--interval-ms", "200",
    ]);
    assert.notEqual(failRun.code, 0);
    assert.match(failRun.stderr, /版本不匹配/);
  } finally {
    proc.kill();
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { cp, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "vue/compiler-sfc";
import ts from "typescript";
import { WebSocket } from "ws";
import { detectLanIpv4, resolveInviteOrigin } from "../server/app.js";

import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

function loadSource(name, imports = {}) {
  const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function("require", "exports", outputText)((id) => imports[id] ?? require(id), exports);
  return exports;
}

const tableCopy = loadSource("table-copy", { "./types": loadSource("types") });
const { createNoticeQueue } = loadSource("table-notices", { "./table-copy": tableCopy });

test("detectLanIpv4 忽略回环与 APIPA，优先返回局域网 IPv4 地址", () => {
  assert.equal(
    detectLanIpv4({
      lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      apipa: [{ address: "169.254.12.34", family: "IPv4", internal: false }],
      veth: [{ address: "172.24.0.1", family: "IPv4", internal: false }],
      wlan: [
        { address: "fe80::1", family: "IPv6", internal: false },
        { address: "192.168.1.223", family: "IPv4", internal: false },
      ],
    }),
    "192.168.1.223",
  );

  assert.equal(
    detectLanIpv4({
      lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      eth: [{ address: "10.0.0.42", family: 4, internal: false }],
    }),
    "10.0.0.42",
  );

  assert.equal(
    detectLanIpv4({
      lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    }),
    "",
  );
});

test("虚拟网卡与常见专用段不会被选为邀请地址", () => {
  const ipv4 = (address) => [{ address, family: 4, internal: false }];
  const virtual = {
    "VMware Network Adapter VMnet8": ipv4("192.168.222.1"),
    "VirtualBox Host-Only Ethernet Adapter": ipv4("192.168.57.1"),
    "vEthernet (Default Switch)": ipv4("172.30.12.1"),
    "WSL network": ipv4("172.24.0.1"),
    "Hyper-V Virtual Ethernet Adapter": ipv4("192.168.17.1"),
    docker0: ipv4("172.19.0.1"),
    "Loopback Pseudo-Interface 1": ipv4("192.168.233.1"),
    "Ethernet 5": ipv4("192.168.56.1"),
    "Ethernet 6": ipv4("172.17.5.1"),
  };
  assert.equal(detectLanIpv4(virtual), "");
  assert.equal(detectLanIpv4({ ...virtual, "Wi-Fi": ipv4("10.0.0.42") }), "10.0.0.42");
  assert.equal(detectLanIpv4({ ...virtual, Ethernet: ipv4("172.22.4.44") }), "172.22.4.44");
});

test("resolveInviteOrigin 未设置 INVITE_ORIGIN 时自动拼装局域网地址，已设置时优先使用配置值", () => {
  const interfaces = {
    wlan: [{ address: "192.168.1.223", family: "IPv4", internal: false }],
  };
  assert.equal(
    resolveInviteOrigin({ envOrigin: "", port: 18080, interfaces }),
    "http://192.168.1.223:18080",
  );
  assert.equal(
    resolveInviteOrigin({ envOrigin: "", port: 80, interfaces }),
    "http://192.168.1.223",
  );
  assert.equal(
    resolveInviteOrigin({
      envOrigin: "https://splendor.example.lan:8443",
      port: 18080,
      interfaces,
    }),
    "https://splendor.example.lan:8443",
  );
  assert.equal(
    resolveInviteOrigin({
      envOrigin: "",
      port: 18080,
      interfaces: { lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }] },
    }),
    "",
  );
});

async function startFixtureServer(envOverrides = {}) {
  const fixture = await mkdtemp(join(tmpdir(), "gem-invite-"));
  await cp(new URL("../server", import.meta.url), join(fixture, "server"), {
    recursive: true,
  });
  await cp(new URL("../THIRD_PARTY_NOTICES.md", import.meta.url), join(fixture, "THIRD_PARTY_NOTICES.md"));
  await writeFile(join(fixture, "package.json"), '{"type":"module"}');
  await symlink(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(fixture, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const env = {
    ...process.env,
    PORT: "0",
    OLLAMA_URL: "http://127.0.0.1:1",
    BAILIAN_BASE_URL: "http://127.0.0.1:1",
    BAILIAN_API_KEY: "",
    INVITE_ORIGIN: "",
    ...envOverrides,
  };
  const child = spawn(process.execPath, ["server/app.js"], {
    cwd: fixture,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const port = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error("等待服务启动超时")), 5000);
    child.on("error", reject);
    child.on("exit", (code) => reject(Error(`服务退出 ${code}`)));
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/SPLENDOR listening on (\d+)/);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
  });
  const stop = async () => {
    if (child.exitCode === null) {
      const stopped = once(child, "exit");
      child.kill();
      await stopped;
    }
    await rm(fixture, { recursive: true, force: true });
  };
  return { port: Number(port), url: `ws://127.0.0.1:${port}/room`, stop };
}

test("联机服务从固定只读路由提供完整第三方声明", async (t) => {
  const server = await startFixtureServer();
  t.after(server.stop);
  const url = `http://127.0.0.1:${server.port}/THIRD_PARTY_NOTICES.md`;
  const notices = readFileSync(new URL("../THIRD_PARTY_NOTICES.md", import.meta.url), "utf8");
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(await response.text(), notices);

  const head = await fetch(url, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(Buffer.byteLength(notices)));
  assert.equal(await head.text(), "");

  const post = await fetch(url, { method: "POST" });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET, HEAD");
});

test("服务端广播 state.inviteOrigin 自动使用局域网 IPv4 并支持 INVITE_ORIGIN 覆盖", async (t) => {
  const expectedLan = detectLanIpv4();
  const autoServer = await startFixtureServer();
  t.after(() => autoServer.stop());

  const ws1 = new WebSocket(autoServer.url);
  t.after(() => ws1.terminate());
  const states1 = [];
  ws1.on("message", (raw) => {
    const msg = JSON.parse(raw);
    if (msg.event === "state") states1.push(msg);
  });
  await once(ws1, "open");
  ws1.send(JSON.stringify({ type: "create", name: "房主" }));
  while (states1.length === 0) await new Promise((r) => setTimeout(r, 10));

  const expectedOrigin = expectedLan ? `http://${expectedLan}:${autoServer.port}` : "";
  assert.equal(states1[0].inviteOrigin, expectedOrigin);

  const customServer = await startFixtureServer({
    INVITE_ORIGIN: "http://192.168.50.10:28080",
  });
  t.after(() => customServer.stop());
  const ws2 = new WebSocket(customServer.url);
  t.after(() => ws2.terminate());
  const states2 = [];
  ws2.on("message", (raw) => {
    const msg = JSON.parse(raw);
    if (msg.event === "state") states2.push(msg);
  });
  await once(ws2, "open");
  ws2.send(JSON.stringify({ type: "create", name: "房主" }));
  while (states2.length === 0) await new Promise((r) => setTimeout(r, 10));
  assert.equal(states2[0].inviteOrigin, "http://192.168.50.10:28080");
});

function extractAppRuntimeHelpers() {
  const source = readFileSync(new URL("../src/App.vue", import.meta.url), "utf8");
  const { descriptor } = parse(source, { filename: "App.vue" });
  const scriptContent = descriptor.scriptSetup?.content || "";
  const withoutImports = scriptContent.replace(
    /^import[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm,
    "",
  );
  const js = ts.transpileModule(withoutImports, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  }).outputText;
  return { source, js };
}

async function runAppSetup({
  hostname = "127.0.0.1",
  origin = "http://127.0.0.1:18080",
  clipboardWrite = async () => {},
  execCommandImpl = () => true,
} = {}) {
  const { ref, computed, watch, nextTick } = await import("vue");
  const { js } = extractAppRuntimeHelpers();

  const createdNodes = [];
  const fakeInput = {
    value: "",
    focusCalled: false,
    selectCalled: false,
    range: null,
    focus() { this.focusCalled = true; },
    select() { this.selectCalled = true; },
    setSelectionRange(a, b) { this.range = [a, b]; },
  };
  const fakeDocument = {
    activeElement: null,
    body: {
      appendChild(el) {
        createdNodes.push(el);
      },
    },
    createElement(tag) {
      const attrs = {};
      const el = {
        tagName: tag.toUpperCase(),
        value: "",
        style: {},
        attrs,
        removed: false,
        focused: false,
        selected: false,
        selectionRange: null,
        setAttribute(k, v) { attrs[k] = v; },
        focus(opts) { el.focused = opts || true; },
        select() { el.selected = true; },
        setSelectionRange(a, b) { el.selectionRange = [a, b]; },
        remove() { el.removed = true; },
      };
      return el;
    },
    execCommand(cmd) {
      return execCommandImpl(cmd, createdNodes.at(-1));
    },
    querySelector() { return null; },
  };
  const fakeLocation = {
    hostname,
    origin,
    href: `${origin}/`,
    hash: "",
    search: "",
    protocol: "http:",
    host: origin.replace(/^https?:\/\//, ""),
  };
  const fakeNavigator = {
    clipboard: clipboardWrite ? { writeText: clipboardWrite } : undefined,
  };
  const storage = new Map();
  const fakeStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };

  // Evaluate the top-level reactive declarations + setup functions from App.vue
  const factory = new Function(
    "ref",
    "computed",
    "watch",
    "nextTick",
    "onMounted",
    "onUnmounted",
    "location",
    "document",
    "navigator",
    "localStorage",
    "sessionStorage",
    "window",
    "HTMLElement",
    "DaylightTable",
    "GemStone",
    "HomeLanding",
    "LobbyView",
    "ModelConfigModal",
    "TableStage",
    "normalizeRoomCode",
    "planRoomEntry",
    "roomCodeFromLocation",
    "unlock",
    "playCue",
    "buyCue",
    "reserveCueFor",
    "configureSeats",
    "setMuted",
    "normalizeAnimationStyle",
    "readAnimationStyle",
    "captureAnchorSnapshot",
    "rectToAnchorBox",
    "createNoticeQueue",
    "TABLE_COPY",
    "useWinRateAnalysis",
    "usePostgameReview",
    "postgameReviewKey",
    "provide",
    `
    ${js}
    return {
      room, activeNotice, hint, configOpen, configDenied, configGuide, canConfigure,
      manualCopyUrl, manualCopyInput,
      openConfig, handleConfigDenied, copyText, copy,
    };
    `,
  );

  const unmountCallbacks = [];
  const noop = () => {};
  const reviewRuntime = loadSource("postgame-review-controller", {
    vue: { ref, computed, watch, onUnmounted: (cb) => unmountCallbacks.push(cb) },
  });
  const ctx = factory(
    ref,
    computed,
    watch,
    nextTick,
    noop,
    (cb) => unmountCallbacks.push(cb),
    fakeLocation,
    fakeDocument,
    fakeNavigator,
    fakeStorage,
    fakeStorage,
    { addEventListener: noop, removeEventListener: noop },
    class FakeHTMLElement {},
    {},
    {},
    {},
    {},
    {},
    {},
    (s) => s,
    () => ({ kind: "home" }),
    () => "",
    noop,
    noop,
    noop,
    () => "",
    noop,
    noop,
    () => "gpu",
    () => "gpu",
    () => new Map(),
    () => null,
    createNoticeQueue,
    tableCopy.TABLE_COPY,
    () => ({
      analysis: ref(null),
      isExactCurrent: ref(false),
      loading: ref(false),
      collapsed: ref(false),
      depth: ref("fast"),
      queryActionId: ref(""),
      cancelInFlight: noop,
      handleResult: () => false,
      queryAction: noop,
      setDepth: noop,
      refresh: noop,
      toggleCollapsed: noop,
      reset: noop,
    }),
    reviewRuntime.usePostgameReview,
    reviewRuntime.postgameReviewKey,
    noop,
  );
  ctx.manualCopyInput.value = fakeInput;
  const dispose = () => {
    for (const cb of unmountCallbacks) cb();
  };
  return { ctx, createdNodes, fakeInput, dispose };
}

test("openConfig 非本机提示 Toast、本机再次点击重置 configDenied 并可重新打开", async (t) => {
  const remote = await runAppSetup({
    hostname: "192.168.1.223",
    origin: "http://192.168.1.223:18080",
  });
  t.after(() => remote.dispose());
  remote.ctx.openConfig();
  assert.equal(remote.ctx.configOpen.value, false);
  assert.match(remote.ctx.activeNotice.value.detail, /127\.0\.0\.1/);

  remote.dispose();
  remote.ctx.openConfig("need-model");
  assert.equal(remote.ctx.configOpen.value, false);
  assert.match(remote.ctx.activeNotice.value.detail, /内置策略与 AlphaZero 随时可用/);

  const local = await runAppSetup({
    hostname: "127.0.0.1",
    origin: "http://127.0.0.1:18080",
  });
  t.after(() => local.dispose());
  local.ctx.handleConfigDenied("仅本机可查看或修改模型配置");
  assert.equal(local.ctx.configDenied.value, true);
  assert.equal(local.ctx.configOpen.value, false);
  assert.match(local.ctx.activeNotice.value.detail, /仅本机/);

  // 再次主动点击模型配置应复位 configDenied 并重新打开弹窗
  local.ctx.openConfig("need-model");
  assert.equal(local.ctx.configDenied.value, false);
  assert.equal(local.ctx.configOpen.value, true);
  assert.match(local.ctx.configGuide.value, /内置策略与 AlphaZero 随时可用/);
});

test("copyText 与 copy 移除 localhost 拦截，支持可见区域 execCommand 降级及手动复制弹窗兜底", async (t) => {
  // 1. localhost 无 inviteOrigin 时不再早退拦截，直接复制成功
  let copiedValue = "";
  const localOk = await runAppSetup({
    hostname: "localhost",
    origin: "http://localhost:18080",
    clipboardWrite: async (text) => {
      copiedValue = text;
    },
  });
  t.after(() => localOk.dispose());
  localOk.ctx.room.value = { code: "ABCD1234EF", inviteOrigin: "", seats: [] };
  await localOk.ctx.copy();
  assert.equal(copiedValue, "http://localhost:18080/#ABCD1234EF");
  assert.equal(localOk.ctx.hint.value, "已复制邀请链接");
  assert.equal(localOk.ctx.activeNotice.value.title, "已复制邀请链接");
  assert.equal(localOk.ctx.manualCopyUrl.value, "");

  // 2. clipboard.writeText 拒绝时，textarea 位于视口可见区微透明并调用 select + setSelectionRange + execCommand
  let execCopiedText = "";
  const lanFallback = await runAppSetup({
    hostname: "192.168.1.223",
    origin: "http://192.168.1.223:18080",
    clipboardWrite: async () => {
      throw Error("NotAllowedError");
    },
    execCommandImpl: (cmd, el) => {
      if (cmd === "copy") {
        execCopiedText = el.value;
        return true;
      }
      return false;
    },
  });
  t.after(() => lanFallback.dispose());
  lanFallback.ctx.room.value = {
    code: "ABCD1234EF",
    inviteOrigin: "http://192.168.1.223:18080",
    seats: [],
  };
  await lanFallback.ctx.copy();
  assert.equal(execCopiedText, "http://192.168.1.223:18080/#ABCD1234EF");
  assert.equal(lanFallback.ctx.hint.value, "已复制邀请链接");
  const ta = lanFallback.createdNodes[0];
  assert.equal(ta.style.top, "0");
  assert.equal(ta.style.opacity, "0.01");
  assert.equal(ta.selected, true);
  assert.deepEqual(ta.selectionRange, [0, 99999]);
  assert.equal(ta.removed, true);

  // 3. clipboard 与 execCommand 均失败时，弹出轻量手动复制弹窗并自动全选链接
  const manual = await runAppSetup({
    hostname: "192.168.1.223",
    origin: "http://192.168.1.223:18080",
    clipboardWrite: async () => {
      throw Error("NotAllowedError");
    },
    execCommandImpl: () => false,
  });
  t.after(() => manual.dispose());
  manual.ctx.room.value = {
    code: "ABCD1234EF",
    inviteOrigin: "http://192.168.1.223:18080",
    seats: [],
  };
  await manual.ctx.copy();
  assert.equal(
    manual.ctx.manualCopyUrl.value,
    "http://192.168.1.223:18080/#ABCD1234EF",
  );
  assert.equal(manual.fakeInput.focusCalled, true);
  assert.equal(manual.fakeInput.selectCalled, true);
});

test("LobbyView 与 ModelConfigModal 在无可用外部模型时不静默禁用，并明确提示规则 AI 随时可用", () => {
  const lobbySrc = readFileSync(new URL("../src/LobbyView.vue", import.meta.url), "utf8");
  assert.doesNotMatch(lobbySrc, /:disabled="!canEdit \|\| !canAddModel"/);
  assert.match(lobbySrc, /emit\("open-config",\s*"need-model"\)/);
  assert.match(lobbySrc, /内置策略 \/ AlphaZero 随时可用/);

  const modalSrc = readFileSync(new URL("../src/ModelConfigModal.vue", import.meta.url), "utf8");
  assert.match(modalSrc, /notice\?:\s*string/);
  assert.match(modalSrc, /内置策略与 AlphaZero 随时可用/);
  assert.match(modalSrc, /未检测到 Ollama 对话模型/);
});

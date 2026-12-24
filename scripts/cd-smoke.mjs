#!/usr/bin/env node
/**
 * CD 部署后冒烟验证脚本：
 * 1) 轮询 /healthz 确认服务就绪且版本号匹配（若指定 --expected-version）
 * 2) 验证首页 / 与合规声明 /THIRD_PARTY_NOTICES.md 返回 200
 * 3) 通过真实 WebSocket 连接 /room 创建房间并校验返回 4 席房态
 */
import WebSocket from "ws";

function parseArgs(argv) {
  const opts = {
    url: "http://127.0.0.1:8080",
    expectedVersion: "",
    timeoutMs: 30000,
    intervalMs: 1000,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--url" && argv[i + 1]) opts.url = argv[++i];
    else if (arg === "--expected-version" && argv[i + 1]) opts.expectedVersion = argv[++i];
    else if (arg === "--timeout-ms" && argv[i + 1]) opts.timeoutMs = Number(argv[++i]);
    else if (arg === "--interval-ms" && argv[i + 1]) opts.intervalMs = Number(argv[++i]);
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/cd-smoke.mjs --url <http://host:port> [--expected-version <ver>] [--timeout-ms 30000]");
      process.exit(0);
    }
  }
  opts.url = opts.url.replace(/\/+$/, "");
  return opts;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForHealth(baseUrl, expectedVersion, timeoutMs, intervalMs) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(3000) });
      if (res.ok) {
        const data = await res.json();
        if (data?.ok === true) {
          if (expectedVersion && data.version !== expectedVersion) {
            throw new Error(`版本不匹配：期望 ${expectedVersion}，实际 ${data.version}`);
          }
          return data;
        }
        lastErr = `healthz ok !== true: ${JSON.stringify(data)}`;
      } else {
        lastErr = `HTTP ${res.status}`;
      }
    } catch (err) {
      lastErr = err?.message || String(err);
    }
    await sleep(intervalMs);
  }
  throw new Error(`等待 /healthz 超时（${timeoutMs}ms）：${lastErr}`);
}

async function checkHttpEndpoints(baseUrl) {
  const home = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(5000) });
  if (!home.ok) throw new Error(`首页 / 返回 HTTP ${home.status}`);
  const html = await home.text();
  if (!html.includes("<div id=\"app\">") && !html.includes("<div id=app>")) {
    throw new Error("首页 HTML 缺少 #app 挂载节点");
  }

  const notices = await fetch(`${baseUrl}/THIRD_PARTY_NOTICES.md`, { signal: AbortSignal.timeout(5000) });
  if (!notices.ok) throw new Error(`/THIRD_PARTY_NOTICES.md 返回 HTTP ${notices.status}`);
  const noticeText = await notices.text();
  if (!noticeText.includes("PolyForm")) {
    throw new Error("第三方声明内容校验失败");
  }
}

async function checkWsRoomFlow(baseUrl) {
  const wsUrl = baseUrl.replace(/^http/i, "ws") + "/room";
  const origin = new URL(baseUrl).origin;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error("WebSocket /room 建房超时"));
    }, 8000);
    const ws = new WebSocket(wsUrl, { headers: { Origin: origin } });
    let joinedCode = "";
    let stateSeats = 0;
    const maybeFinish = () => {
      if (joinedCode && stateSeats === 4) {
        clearTimeout(timer);
        ws.close();
        resolve({ code: joinedCode, seats: stateSeats });
      }
    };
    ws.on("open", () => {
      ws.send(JSON.stringify({ type: "create", name: "CD冒烟测试" }));
    });
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg.event === "joined" && typeof msg.code === "string" && msg.code) {
          joinedCode = msg.code;
          maybeFinish();
        } else if (msg.event === "state" && Array.isArray(msg.seats)) {
          stateSeats = msg.seats.length;
          if (stateSeats !== 4) {
            clearTimeout(timer);
            ws.close();
            reject(new Error(`默认房间席位数异常：期望 4，实际 ${stateSeats}`));
            return;
          }
          maybeFinish();
        } else if (msg.event === "error") {
          clearTimeout(timer);
          ws.close();
          reject(new Error(`服务端返回错误：${msg.message}`));
        }
      } catch (err) {
        clearTimeout(timer);
        ws.close();
        reject(err);
      }
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const health = await waitForHealth(opts.url, opts.expectedVersion, opts.timeoutMs, opts.intervalMs);
  await checkHttpEndpoints(opts.url);
  const room = await checkWsRoomFlow(opts.url);
  console.log(
    `[cd-smoke] PASS url=${opts.url} version=${health.version} room=${room.code} seats=${room.seats}`,
  );
}

main().catch((err) => {
  console.error(`[cd-smoke] FAIL: ${err?.message || err}`);
  process.exit(1);
});

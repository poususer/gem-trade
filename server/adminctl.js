import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MIN_ADMIN_TOKEN_LEN = 32;

async function readAllStdin(stream = process.stdin) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function usage() {
  return "用法: node server/adminctl.js <get|set [json|-]|refresh [provider]|stats|safe-mode <on|off>|ledger|budget <micros>|reconcile <attemptId> <actualMicros>|reset-breaker <provider:model>>";
}

function resolvePort(env) {
  const raw = String(env.ADMIN_PORT ?? "").trim();
  if (!raw) return 9090;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new RangeError(`无效的 ADMIN_PORT: ${raw}`);
  }
  return parsed;
}

/**
 * Execute an administration command against the local-only admin listener.
 * The bearer token is read exclusively from `env.ADMIN_TOKEN` and never from
 * CLI arguments.
 *
 * @param {object} [options]
 * @param {string[]} [options.argv=process.argv.slice(2)]
 * @param {NodeJS.ProcessEnv} [options.env=process.env]
 * @param {NodeJS.ReadableStream} [options.stdin=process.stdin]
 * @param {NodeJS.WritableStream} [options.stdout=process.stdout]
 * @param {NodeJS.WritableStream} [options.stderr=process.stderr]
 * @param {typeof fetch} [options.fetchImpl=globalThis.fetch]
 * @returns {Promise<number>}
 */
export async function runAdminCtl(options = {}) {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const cmd = argv[0];
  const validCmds = [
    "get",
    "set",
    "refresh",
    "stats",
    "safe-mode",
    "ledger",
    "budget",
    "reconcile",
    "reset-breaker",
  ];
  if (!cmd || !validCmds.includes(cmd)) {
    stderr.write(`${usage()}\n`);
    return 2;
  }

  const token = String(env.ADMIN_TOKEN ?? "").trim();
  if (token.length < MIN_ADMIN_TOKEN_LEN) {
    stderr.write("ADMIN_TOKEN 未配置或长度不足 32 字符\n");
    return 2;
  }

  let port;
  try {
    port = resolvePort(env);
  } catch (err) {
    stderr.write(`${err.message}\n`);
    return 2;
  }

  const base = `http://127.0.0.1:${port}`;
  let method = "GET";
  let path = "/api/model-config";
  let body;

  try {
    if (cmd === "get") {
      method = "GET";
      path = "/api/model-config";
    } else if (cmd === "stats") {
      method = "GET";
      path = "/admin/stats";
    } else if (cmd === "refresh") {
      method = "POST";
      path = "/api/model-config/refresh";
      body = argv[1] ? { provider: argv[1] } : {};
    } else if (cmd === "safe-mode") {
      const state = String(argv[1] || "").trim().toLowerCase();
      if (state !== "on" && state !== "off") {
        stderr.write("safe-mode 需要参数 on 或 off\n");
        return 2;
      }
      method = "POST";
      path = "/admin/safe-mode";
      body = { on: state === "on" };
    } else if (cmd === "ledger") {
      method = "GET";
      path = "/admin/ledger";
    } else if (cmd === "budget") {
      const rawMicros = String(argv[1] ?? "").trim();
      if (!/^\d+$/.test(rawMicros)) {
        stderr.write("budget 需要非负整数微元金额参数\n");
        return 2;
      }
      const dailyBudgetMicros = Number(rawMicros);
      if (!Number.isSafeInteger(dailyBudgetMicros)) {
        stderr.write("budget 参数超出安全整数范围\n");
        return 2;
      }
      method = "POST";
      path = "/admin/budget";
      body = { dailyBudgetMicros };
    } else if (cmd === "reconcile") {
      const attemptId = String(argv[1] ?? "").trim();
      const rawActual = String(argv[2] ?? "").trim();
      if (!attemptId || !/^\d+$/.test(rawActual)) {
        stderr.write("reconcile 需要参数 <attemptId> <actualMicros>\n");
        return 2;
      }
      const actualMicros = Number(rawActual);
      if (!Number.isSafeInteger(actualMicros)) {
        stderr.write("actualMicros 参数超出安全整数范围\n");
        return 2;
      }
      method = "POST";
      path = "/admin/reconcile";
      body = { attemptId, actualMicros };
    } else if (cmd === "reset-breaker") {
      const providerKey = String(argv[1] ?? "").trim();
      if (!providerKey) {
        stderr.write("reset-breaker 需要参数 <provider:model>\n");
        return 2;
      }
      method = "POST";
      path = "/admin/reconcile";
      body = { resetBreaker: providerKey };
    } else if (cmd === "set") {
      const raw = !argv[1] || argv[1] === "-" ? await readAllStdin(stdin) : argv[1];
      try {
        body = JSON.parse(String(raw || "").trim());
      } catch {
        stderr.write("set 参数不是合法 JSON\n");
        return 2;
      }
      method = "PUT";
      path = "/api/model-config";
    }
  } catch (err) {
    stderr.write(`${err.message}\n`);
    return 2;
  }

  const headers = {
    Authorization: `Bearer ${token}`,
  };
  const fetchInit = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    fetchInit.body = JSON.stringify(body);
  }

  try {
    const response = await fetchImpl(`${base}${path}`, fetchInit);
    const text = await response.text();
    let formatted = text;
    try {
      formatted = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      // keep raw text
    }
    if (!response.ok) {
      stderr.write(`HTTP ${response.status}: ${formatted}\n`);
      return 1;
    }
    stdout.write(`${formatted}\n`);
    return 0;
  } catch (err) {
    stderr.write(`管理接口请求失败: ${err?.message || err}\n`);
    return 1;
  }
}

const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  runAdminCtl().then((code) => {
    process.exitCode = code;
  });
}

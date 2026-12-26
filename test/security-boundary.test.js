import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, normalize, relative, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const securityDir = resolve(repoRoot, "server", "security");
const SOURCE_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".tsx", ".vue"]);
const SKIP_DIRS = new Set(["node_modules", "dist", "dist-standalone", ".git"]);

function walkFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (SOURCE_EXTS.has(extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function toPosixRel(filePath) {
  return relative(repoRoot, filePath).split("\\").join("/");
}

function extractVueScripts(source) {
  const blocks = [];
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = re.exec(source)) !== null) {
    blocks.push(match[1]);
  }
  return blocks.join("\n;\n");
}

/**
 * Strip JS/TS comments while preserving string and template literals.
 * Optionally blank out string literal bodies (for code-token checks).
 */
function stripComments(code, { stripStringBodies = false } = {}) {
  let out = "";
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && code[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) {
        if (code[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += quote;
      i += 1;
      while (i < n) {
        const c = code[i];
        if (c === "\\") {
          if (!stripStringBodies) out += c + (code[i + 1] || "");
          i += 2;
          continue;
        }
        if (c === quote) {
          out += quote;
          i += 1;
          break;
        }
        if (c === "\n") out += "\n";
        else if (!stripStringBodies) out += c;
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractSpecifiers(filePath) {
  const raw = readFileSync(filePath, "utf8");
  const script = extname(filePath) === ".vue" ? extractVueScripts(raw) : raw;
  const clean = stripComments(script);
  const specs = new Set();

  const patterns = [
    /\bimport\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
    /\bexport\s+(?:type\s+)?(?:\*|\{[\s\S]*?\})\s+from\s+["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    let match;
    while ((match = re.exec(clean)) !== null) {
      specs.add(match[1]);
    }
  }
  return { clean, codeOnly: stripComments(script, { stripStringBodies: true }), specs: [...specs] };
}

function resolveRelative(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec);
  const candidates = [
    base,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.ts`,
    `${base}.mts`,
    `${base}.vue`,
    resolve(base, "index.js"),
    resolve(base, "index.ts"),
  ];
  for (const cand of candidates) {
    if (existsSync(cand) && statSync(cand).isFile()) {
      return normalize(cand);
    }
  }
  return normalize(base);
}

function isForbiddenSecurityTarget(relPath) {
  return (
    relPath === "server/security-adapter.js" ||
    relPath === "server/admin.js" ||
    relPath === "server/adminctl.js" ||
    relPath.startsWith("server/security/")
  );
}

describe("安全内核单向依赖边界（静态 import 图）", () => {
  const allFiles = [
    ...walkFiles(resolve(repoRoot, "server")),
    ...walkFiles(resolve(repoRoot, "src")),
    ...walkFiles(resolve(repoRoot, "scripts")),
  ];

  const fileGraph = new Map();
  const parsedMap = new Map();
  for (const file of allFiles) {
    const parsed = extractSpecifiers(file);
    parsedMap.set(file, parsed);
    const deps = new Set();
    for (const spec of parsed.specs) {
      if (spec.startsWith(".") || spec.startsWith("/")) {
        deps.add(resolveRelative(file, spec));
      }
    }
    fileGraph.set(file, deps);
  }

  test("server/security/** 仅允许 import node:* 与同目录文件，且严禁读 process.env", () => {
    const securityFiles = walkFiles(securityDir);
    assert.ok(securityFiles.length >= 5, "server/security/ 应包含至少 5 个核心模块");

    const violations = [];
    for (const file of securityFiles) {
      const rel = toPosixRel(file);
      const { codeOnly, specs } = parsedMap.get(file);

      for (const spec of specs) {
        if (spec.startsWith("node:")) continue;
        if (spec.startsWith("./")) {
          const target = resolveRelative(file, spec);
          if (dirname(target) === securityDir) continue;
        }
        violations.push(`${rel} 非法依赖: ${spec}`);
      }

      if (/\bprocess\s*\.\s*env\b|\bprocess\s*\[\s*["']env["']\s*\]/.test(codeOnly)) {
        violations.push(`${rel} 禁止直接读取 process.env`);
      }
    }

    assert.deepEqual(violations, []);
  });

  test("核心规则/本地 AI/共享模块与 src/** 不得直接或间接依赖 server/security* 或 server/admin*", () => {
    const protectedFiles = new Set();
    const explicitProtected = [
      "server/game.js",
      "server/rule-bot.js",
      "server/ai-strategy.js",
      "server/local-ai.js",
      "server/local-ai-catalog.js",
      "server/thinking-level.js",
      "server/model-stream.js",
      "server/room-snapshot.js",
      "server/env.js",
    ];
    for (const file of allFiles) {
      const rel = toPosixRel(file);
      if (
        explicitProtected.includes(rel) ||
        rel.startsWith("server/alphazero/") ||
        rel.startsWith("src/")
      ) {
        protectedFiles.add(file);
      }
    }

    const violations = [];
    for (const start of protectedFiles) {
      const visited = new Set();
      const stack = [{ node: start, trail: [toPosixRel(start)] }];
      while (stack.length > 0) {
        const { node, trail } = stack.pop();
        if (visited.has(node)) continue;
        visited.add(node);
        const deps = fileGraph.get(node);
        if (!deps) continue;
        for (const dep of deps) {
          const depRel = toPosixRel(dep);
          if (isForbiddenSecurityTarget(depRel)) {
            violations.push([...trail, depRel].join(" -> "));
            continue;
          }
          if (!visited.has(dep)) {
            stack.push({ node: dep, trail: [...trail, depRel] });
          }
        }
      }
    }

    assert.deepEqual(violations, []);
  });

  test("test/security-kernel-contract.test.js 不 import 任何宿主业务文件", () => {
    const contractTest = resolve(repoRoot, "test", "security-kernel-contract.test.js");
    const { specs } = extractSpecifiers(contractTest);
    const violations = [];
    for (const spec of specs) {
      if (spec.startsWith("node:")) continue;
      if (spec.startsWith(".")) {
        const targetRel = toPosixRel(resolveRelative(contractTest, spec));
        if (targetRel.startsWith("server/security/")) continue;
      }
      violations.push(`security-kernel-contract.test.js 非法依赖: ${spec}`);
    }
    assert.deepEqual(violations, []);
  });
});

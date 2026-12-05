import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const projectRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
);
export const envFile = resolve(projectRoot, ".env");

export function parseEnv(text = "") {
  const values = {};
  for (const rawLine of String(text).replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(
      /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/,
    );
    if (!match) continue;
    const rawValue = match[2].trim();
    let value = rawValue;
    if (
      (rawValue.startsWith('"') && rawValue.endsWith('"')) ||
      (rawValue.startsWith("'") && rawValue.endsWith("'"))
    ) {
      value = rawValue.slice(1, -1);
      if (rawValue.startsWith('"'))
        value = value
          .replace(/\\n/g, "\n")
          .replace(/\\r/g, "\r")
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, "\\");
    } else {
      const comment = value.search(/\s#/);
      if (comment >= 0) value = value.slice(0, comment).trim();
    }
    values[match[1]] = value;
  }
  return values;
}

export function loadEnv(file = envFile) {
  if (!existsSync(file)) return {};
  const values = parseEnv(readFileSync(file, "utf8"));
  for (const [key, value] of Object.entries(values))
    if (process.env[key] === undefined) process.env[key] = value;
  return values;
}

export function maskSecret(value) {
  if (!value) return "";
  const prefix = String(value).match(/^sk-[a-z0-9]+-/i)?.[0] || "";
  return prefix + "***";
}

export function envIsIgnored(file = envFile) {
  const ignoreFile = resolve(projectRoot, ".gitignore");
  if (!existsSync(ignoreFile)) return false;
  const rules = readFileSync(ignoreFile, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#") && !line.startsWith("!"));
  return rules.some((rule) =>
    [".env", ".env*", ".env.local", ".env.*", ".env.*.local"].includes(rule),
  );
}

function formatEnvValue(value) {
  const text = String(value ?? "");
  return /^[A-Za-z0-9_./:@,+-]*$/.test(text) ? text : JSON.stringify(text);
}

export function upsertEnv(file, updates) {
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = current ? current.split(/\r?\n/) : [];
  while (lines.length && lines.at(-1) === "") lines.pop();
  const pending = new Map(
    Object.entries(updates).filter(
      ([, value]) => value !== undefined && value !== null,
    ),
  );
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(
      /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/,
    );
    if (!match || !pending.has(match[1])) continue;
    lines[i] = `${match[1]}=${formatEnvValue(pending.get(match[1]))}`;
    pending.delete(match[1]);
  }
  for (const [key, value] of pending)
    lines.push(`${key}=${formatEnvValue(value)}`);
  writeFileSync(file, lines.join("\n") + "\n", "utf8");
  return file;
}

import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { extname } from "node:path";
import { build } from "vite";

const { output } = await build({ configFile: "vite.standalone.config.js" });
const script = output.find(item => item.type === "chunk");
const stylesheet = output.find(item => item.fileName.endsWith(".css"));
if (!script || !stylesheet || output.length !== 2 || script.imports.length || script.dynamicImports.length)
  throw Error("单机版只允许一个独立脚本和一个样式表");

const assets = {};
const formats = { ".webp": "webp", ".png": "png", ".jpg": "jpeg", ".svg": "svg+xml" };
for (const directory of ["art", "gems", "window"]) {
  for (const file of (await readdir(`public/${directory}`)).sort()) {
    const format = formats[extname(file)];
    if (!format) continue;
    const path = `/${directory}/${file}`;
    assets[path] = `data:image/${format};base64,${await readFile(`public${path}`, "base64")}`;
  }
}

const css = stylesheet.source.replace(/url\(\s*["']?([^"')]+)["']?\s*\)/g, (match, path) => {
  if (path.startsWith("data:")) return match;
  if (!assets[path]) throw Error(`未找到样式资源 ${path}`);
  return `url("${assets[path]}")`;
});

let ffmpeg = "ffmpeg";
try {
  execFileSync(ffmpeg, ["-version"], { stdio: "ignore", windowsHide: true, timeout: 5000 });
} catch {
  ffmpeg = (await import("@ffmpeg-installer/ffmpeg")).default.path;
}
const sounds = {};
for (const file of (await readdir("public/sfx")).sort()) {
  if (!file.endsWith(".wav")) continue;
  const mp3 = execFileSync(ffmpeg, [
    "-nostdin", "-loglevel", "error", "-i", `public/sfx/${file}`, "-map_metadata", "-1",
    "-c:a", "libmp3lame", "-ac", "1", "-ar", "24000", "-b:a", "64k", "-f", "mp3", "pipe:1",
  ], { windowsHide: true, timeout: 15000 });
  sounds[file] = mp3.toString("base64");
}
if (Object.keys(sounds).length !== 47) throw Error("单机版需要全部 47 个音效");

const images = JSON.stringify(assets);
const audio = JSON.stringify(sounds);
const inline = `window.__INLINE_ASSETS__=${images};window.__INLINE_SFX__=${audio};\n${script.code}`;
const html = (await readFile("standalone.html", "utf8"))
  .replace("/* inline-css */", () => css)
  .replace("/* inline-js */", () => inline.replace(/<\/script/gi, "<\\/script"));
if (/ollama|<script\b[^>]*\bsrc=|<link\b[^>]*href=["'](?!data:)/i.test(html))
  throw Error("单机包仍包含本机模型或外部资源");
const notices = await readFile("THIRD_PARTY_NOTICES.md", "utf8");
const requiredNotices = notices.match(/^Required Notice: .+$/gm) ?? [];
const licenseUrl = notices.match(/^<(https:\/\/polyformproject\.org\/licenses\/noncommercial\/1\.0\.0)>$/m)?.[1];
const weightPairs = [...notices.matchAll(/(pretrained_[234]players\.pt)`\s*—\s*SHA-256:\s*`([A-F0-9]{64})`/g)];
if (!licenseUrl || !html.includes(`${licenseUrl}/`) || !requiredNotices.length ||
    requiredNotices.some(notice => !html.includes(notice)) ||
    weightPairs.length !== 3 ||
    weightPairs.some(([, file, sha256]) => !html.includes(file) || !html.includes(sha256)))
  throw Error("单机包缺少 AlphaZero 许可 URL、Required Notice 或 2/3/4 人权重 SHA-256 声明");

const target = "dist-standalone/gem-trade.html";
await mkdir("dist-standalone", { recursive: true });
await writeFile(target, html);
const total = Buffer.byteLength(html);
console.log(`${target}  ${(total / 1024 / 1024).toFixed(2)} MiB`);
for (const [label, content] of Object.entries({ images, audio, css, js: script.code })) {
  const size = Buffer.byteLength(content);
  console.log(`${label}  ${(size / 1024).toFixed(1)} KiB  ${(100 * size / total).toFixed(1)}%`);
}

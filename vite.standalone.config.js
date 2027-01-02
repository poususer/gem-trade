import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

const weightsHead = readFileSync(resolve("server/alphazero/weights-hybrid.js"), "utf8").slice(0, 8192);
const isV3Weights = /["']format["']\s*:\s*["']splendor-hybrid-int8-v3["']/.test(weightsHead);

export default defineConfig({
  plugins: [vue()],
  define: { __STANDALONE__: true },
  resolve: {
    alias: [
      { find: "node:crypto", replacement: resolve("src/standalone/crypto-shim.ts") },
      { find: /^\.\/vnet80\.js$/, replacement: resolve("src/standalone/vnet80-stub.ts") },
      { find: /[/\\]server[/\\]alphazero[/\\]vnet80\.js$/, replacement: resolve("src/standalone/vnet80-stub.ts") },
      ...(!isV3Weights
        ? [
            { find: /^\.\/uniger-v3-net\.js$/, replacement: resolve("src/standalone/uniger-v3-stub.ts") },
            { find: /[/\\]server[/\\]alphazero[/\\]uniger-v3-net\.js$/, replacement: resolve("src/standalone/uniger-v3-stub.ts") },
          ]
        : []),
    ],
  },
  build: {
    write: false,
    copyPublicDir: false,
    cssCodeSplit: false,
    assetsInlineLimit: Infinity,
    rollupOptions: {
      input: resolve("src/main-standalone.ts"),
      output: { format: "iife", inlineDynamicImports: true },
    },
  },
});

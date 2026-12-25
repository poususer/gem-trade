import { resolve } from "node:path";
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

export default defineConfig({
  plugins: [vue()],
  define: { __STANDALONE__: true },
  resolve: {
    alias: [
      { find: "node:crypto", replacement: resolve("src/standalone/crypto-shim.ts") },
      { find: /^\.\/vnet80\.js$/, replacement: resolve("src/standalone/vnet80-stub.ts") },
      { find: /[/\\]server[/\\]alphazero[/\\]vnet80\.js$/, replacement: resolve("src/standalone/vnet80-stub.ts") },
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

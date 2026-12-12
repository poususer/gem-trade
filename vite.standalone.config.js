import { resolve } from "node:path";
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

export default defineConfig({
  plugins: [vue()],
  define: { __STANDALONE__: true },
  resolve: { alias: { "node:crypto": resolve("src/standalone/crypto-shim.ts") } },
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

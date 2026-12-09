import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { fileURLToPath, URL } from "node:url";

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: [
      {
        find: /^three$/,
        replacement: fileURLToPath(
          new URL("./node_modules/three/src/Three.js", import.meta.url),
        ),
      },
    ],
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          const path = id.replace(/\\/g, "/");
          if (
            path.includes("/node_modules/three/src/math/") ||
            path.endsWith("/node_modules/three/src/constants.js") ||
            path.endsWith("/node_modules/three/src/utils.js")
          )
            return "three-math";
          if (path.includes("/node_modules/three/examples/")) return "three-addons";
          if (path.includes("/node_modules/three")) return "three-core";
          if (path.includes("/node_modules/")) return "vendor";
          return undefined;
        },
      },
    },
  },
});

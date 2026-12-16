import { defineConfig } from "vite";
import { resolve } from "node:path";
import vue from "@vitejs/plugin-vue";
import AutoImport from "unplugin-auto-import/vite";
import Components from "unplugin-vue-components/vite";
import { ElementPlusResolver } from "unplugin-vue-components/resolvers";
import tailwindcss from "tailwindcss";

export default defineConfig({
  plugins: [
    vue(),
    AutoImport({
      resolvers: [ElementPlusResolver()],
    }),
    Components({
      resolvers: [ElementPlusResolver()],
    }),
  ],
  css: {
    postcss: {
      plugins: [tailwindcss],
    },
  },
  resolve: {
    alias: {
      "@": resolve(__dirname, "./src"),
    },
  },
  build: {
    target: "es2020",
    outDir: "dist",
    assetsDir: "assets",
    minify: "terser",
    terserOptions: {
      compress: {
        drop_console: true,
        drop_debugger: true,
      },
    },
  },
  server: {
    port: 3001,
    host: "0.0.0.0",
    proxy: {
      "/api": {
        target: "http://127.0.0.1:7001",
        changeOrigin: false,
        rewrite: (path) => path.replace(/^\/api/, ""),
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq, req) => {
            const clientIP = req.socket.remoteAddress || "127.0.0.1";
            proxyReq.setHeader("X-Forwarded-For", clientIP);
            proxyReq.setHeader("X-Real-IP", clientIP);
            if (req.headers.host) {
              proxyReq.setHeader("X-Forwarded-Host", req.headers.host);
            }
          });
        },
      },
      "/ws/transfer": {
        target: "ws://127.0.0.1:7001",
        ws: true,
        changeOrigin: false,
        configure: (proxy) => {
          proxy.on("proxyReqWs", (proxyReq, req) => {
            if (req.headers.host) {
              proxyReq.setHeader("X-Forwarded-Host", req.headers.host);
            }
            proxyReq.setHeader("X-Forwarded-Proto", "http");
          });
        },
      },
    },
  },
});

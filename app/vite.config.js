import { defineConfig } from "vite";
import { sveltekit } from "@sveltejs/kit/vite";
import adapter from "@sveltejs/adapter-static";
import sirv from "sirv";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

export default defineConfig(async () => ({
  plugins: [
    sveltekit({
      adapter: adapter({
        fallback: "index.html",
      }),
    }),
    {
      name: 'serve-test-assets',

      configureServer(server) {
        server.middlewares.use('/test-assets', sirv('test/assets', { dev: true }));
      }
    }
  ],
  optimizeDeps: {
    include: ['mediabunny']
  },

  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
        protocol: "ws",
        host,
        port: 1421,
      }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
}));

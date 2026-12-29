import { defineConfig } from "vite";

import { bundleBudget } from "./bundle-budget.js";

// `vite build` writes the editor to dist-app, which the Local Service serves itself.
// The development server (`vite`) is for working on the editor: it forwards `/api`
// (HTTP and WebSocket) to the service on OPENCUT_PORT. Start the service with the same
// OPENCUT_PORT and with OPENCUT_ALLOWED_ORIGINS=http://127.0.0.1:5173.
const servicePort = process.env.OPENCUT_PORT ?? "4310";

export default defineConfig({
  plugins: [bundleBudget()],
  build: { outDir: "dist-app", emptyOutDir: true },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: `http://127.0.0.1:${servicePort}`, changeOrigin: true, ws: true },
    },
  },
});

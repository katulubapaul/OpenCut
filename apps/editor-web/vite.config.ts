import { defineConfig } from "vite";

// Development server for the editor. The editor talks to the Local Service on its own
// origin, so `/api` (HTTP and WebSocket) is forwarded to the service on OPENCUT_PORT.
// Start the service with the same OPENCUT_PORT and with
// OPENCUT_ALLOWED_ORIGINS=http://127.0.0.1:5173.
const servicePort = process.env.OPENCUT_PORT ?? "4310";

export default defineConfig({
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: `http://127.0.0.1:${servicePort}`, changeOrigin: true, ws: true },
    },
  },
});

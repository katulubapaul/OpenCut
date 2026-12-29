import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["{apps,workers,packages}/**/*.test.{ts,tsx}"],
    exclude: ["**/node_modules/**", "**/.git/**", "**/release/**"],
    watch: false,
    setupFiles: ["apps/editor-web/src/test-support/vitest-setup.ts"],
  },
});

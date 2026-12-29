import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/dist-app/**",
      "**/release/**",
      "**/coverage/**",
      "node_modules/**",
      ".kiro/**",
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
);

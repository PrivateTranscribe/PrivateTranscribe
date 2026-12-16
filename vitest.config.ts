import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    // No unit test may reach the live analytics table, even one that forgets to
    // stub fetch. The tests that cover sending clear it and stub fetch.
    env: { PRIVATETRANSCRIBE_DIAG_DISABLE_ANALYTICS: "1" },
    include: ["tests/**/*.test.{js,ts}", "src/**/*.test.{js,ts}"],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "tests/setup-validation.test.js", // Legacy test, run with npm run test:legacy
      "tests/e2e/**", // Playwright Electron suite, run with npm run test:e2e
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "text-summary", "html", "lcov"],
      include: ["src/**/*.{js,ts}"],
      exclude: [
        "src/**/*.d.ts",
        // The renderer build output; a build or an e2e run leaves it in src/dist.
        "src/dist/**",
        "src/components/**",
        "src/hooks/**",
        "src/**/*.test.{js,ts}",
        "src/vite.config.mjs",
        "src/eslint.config.js",
        "src/main.css",
        "src/App.jsx",
      ],
      thresholds: {
        statements: 60,
        branches: 50,
        functions: 50,
        lines: 60,
      },
    },
    testTimeout: 10000,
    hookTimeout: 10000,
    setupFiles: ["./tests/setup.ts"],
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});

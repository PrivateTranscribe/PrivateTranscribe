import { defineConfig } from "@playwright/test";

/**
 * Config for measurements that drive the real app (tests/e2e/*.measure.ts).
 *
 * They pass or fail on nothing: they print numbers, and they sit still for
 * minutes while they collect them. Keeping them out of playwright.config.ts
 * keeps them out of CI and out of `npm run test:e2e`.
 *
 * Run one explicitly, e.g.:
 *   npx playwright test --config playwright-measure.config.ts tests/e2e/always-on-cost.measure.ts
 */
export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: /.*\.measure\.ts$/,

  workers: 1,
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,

  timeout: 20 * 60_000,
  expect: { timeout: 15_000 },

  globalSetup: "./tests/e2e/global-setup.ts",
  outputDir: "./test-results/e2e-measure",
  reporter: [["list"]],
});

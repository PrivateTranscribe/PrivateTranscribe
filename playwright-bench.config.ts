import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

/**
 * Speed benchmarks that drive the real app (*.bench.ts). Kept out of
 * `npm run test:e2e`: a run takes minutes and needs the machine to itself.
 * scripts/benchmark-dictation-stages.js runs this config.
 */
export default defineConfig({
  ...base,
  testMatch: /.*\.bench\.ts$/,
  retries: 0,
  reporter: [["list"]],
  outputDir: "./test-results/bench",
});

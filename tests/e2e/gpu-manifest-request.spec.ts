import fs from "node:fs";
import path from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { expect, test } from "./fixtures/electron-app";
import { evidenceDir } from "./fixtures/evidence";

/**
 * Issue #203. Every launch asked updates.privatetranscribe.com for the newest
 * version number of the optional GPU engine, because the Dashboard reads the
 * engine's status and that answer carried the number. Only the GPU engine card
 * in General settings shows it, so only that card asks for it now.
 *
 * The preload counts the requests from before the app's first line runs and
 * answers them, so no run reaches the server.
 */

const shots = evidenceDir("gpu-manifest-request");
const PUBLISHED = "v99.0.0";
const PRELOAD = path.join(__dirname, "fixtures", "gpu-manifest-preload.cjs");

const requests = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as any).__ptManifestRequests as number);

async function gpuCategory(page: Page) {
  const result = await page.evaluate(() => (window as any).electronAPI.detectHardware());
  return result.detection.recommendations.gpuCategory;
}

/** Puts an engine of the version this app wants, or an older one, in the throwaway profile. */
async function installEngine(page: Page, userDataDir: string, version?: string) {
  const status = await page.evaluate(() => (window as any).electronAPI.getCudaBinaryStatus());
  const bin = path.join(userDataDir, "bin");
  const exe = process.platform === "win32" ? ".exe" : "";
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, `whisper-server-${status.platform}-cuda${exe}`), "");
  fs.writeFileSync(path.join(bin, "whisper-server-cuda-version.txt"), version ?? status.expectedVersion);
}

async function openGpuCard(page: Page) {
  await page.evaluate(() =>
    (window as any).electronAPI.openControlPanel({ page: "settings", settingsTab: "general" })
  );
  const label = page.getByText("GPU engine", { exact: true }).first();
  await label.scrollIntoViewIfNeeded();
  return page
    .locator("div")
    .filter({ has: label })
    .filter({ has: page.getByRole("button", { name: "Refresh status" }) })
    .last();
}

test.skip(!!process.env.PT_E2E_EXECUTABLE, "a packaged app takes no -r preload");
test.beforeAll(() => fs.mkdirSync(shots, { recursive: true }));

for (const gpu of ["nvidia", "amd"]) {
  test.describe(`on a PC with an ${gpu} card`, () => {
    test.use({
      appArgs: ["-r", PRELOAD],
      appEnv: { PT_E2E_GPU: gpu, PT_E2E_MANIFEST_VERSION: PUBLISHED },
    });

    test("a launch asks for no engine version, the GPU card does", async ({
      electronApp,
      controlPanel: page,
      userDataDir,
    }) => {
      expect(await gpuCategory(page)).toBe(gpu === "nvidia" ? "nvidia_cuda" : "non_nvidia_gpu");
      await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
      // The Dashboard reads the engine's status when it opens and every 5 s after.
      await page.waitForTimeout(6_000);
      const atLaunch = await requests(electronApp);
      console.log(`[gpu-manifest] ${gpu}: ${atLaunch} request(s) at launch`);
      expect(atLaunch).toBe(0);

      await installEngine(page, userDataDir);
      const card = await openGpuCard(page);
      await expect(card.getByText(`Engine ${PUBLISHED} is published.`)).toBeVisible();
      await expect(card.getByText("Current", { exact: true })).toBeVisible();
      await card.screenshot({ path: path.join(shots, `${gpu}-newer-engine.png`) });

      // Refresh reads the answer kept in memory, at most one request an hour.
      await card.getByRole("button", { name: "Refresh status" }).click();
      await page.waitForTimeout(500);
      expect(await requests(electronApp)).toBe(1);
    });

    test("an outdated engine still gets its update offer", async ({
      controlPanel: page,
      userDataDir,
    }) => {
      await installEngine(page, userDataDir, "v0.0.1");
      const card = await openGpuCard(page);
      await expect(card.getByText("Update available", { exact: true })).toBeVisible();
      await expect(card.getByRole("button", { name: "Update GPU engine" })).toBeVisible();
      await card.screenshot({ path: path.join(shots, `${gpu}-update-offer.png`) });
    });
  });
}

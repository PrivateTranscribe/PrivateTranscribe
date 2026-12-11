import fs from "node:fs";
import path from "node:path";
import type { ElectronApplication, Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures/electron-app";
import { evidenceDir } from "./fixtures/evidence";
import {
  AMD_LAPTOP,
  NO_GRAPHICS_CARD,
  NVIDIA_DRIVER_SILENT,
  RTX_DESKTOP,
  fakeGpu,
  releaseHardware,
  type FakeGpu,
} from "./fixtures/hardware";

/**
 * Issue #157. General settings offered "Download GPU engine" as the main
 * action on every Windows PC, also one with only AMD or Intel graphics, where
 * the 750 MB engine cannot help. The card now reads the same hardware check
 * as the Dashboard: when it names a graphics card that is not NVIDIA, the card
 * says so and the download becomes a quiet "Download GPU engine anyway". Any
 * other answer, a failed check included, keeps the card as it was.
 *
 * No download runs and no engine starts: hardware and engine status are
 * stubbed, so this PC's RTX 3090 does not decide what the card shows.
 */

const shots = evidenceDir("gpu-card-no-nvidia");
const HELPER = "If this PC also has an NVIDIA card without its driver";

async function stubEngineNotInstalled(app: ElectronApplication) {
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("get-cuda-binary-status");
    ipcMain.handle("get-cuda-binary-status", () => ({
      supported: true,
      installed: false,
      upToDate: false,
      version: null,
      expectedVersion: "v0.0.10",
      activeDownload: null,
    }));
    (globalThis as any).__ptDownloadCalls = 0;
    ipcMain.removeHandler("download-cuda-binary");
    ipcMain.handle("download-cuda-binary", async () => {
      (globalThis as any).__ptDownloadCalls += 1;
      return { success: false, error: "Stopped by the test before any download" };
    });
  });
}

async function openGpuCard(
  app: ElectronApplication,
  page: Page,
  gpu: FakeGpu,
  options: { hold?: boolean } = {}
) {
  await fakeGpu(app, page, gpu, options);
  await stubEngineNotInstalled(app);
  await page.evaluate(() =>
    (window as any).electronAPI.openControlPanel({ page: "settings", settingsTab: "general" })
  );
  const label = page.getByText("GPU engine", { exact: true }).first();
  await label.scrollIntoViewIfNeeded();
  await expect(label).toBeVisible();
  return page
    .locator("div")
    .filter({ has: label })
    .filter({ has: page.getByRole("button", { name: "Refresh status" }) })
    .last();
}

async function isPrimary(button: Locator) {
  const classes = (await button.getAttribute("class")) || "";
  return /(^|\s)bg-primary(\s|$)/.test(classes);
}

test.beforeAll(() => fs.mkdirSync(shots, { recursive: true }));

test("a PC with an AMD card is told so and can still download", async ({
  electronApp,
  controlPanel,
}) => {
  const card = await openGpuCard(electronApp, controlPanel, AMD_LAPTOP);

  await expect(card.getByText("No NVIDIA card", { exact: true })).toBeVisible();
  await expect(
    card.getByText("AMD Radeon(TM) Graphics is not an NVIDIA card", { exact: false })
  ).toBeVisible();
  await expect(card.getByText(HELPER, { exact: false })).toBeVisible();
  const download = card.getByRole("button", { name: "Download GPU engine anyway" });
  await expect(download).toBeVisible();
  expect(await isPrimary(download)).toBe(false);
  await expect(card.getByRole("button", { name: "Download GPU engine", exact: true })).toHaveCount(
    0
  );
  await card.screenshot({ path: path.join(shots, "amd-card.png") });

  // A card the check missed still gets its engine.
  await download.click();
  await expect(card.getByText("Stopped by the test before any download")).toBeVisible();
  expect(await electronApp.evaluate(() => (globalThis as any).__ptDownloadCalls)).toBe(1);
});

test("a slow first check never offers the download as the main action", async ({
  electronApp,
  controlPanel,
}) => {
  const card = await openGpuCard(electronApp, controlPanel, AMD_LAPTOP, { hold: true });

  // The check has not answered: nothing is green, and the helper line's space
  // is already taken, so the answer does not push the card around.
  const waiting = card.getByRole("button", { name: "Download GPU engine", exact: true });
  await expect(waiting).toBeVisible();
  expect(await isPrimary(waiting)).toBe(false);
  const helper = card.getByText(HELPER, { exact: false });
  await expect(helper).toBeHidden();
  const before = { card: (await card.boundingBox())!, helper: (await helper.boundingBox())! };
  expect(before.helper.height).toBeGreaterThan(0);
  await card.screenshot({ path: path.join(shots, "waiting-for-check.png") });

  await releaseHardware(electronApp);

  await expect(card.getByText("No NVIDIA card", { exact: true })).toBeVisible();
  await expect(helper).toBeVisible();
  const after = { card: (await card.boundingBox())!, helper: (await helper.boundingBox())! };
  // The helper line was already there: it keeps its height, and nothing
  // below it moves. Only a description that wraps differently can move it.
  expect(after.helper.height).toBe(before.helper.height);
  expect(after.card.height - before.card.height).toBeCloseTo(after.helper.y - before.helper.y, 0);
});

test("Refresh status checks the hardware again", async ({ electronApp, controlPanel }) => {
  const card = await openGpuCard(electronApp, controlPanel, AMD_LAPTOP);
  await expect(card.getByText("No NVIDIA card", { exact: true })).toBeVisible();

  // The NVIDIA driver was installed since; the detector now finds the card.
  await fakeGpu(electronApp, controlPanel, RTX_DESKTOP);
  await card.getByRole("button", { name: "Refresh status" }).click();

  const download = card.getByRole("button", { name: "Download GPU engine", exact: true });
  await expect(download).toBeVisible();
  expect(await isPrimary(download)).toBe(true);
  await expect(card.getByText("No NVIDIA card", { exact: true })).toHaveCount(0);
});

test("a late answer from an older check does not overwrite a newer one", async ({
  electronApp,
  controlPanel,
}) => {
  // The first check, from opening the card, is slow and says AMD. Refresh
  // starts a second one, which answers NVIDIA at once. The slow one landing
  // last must not put "No NVIDIA card" back.
  await fakeGpu(electronApp, controlPanel, AMD_LAPTOP);
  const amd = await controlPanel.evaluate(() => (window as any).electronAPI.detectHardware());
  await fakeGpu(electronApp, controlPanel, RTX_DESKTOP);
  const nvidia = await controlPanel.evaluate(() => (window as any).electronAPI.detectHardware());
  await electronApp.evaluate(
    ({ ipcMain }, { amd, nvidia }) => {
      const g = globalThis as any;
      let calls = 0;
      g.__ptHardwareGate = new Promise((resolve) => {
        g.__ptReleaseHardware = resolve;
      });
      ipcMain.removeHandler("detect-hardware");
      ipcMain.handle("detect-hardware", async () => {
        calls += 1;
        if (calls === 1) {
          await g.__ptHardwareGate;
          return amd;
        }
        return nvidia;
      });
    },
    { amd, nvidia }
  );
  await stubEngineNotInstalled(electronApp);
  await controlPanel.evaluate(() =>
    (window as any).electronAPI.openControlPanel({ page: "settings", settingsTab: "general" })
  );
  const label = controlPanel.getByText("GPU engine", { exact: true }).first();
  await label.scrollIntoViewIfNeeded();
  const card = controlPanel
    .locator("div")
    .filter({ has: label })
    .filter({ has: controlPanel.getByRole("button", { name: "Refresh status" }) })
    .last();

  await card.getByRole("button", { name: "Refresh status" }).click();
  const download = card.getByRole("button", { name: "Download GPU engine", exact: true });
  await expect.poll(() => isPrimary(download)).toBe(true);

  await releaseHardware(electronApp);
  await controlPanel.waitForTimeout(500);
  await expect(card.getByText("No NVIDIA card", { exact: true })).toHaveCount(0);
  expect(await isPrimary(download)).toBe(true);
});

for (const [name, gpu] of [
  ["an NVIDIA card", RTX_DESKTOP],
  ["an NVIDIA card whose driver did not answer", NVIDIA_DRIVER_SILENT],
  ["no graphics card found, which is also what a failed check returns", NO_GRAPHICS_CARD],
] as const) {
  test(`a PC with ${name} keeps the download as the main action`, async ({
    electronApp,
    controlPanel,
  }) => {
    const card = await openGpuCard(electronApp, controlPanel, gpu);

    const download = card.getByRole("button", { name: "Download GPU engine", exact: true });
    await expect(download).toBeVisible();
    // Primary once the check has answered.
    await expect.poll(() => isPrimary(download)).toBe(true);
    await expect(card.getByText("Not installed", { exact: true })).toBeVisible();
    await expect(card.getByText("No NVIDIA card", { exact: true })).toHaveCount(0);
    await expect(card.getByText(HELPER, { exact: false })).toHaveCount(0);
    await card.screenshot({ path: path.join(shots, `${gpu.gpuCategory}.png`) });
  });
}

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
  type FakeGpu,
} from "./fixtures/hardware";

/**
 * Issue #157. General settings offered "Download GPU engine" as the main
 * action on every Windows PC, also one with only AMD or Intel graphics, where
 * the 750 MB engine cannot help. The card now reads the same hardware check
 * as the Dashboard: with no NVIDIA card found it says what it found and the
 * download becomes a quiet "Download anyway", because the check can miss a
 * card whose driver did not answer.
 *
 * No download runs and no engine starts: hardware and engine status are
 * stubbed, so this PC's RTX 3090 does not decide what the card shows.
 */

const shots = evidenceDir("gpu-card-no-nvidia");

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

async function openGpuCard(app: ElectronApplication, page: Page, gpu: FakeGpu) {
  await fakeGpu(app, page, gpu);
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
    card.getByText("This PC's graphics card is AMD Radeon(TM) Graphics.", { exact: false })
  ).toBeVisible();
  const download = card.getByRole("button", { name: "Download anyway" });
  await expect(download).toBeVisible();
  expect(await isPrimary(download)).toBe(false);
  await expect(card.getByRole("button", { name: "Download GPU engine" })).toHaveCount(0);
  await card.screenshot({ path: path.join(shots, "amd-card.png") });

  // A card the check missed still gets its engine.
  await download.click();
  await expect(card.getByText("Stopped by the test before any download")).toBeVisible();
  expect(await electronApp.evaluate(() => (globalThis as any).__ptDownloadCalls)).toBe(1);
});

test("a PC with no graphics card is told so", async ({ electronApp, controlPanel }) => {
  const card = await openGpuCard(electronApp, controlPanel, NO_GRAPHICS_CARD);

  await expect(card.getByText("No NVIDIA card", { exact: true })).toBeVisible();
  await expect(
    card.getByText("No graphics card was found on this PC.", { exact: false })
  ).toBeVisible();
  const download = card.getByRole("button", { name: "Download anyway" });
  await expect(download).toBeVisible();
  expect(await isPrimary(download)).toBe(false);
  await card.screenshot({ path: path.join(shots, "no-graphics-card.png") });
});

for (const [name, gpu] of [
  ["an NVIDIA card", RTX_DESKTOP],
  ["an NVIDIA card whose driver did not answer", NVIDIA_DRIVER_SILENT],
] as const) {
  test(`a PC with ${name} keeps the download as the main action`, async ({
    electronApp,
    controlPanel,
  }) => {
    const card = await openGpuCard(electronApp, controlPanel, gpu);

    const download = card.getByRole("button", { name: "Download GPU engine" });
    await expect(download).toBeVisible();
    expect(await isPrimary(download)).toBe(true);
    await expect(card.getByText("Not installed", { exact: true })).toBeVisible();
    await expect(card.getByText("No NVIDIA card", { exact: true })).toHaveCount(0);
    await card.screenshot({ path: path.join(shots, `${gpu.gpuCategory}.png`) });
  });
}

import type { ElectronApplication, Page } from "@playwright/test";
import { expect, test } from "./fixtures/electron-app";

/**
 * Setup's words for the dictation key on GNOME Wayland. Someone who chose Hold
 * and cancelled GNOME's window has a key that works as Tap, and was still told
 * to let go of it, which left the microphone recording.
 *
 * GNOME's answer is a stand-in, so this runs on every platform.
 */

test.use({
  completeOnboarding: false,
  appEnv: { PRIVATETRANSCRIBE_DIAG_DISABLE_OVERLAY_WINDOW: "1" },
});

async function openSetup(app: ElectronApplication, page: Page, step: number, gnomeHold: object) {
  await app.evaluate(({ ipcMain }, hold) => {
    ipcMain.removeHandler("get-hotkey-mode-info");
    ipcMain.handle("get-hotkey-mode-info", async () => ({ isUsingGnome: false, gnomeHold: hold }));
  }, gnomeHold);
  await page.evaluate((at) => {
    localStorage.removeItem("onboardingCompleted");
    localStorage.setItem("activationMode", "push");
    localStorage.setItem("onboardingCurrentStep", String(at));
  }, step);
  await page.reload({ waitUntil: "domcontentloaded" });
}

test("a hold key GNOME refused is described as tap", async ({
  controlPanel: page,
  electronApp,
}) => {
  const refused = { probed: true, available: true, active: false, declined: true };
  await openSetup(electronApp, page, 4, refused);
  await expect(page.getByTestId("onboarding-gnome-hold")).toContainText("works as Tap for now");
  await expect(page.getByText(/ to start\/stop$/)).toBeVisible();

  await openSetup(electronApp, page, 5, refused);
  await expect(page.getByText("once to start and again to stop.")).toBeVisible();
  await expect(page.getByText("then release to transcribe")).toHaveCount(0);
});

test("a hold key GNOME allowed is described as hold", async ({
  controlPanel: page,
  electronApp,
}) => {
  await openSetup(electronApp, page, 5, { probed: true, available: true, active: true });
  await expect(page.getByText("while speaking, then release to transcribe.")).toBeVisible();
});

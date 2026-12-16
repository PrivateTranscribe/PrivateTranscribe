import path from "node:path";
import { expect, test } from "./fixtures/electron-app";
import { configureLocalWhisperDictation, recordingHalo } from "./fixtures/app-drive";

test.use({ fakeAudioCaptureFile: path.resolve("tests/fixtures/dictation/banana.wav") });

type MicGate = Window & { releaseMic?: () => void };

// Electron can keep painting the green mic even when its native window is
// hidden. Check what the tray's Show overlay item uses, not just the DOM.
for (const scenario of ["hide", "minimize", "hide while recording", "snooze", "Escape"]) {
  test(`clicking the overlay with a slow microphone - ${scenario}`, async ({
    electronApp,
    overlayWindow: overlay,
  }) => {
    test.skip(process.platform !== "win32" && scenario !== "Escape", "Windows window recovery");
    await configureLocalWhisperDictation(overlay, {
      autoPaste: "false",
      onboardingCompleted: "true",
    });
    const native = await electronApp.browserWindow(overlay);
    const visible = () =>
      native.evaluate((win: Electron.BrowserWindow) => win.isVisible() && !win.isMinimized());
    await expect.poll(visible).toBe(true);

    // Hold the fake stream just before it reaches the recorder. Only release
    // it after the window event or Escape, regardless of machine speed.
    await overlay.evaluate(() => {
      const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        navigator.mediaDevices.getUserMedia = get;
        const stream = await get(constraints);
        await new Promise<void>((resolve) => {
          (window as MicGate).releaseMic = resolve;
        });
        return stream;
      };
    });
    const button = overlay.getByRole("button", { name: "Dictation overlay" });
    await button.click();
    await overlay.waitForFunction(() => Boolean((window as MicGate).releaseMic));
    if (scenario === "Escape") await overlay.keyboard.press("Escape");
    if (scenario === "snooze")
      await overlay.evaluate(() => window.electronAPI.snoozeOverlay!(60000));
    if (scenario === "hide") await native.evaluate((win: Electron.BrowserWindow) => win.hide());
    if (scenario === "minimize")
      await native.evaluate((win: Electron.BrowserWindow) => win.minimize());
    if (scenario !== "hide while recording" && scenario !== "Escape") {
      await expect.poll(visible).toBe(false);
    }
    await overlay.evaluate(() => (window as MicGate).releaseMic!());

    if (scenario === "Escape") {
      // The next click must start a fresh recording, not stop a hidden one.
      await expect.poll(visible).toBe(true);
      await expect(recordingHalo(overlay)).toHaveCount(0);
      await button.click();
    }
    await expect(recordingHalo(overlay)).toHaveCount(1);
    if (scenario === "hide while recording") {
      await native.evaluate((win: Electron.BrowserWindow) => win.hide());
    }
    if (scenario === "snooze") {
      expect((await overlay.evaluate(() => window.electronAPI.getOverlayState!())).mode).toBe(
        "snoozed"
      );
      expect(await visible()).toBe(false);
      await overlay.evaluate(() => window.electronAPI.showDictationPanel());
    }
    await expect.poll(visible).toBe(true);
    await expect(recordingHalo(overlay)).toHaveCount(1);
    await overlay.keyboard.press("Escape");
    await expect(recordingHalo(overlay)).toHaveCount(0);
  });
}

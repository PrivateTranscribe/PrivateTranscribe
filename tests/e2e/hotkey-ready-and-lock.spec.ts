import path from "node:path";
import { expect, test } from "./fixtures/electron-app";
import {
  catchInstance,
  configureLocalWhisperDictation,
  historyTexts,
  installAppRequire,
  readPastes,
  recordingHalo,
  recordPastes,
  tapMainLog,
} from "./fixtures/app-drive";

test.skip(
  process.platform !== "win32",
  "Windows only: drives the Windows key listener and the Windows lock screen"
);

/**
 * The dictation key after launch and through a lock, in the running app.
 *
 * Both tests run the real key listener on F20, a key no keyboard here has, so
 * nothing is read from or sent to the developer's desktop. The global shortcut
 * stays off, as in every e2e run.
 */
test.use({
  // The recording hears this file, never the developer's microphone.
  fakeAudioCaptureFile: path.resolve(__dirname, "..", "fixtures", "dictation", "banana.wav"),
  useThrowawayHome: true,
  appEnv: {
    PT_LOG_LEVEL: "debug",
    DICTATION_KEY: "F20",
    PRIVATETRANSCRIBE_DIAG_DISABLE_WINDOWS_KEY_LISTENER: "0",
  },
});

type LaunchStages = Record<string, number>;

const launchStages = (app: Parameters<typeof installAppRequire>[0]) =>
  app.evaluate(
    () =>
      (globalThis as any)
        .__ptE2eRequire("src/helpers/launchTiming.js")
        .getLaunchStages() as LaunchStages
  );

test("the key listener starts as soon as the hotkey is registered", async ({ electronApp }) => {
  await installAppRequire(electronApp);
  await expect
    .poll(async () => (await launchStages(electronApp)).keyListenerReady, { timeout: 20_000 })
    .toBeTruthy();
  const stages = await launchStages(electronApp);

  // It used to wait 3 seconds after the windows and the tray, and the hotkey
  // 1 second after the control panel loaded.
  expect(stages.keyListenerStartTimer - stages.hotkeyRegistered).toBeLessThan(1_000);
  expect(stages.keyListenerReady).toBeGreaterThanOrEqual(stages.keyListenerStartTimer);
});

test("locking the PC while the key is held throws the recording away", async ({
  electronApp,
  overlayWindow,
}) => {
  await recordPastes(electronApp);
  await tapMainLog(electronApp);
  await electronApp.evaluate(() => {
    (globalThis as any).__ptE2eRequire("src/helpers/microphoneAccess.js").allow("e2e");
  });
  await catchInstance(electronApp, {
    key: "keys",
    modulePath: "src/helpers/windowsKeyManager.js",
    method: "isListening",
  });

  // Hold mode, which restarts the listener on F20 and so hands over its live instance.
  await electronApp.evaluate(({ ipcMain }) => {
    ipcMain.emit("activation-mode-changed", {}, "push");
  });
  await expect
    .poll(() => electronApp.evaluate(() => Boolean((globalThis as any).__ptE2eLive.keys)))
    .toBe(true);
  expect(await electronApp.evaluate(() => (globalThis as any).__ptE2eLive.keys.currentKey)).toBe(
    "F20"
  );

  // The key goes down and stays down past the hold threshold.
  await electronApp.evaluate(() => {
    (globalThis as any).__ptE2eLive.keys.emit("key-down", "F20");
  });
  await expect(recordingHalo(overlayWindow)).toHaveCount(1, { timeout: 30_000 });

  await electronApp.evaluate(({ powerMonitor }) => {
    powerMonitor.emit("lock-screen");
  });
  await expect(recordingHalo(overlayWindow)).toHaveCount(0, { timeout: 5_000 });

  // The release, after unlock, starts and pastes nothing.
  await electronApp.evaluate(() => {
    (globalThis as any).__ptE2eLive.keys.emit("key-up", "F20");
  });
  await overlayWindow.waitForTimeout(2_000);
  await expect(recordingHalo(overlayWindow)).toHaveCount(0);
  expect(await readPastes(electronApp)).toEqual([]);

  const log = await electronApp.evaluate(() => (globalThis as any).__ptE2eLog as any[]);
  expect(log.some((line) => line.message.includes("PC locked while the dictation key"))).toBe(true);
});

test.describe("a lock during a hands-free dictation", () => {
  // A real transcription, so the test can see where the text went.
  test.use({ seedRealWhisperModels: ["base"] });

  test("ends the recording, keeps its text in History and pastes nothing", async ({
    electronApp,
    overlayWindow,
  }) => {
    await installAppRequire(electronApp);
    await configureLocalWhisperDictation(overlayWindow);
    await recordPastes(electronApp);
    await electronApp.evaluate(() => {
      (globalThis as any).__ptE2eRequire("src/helpers/microphoneAccess.js").allow("e2e");
    });
    await catchInstance(electronApp, {
      key: "keys",
      modulePath: "src/helpers/windowsKeyManager.js",
      method: "isListening",
    });

    // Tap mode, which restarts the listener on F20 and so hands over its live instance.
    await electronApp.evaluate(({ ipcMain }) => {
      ipcMain.emit("activation-mode-changed", {}, "tap");
    });
    await expect
      .poll(() => electronApp.evaluate(() => Boolean((globalThis as any).__ptE2eLive.keys)))
      .toBe(true);
    const tap = () =>
      electronApp.evaluate(() => {
        const keys = (globalThis as any).__ptE2eLive.keys;
        keys.emit("key-down", "F20");
        keys.emit("key-up", "F20");
      });

    // A tap starts a recording that no key holds.
    await tap();
    await expect(recordingHalo(overlayWindow)).toHaveCount(1, { timeout: 30_000 });
    await overlayWindow.waitForTimeout(2_500);

    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit("lock-screen");
    });
    await expect(recordingHalo(overlayWindow)).toHaveCount(0, { timeout: 5_000 });

    // The words spoken before the lock reach History, and nothing is pasted.
    await expect
      .poll(() => historyTexts(overlayWindow), { timeout: 60_000 })
      .toEqual([expect.stringMatching(/banana/i)]);
    expect(await readPastes(electronApp)).toEqual([]);

    // The notice waits for the unlock.
    const notice = overlayWindow.getByText("The PC locked during this dictation");
    await expect(notice).toHaveCount(0);
    await electronApp.evaluate(({ powerMonitor }) => {
      powerMonitor.emit("unlock-screen");
    });
    await expect(notice).toBeVisible({ timeout: 5_000 });

    // The next dictation pastes as usual.
    await tap();
    await expect(recordingHalo(overlayWindow)).toHaveCount(1, { timeout: 30_000 });
    await overlayWindow.waitForTimeout(2_500);
    await tap();
    await expect
      .poll(async () => (await readPastes(electronApp)).length, { timeout: 60_000 })
      .toBe(1);
    expect((await historyTexts(overlayWindow)).length).toBe(2);
  });
});

test("the mic watcher stays off while muting a call is off", async ({ electronApp }) => {
  await installAppRequire(electronApp);
  await expect
    .poll(async () => (await launchStages(electronApp)).keyListenerReady, { timeout: 20_000 })
    .toBeTruthy();
  // The setting is read from the page right after the key listener starts.
  await electronApp.evaluate(() => new Promise((resolve) => setTimeout(resolve, 2_000)));

  const watcher = await electronApp.evaluate(() => {
    const micWatcher = (globalThis as any).__ptE2eRequire("src/helpers/micWatcher.js");
    return { running: micWatcher.process !== null, supported: micWatcher.isSupported };
  });
  // It used to start for everyone at launch and walk the audio sessions every second.
  expect(watcher).toEqual({ running: false, supported: true });
});

test("turning call muting on and off starts and stops the mic watcher at once", async ({
  electronApp,
  controlPanel,
}) => {
  await installAppRequire(electronApp);
  const watcherRunning = () =>
    electronApp.evaluate(
      () => (globalThis as any).__ptE2eRequire("src/helpers/micWatcher.js").process !== null
    );

  // Settings opens on General; the call mute section is under More settings there.
  await controlPanel.getByRole("button", { name: "Settings", exact: true }).click();
  await controlPanel.locator("summary", { hasText: "More settings" }).click();
  const toggle = controlPanel.getByRole("button", { name: "Mute my voice call while dictating" });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect.poll(watcherRunning).toBe(true);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect.poll(watcherRunning).toBe(false);
});

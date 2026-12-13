import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { installAppRequire } from "./fixtures/app-drive";
import { test, expect } from "./fixtures/electron-app";

/**
 * The dictation key on a real X11 desktop (#194). X11 repeats a held key and
 * Linux shortcuts report presses only, so a key held a little too long used to
 * start dictation and stop it again at once.
 *
 * This needs what CI has not got: a logged-in X11 session that autorepeats real
 * key events. It runs on the Linux test VM, where `keys.py` presses keys
 * through /dev/uinput (passwordless sudo).
 */
const REAL_KEYS = process.platform === "linux" && process.env.PT_E2E_REAL_KEYS === "1";
test.skip(!REAL_KEYS, "needs the Linux test VM: an X11 session and /dev/uinput");

const KEYS_SCRIPT = process.env.PT_E2E_KEYS_SCRIPT ?? path.join(os.homedir(), "keys.py");

test.use({
  // A toggle starts a recording: it hears this file, never a microphone.
  fakeAudioCaptureFile: path.resolve(__dirname, "..", "fixtures", "dictation", "banana.wav"),
  appEnv: { PRIVATETRANSCRIBE_DIAG_DISABLE_GLOBAL_SHORTCUT: "0" },
});

const pressKeys = (...args: string[]) =>
  execFileSync("sudo", ["-n", "python3", KEYS_SCRIPT, ...args], { stdio: "inherit" });

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a held dictation key counts once, and a start and stop a second apart count twice", async ({
  electronApp: app,
}) => {
  await expect
    .poll(
      () =>
        app.evaluate(
          ({ globalShortcut }) =>
            globalShortcut.isRegistered("CommandOrControl+Space") ||
            globalShortcut.isRegistered("Control+Space")
        ),
      { timeout: 30_000 }
    )
    .toBe(true);

  // Setup normally records this; without it the key opens setup instead.
  await installAppRequire(app);
  await app.evaluate(() => {
    const g = globalThis as unknown as {
      __ptE2eRequire: (p: string) => { allow(s: string): void };
    };
    g.__ptE2eRequire("src/helpers/microphoneAccess.js").allow("e2e");
  });

  // Count the toggles the main process sends any window.
  await app.evaluate(({ BrowserWindow, app: electronApp }) => {
    const g = globalThis as unknown as { __ptToggles?: number };
    g.__ptToggles = 0;
    const watch = (win: Electron.BrowserWindow) => {
      const contents = win.webContents;
      const original = contents.send.bind(contents);
      contents.send = (channel: string, ...args: unknown[]) => {
        if (channel === "toggle-dictation") g.__ptToggles! += 1;
        return original(channel, ...args);
      };
    };
    BrowserWindow.getAllWindows().forEach(watch);
    electronApp.on("browser-window-created", (_event, win) => watch(win));
  });
  const toggles = () =>
    app.evaluate(() => (globalThis as unknown as { __ptToggles?: number }).__ptToggles ?? 0);

  // Held for 1.5 s: X11 sends about twenty repeats after its delay.
  pressKeys("hold", "1.5", "ctrl+space");
  await pause(1_500);
  expect(await toggles()).toBe(1);

  // Stop it with a tap once the repeat delay is over.
  await pause(1_000);
  pressKeys("tap", "ctrl+space");
  await pause(1_000);
  expect(await toggles()).toBe(2);

  // A quick start and stop, one second apart.
  await pause(1_000);
  pressKeys("taps", "1.0", "ctrl+space", "2");
  await pause(1_000);
  expect(await toggles()).toBe(4);
});

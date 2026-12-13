import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { installAppRequire } from "./fixtures/app-drive";
import { test, expect } from "./fixtures/electron-app";

/**
 * The dictation key on GNOME Wayland without the GlobalShortcuts portal, as on
 * Ubuntu 24.04 (#195). GNOME lets no app grab a key there, so the app adds a
 * GNOME custom shortcut that runs dbus-send, and a D-Bus service in the app
 * toggles dictation.
 *
 * It needs a logged-in GNOME Wayland session and real key events, so it runs
 * on the Linux test VM, where `keys.py` presses keys through /dev/uinput.
 */
const REAL_KEYS =
  process.platform === "linux" &&
  process.env.PT_E2E_REAL_KEYS === "1" &&
  process.env.XDG_SESSION_TYPE === "wayland";
test.skip(!REAL_KEYS, "needs the Linux test VM: a GNOME Wayland session and /dev/uinput");

const KEYS_SCRIPT = process.env.PT_E2E_KEYS_SCRIPT ?? path.join(os.homedir(), "keys.py");
const BINDING_PATH =
  "org.gnome.settings-daemon.plugins.media-keys.custom-keybinding:/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/PrivateTranscribe/";

test.use({
  // A toggle starts a recording: it hears this file, never a microphone.
  fakeAudioCaptureFile: path.resolve(__dirname, "..", "fixtures", "dictation", "banana.wav"),
  appEnv: { PRIVATETRANSCRIBE_DIAG_DISABLE_GLOBAL_SHORTCUT: "0" },
});

const pressKeys = (...args: string[]) =>
  execFileSync("sudo", ["-n", "python3", KEYS_SCRIPT, ...args], { stdio: "inherit" });

const gsettings = (key: string) =>
  execFileSync("gsettings", ["get", BINDING_PATH, key], { encoding: "utf8" }).trim();

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a tap of the dictation key reaches the app through GNOME's custom shortcut", async ({
  electronApp: app,
}) => {
  await expect.poll(() => gsettings("binding"), { timeout: 30_000 }).toBe("'<Control>space'");
  expect(gsettings("command")).toContain("com.PrivateTranscribe.App.Toggle");

  await installAppRequire(app);
  await app.evaluate(() => {
    const g = globalThis as unknown as {
      __ptE2eRequire: (p: string) => { allow(s: string): void };
    };
    g.__ptE2eRequire("src/helpers/microphoneAccess.js").allow("e2e");
  });

  // Note when the main process sends each toggle.
  await app.evaluate(({ BrowserWindow, app: electronApp }) => {
    const g = globalThis as unknown as { __ptToggleTimes?: number[] };
    g.__ptToggleTimes = [];
    const watch = (win: Electron.BrowserWindow) => {
      const contents = win.webContents;
      const original = contents.send.bind(contents);
      contents.send = (channel: string, ...args: unknown[]) => {
        if (channel === "toggle-dictation") g.__ptToggleTimes!.push(Date.now());
        return original(channel, ...args);
      };
    };
    BrowserWindow.getAllWindows().forEach(watch);
    electronApp.on("browser-window-created", (_event, win) => watch(win));
  });
  const toggleTimes = () =>
    app.evaluate(
      () => (globalThis as unknown as { __ptToggleTimes?: number[] }).__ptToggleTimes ?? []
    );

  const firstTap = Date.now();
  pressKeys("tap", "ctrl+space");
  await expect.poll(async () => (await toggleTimes()).length, { timeout: 5_000 }).toBe(1);

  await pause(1_000);
  pressKeys("tap", "ctrl+space");
  await expect.poll(async () => (await toggleTimes()).length, { timeout: 5_000 }).toBe(2);

  const [first] = await toggleTimes();
  // keys.py waits a second for the new input device before it presses.
  console.log(`key to toggle: ${first - firstTap - 1_000} ms after the press`);
});

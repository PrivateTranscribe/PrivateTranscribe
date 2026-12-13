import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installAppRequire, recordingHalo } from "./fixtures/app-drive";
import type { ElectronApplication } from "@playwright/test";
import { test, expect } from "./fixtures/electron-app";

/**
 * App keys on GNOME Wayland (#195). GNOME lets no app grab a key there.
 *
 * - Tap mode, and every GNOME without the GlobalShortcuts portal (Ubuntu
 *   24.04): the app adds a GNOME custom shortcut that runs dbus-send, and a
 *   D-Bus service in the app toggles dictation.
 * - Hold mode, where the portal exists (Ubuntu 26.04): the portal reports the
 *   key going down and up. GNOME asks once per key before it gives the app a
 *   held key, so approve "Start and stop dictation" on the VM before the
 *   first run, and again after deleting the app's shortcuts in Settings.
 * - Read Aloud's key is a custom shortcut too, since under XWayland Electron's
 *   own shortcuts fire only while the app's window has focus.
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

const customKeybindings = () =>
  execFileSync(
    "gsettings",
    ["get", "org.gnome.settings-daemon.plugins.media-keys", "custom-keybindings"],
    { encoding: "utf8" }
  ).trim();

type Sent = { channel: string; at: number };

/** Note each message the main process sends a window, with its time. */
async function recordSends(app: ElectronApplication): Promise<() => Promise<Sent[]>> {
  await app.evaluate(({ BrowserWindow, app: electronApp }) => {
    const g = globalThis as unknown as { __ptSent?: Array<{ channel: string; at: number }> };
    g.__ptSent = [];
    const watch = (win: Electron.BrowserWindow) => {
      const contents = win.webContents;
      const original = contents.send.bind(contents);
      contents.send = (channel: string, ...args: unknown[]) => {
        g.__ptSent!.push({ channel, at: Date.now() });
        return original(channel, ...args);
      };
    };
    BrowserWindow.getAllWindows().forEach(watch);
    electronApp.on("browser-window-created", (_event, win) => watch(win));
  });
  return () =>
    app.evaluate(() => (globalThis as unknown as { __ptSent?: Sent[] }).__ptSent ?? []) as Promise<
      Sent[]
    >;
}

/**
 * The fixture points XDG_CONFIG_HOME at a throwaway folder, so no run touches
 * the real start-at-login entry. GNOME's settings client reads its database
 * from there too, while writes go to the real one, so the app would read back
 * an empty shortcut list and drop the entries it just wrote. Link the real
 * database in before the app starts again.
 */
function shareGnomeSettings(userDataDir: string) {
  const configDir = path.join(userDataDir, "xdg-config");
  fs.mkdirSync(configDir, { recursive: true });
  const link = path.join(configDir, "dconf");
  if (!fs.existsSync(link)) fs.symlinkSync(path.join(os.homedir(), ".config", "dconf"), link);
}

async function allowMicrophone(app: ElectronApplication) {
  await installAppRequire(app);
  await app.evaluate(() => {
    const g = globalThis as unknown as {
      __ptE2eRequire: (p: string) => { allow(s: string): void };
    };
    g.__ptE2eRequire("src/helpers/microphoneAccess.js").allow("e2e");
  });
}

test("a tap of the dictation key reaches the app through GNOME's custom shortcut", async ({
  userDataDir,
  controlPanel,
  relaunchElectronApp,
}) => {
  // Hold and Both, the default, go through the portal instead.
  await controlPanel.evaluate(() => localStorage.setItem("activationMode", "tap"));
  shareGnomeSettings(userDataDir);
  const { electronApp: app } = await relaunchElectronApp();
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

test("a held dictation key records while held, through GNOME's shortcuts portal", async ({
  userDataDir,
  controlPanel,
  relaunchElectronApp,
}) => {
  await controlPanel.evaluate(() => localStorage.setItem("activationMode", "push"));
  shareGnomeSettings(userDataDir);
  const { electronApp: app, controlPanel: panel, overlayWindow } = await relaunchElectronApp();
  const holdState = async () =>
    (await panel.evaluate(() => window.electronAPI?.getHotkeyModeInfo?.()))?.gnomeHold;

  // The portal answers within a second once GNOME has approved the key.
  await expect
    .poll(holdState, {
      // Time for someone at the VM to approve GNOME's dialog on a first run.
      timeout: 90_000,
    })
    .toEqual({ available: true, active: true });
  // GNOME gives a key to a custom shortcut before the portal, so it is gone.
  expect(customKeybindings()).not.toContain("/PrivateTranscribe/'");

  await allowMicrophone(app);
  const sends = await recordSends(app);
  const dictation = async () =>
    (await sends())
      .filter((m) => /^(start|stop|toggle|cancel)-dictation$/.test(m.channel))
      .map((m) => m.channel);

  // Hold the key without blocking this process, so the overlay can be watched
  // while it is down.
  const holding = spawn("sudo", ["-n", "python3", KEYS_SCRIPT, "hold", "2.5", "ctrl+space"], {
    stdio: "inherit",
  });
  const released = new Promise((resolve) => holding.on("exit", resolve));
  const pressedAt = Date.now();
  await expect(recordingHalo(overlayWindow)).toBeVisible({ timeout: 2_500 });
  console.log(`recording ${Date.now() - pressedAt - 1_000} ms after the key went down`);
  expect(await dictation()).toEqual(["start-dictation"]);
  await released;
  // GNOME repeats Activated about every 30 ms while the key is down; one hold
  // is still one recording, and it ends when the key comes up.
  await expect.poll(dictation, { timeout: 5_000 }).toEqual(["start-dictation", "stop-dictation"]);
  await expect(recordingHalo(overlayWindow)).toBeHidden({ timeout: 10_000 });

  // Switching the mode in Settings moves the key between the portal and the
  // custom shortcut, with no restart.
  await panel.getByRole("button", { name: "Dictation", exact: true }).click();
  await panel.getByRole("button", { name: "Tap", exact: true }).click();
  await expect.poll(holdState, { timeout: 10_000 }).toEqual({ available: true, active: false });
  await expect.poll(() => gsettings("binding"), { timeout: 10_000 }).toBe("'<Control>space'");

  await panel.getByRole("button", { name: "Hold", exact: true }).click();
  await expect.poll(holdState, { timeout: 10_000 }).toEqual({ available: true, active: true });
  expect(customKeybindings()).not.toContain("/PrivateTranscribe/'");
});

test.describe("the Read Aloud key", () => {
  // Read Aloud holds its key only once a voice model is installed.
  test.use({ seedKokoroModel: true });
  let selectionOwner: ChildProcess | null = null;
  test.afterEach(() => {
    selectionOwner?.kill();
    selectionOwner = null;
  });

  test("reads the selected text through a GNOME custom shortcut", async ({
    userDataDir,
    controlPanel,
    relaunchElectronApp,
  }) => {
    const SELECTED = "Read this line, selected on GNOME Wayland.";
    await controlPanel.evaluate(() => {
      localStorage.setItem("readAloudEnabled", "true");
      localStorage.setItem("readAloudHotkey", "Ctrl+Alt+R");
      // Keeps the dictation key off the portal, which would ask GNOME first.
      localStorage.setItem("activationMode", "tap");
    });
    shareGnomeSettings(userDataDir);
    const { electronApp: app } = await relaunchElectronApp();

    await expect
      .poll(customKeybindings, { timeout: 30_000 })
      .toContain("/PrivateTranscribe-key-ctrl-alt-r/");
    const sends = await recordSends(app);

    // wl-copy owns the primary selection, as an editor does once the user
    // selects a line.
    selectionOwner = spawn("wl-copy", ["--primary", "--foreground", SELECTED], {
      stdio: "ignore",
    });
    await pause(500);

    pressKeys("tap", "ctrl+alt+r");
    // The press reached the app: it read the selection and answered the
    // overlay, with the text or with why there was none to read.
    await expect
      .poll(
        async () => (await sends()).filter((m) => /^readaloud-(speak|notice)$/.test(m.channel)),
        { timeout: 15_000 }
      )
      .toHaveLength(1);
  });
});

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installAppRequire, readPastes, recordingHalo, recordPastes } from "./fixtures/app-drive";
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
 *   held key; the tests answer its window with keys.py.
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
  // PT_E2E_OZONE=x11 runs the app under XWayland, where the X11 repeat guard
  // is on (#194) and GNOME's presses must skip it.
  appArgs: process.env.PT_E2E_OZONE ? [`--ozone-platform=${process.env.PT_E2E_OZONE}`] : [],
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

type Sent = { channel: string; at: number; op?: unknown };

/**
 * Note each message the main process sends a window, with its time. A later
 * call clears the list; the windows are watched once, so nothing counts twice.
 */
async function recordSends(app: ElectronApplication): Promise<() => Promise<Sent[]>> {
  await app.evaluate(({ BrowserWindow, app: electronApp }) => {
    const g = globalThis as unknown as {
      __ptSent?: Array<{ channel: string; at: number; op?: unknown }>;
      __ptSendsWatched?: boolean;
    };
    g.__ptSent = [];
    if (g.__ptSendsWatched) return;
    g.__ptSendsWatched = true;
    const watch = (win: Electron.BrowserWindow) => {
      const contents = win.webContents;
      const original = contents.send.bind(contents);
      contents.send = (channel: string, ...args: unknown[]) => {
        g.__ptSent!.push({ channel, at: Date.now(), op: (args[0] as { op?: unknown })?.op });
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

/**
 * GNOME remembers each shortcut it has allowed the app, in dconf, and asks
 * again only about a new one. Forget them, so a test that needs GNOME's
 * window gets it whatever ran before.
 */
function forgetGnomeApprovals() {
  execFileSync("dconf", [
    "reset",
    "-f",
    "/org/gnome/settings-daemon/global-shortcuts/privatetranscribe/",
  ]);
}

/** Whether the app is waiting on a portal request, such as GNOME's window. */
function portalRequestPending() {
  try {
    const tree = execFileSync("busctl", ["--user", "tree", "org.freedesktop.portal.Desktop"], {
      encoding: "utf8",
    });
    return /\/request\/\S*\/privatetranscribe_/.test(tree);
  } catch {
    return false;
  }
}

/**
 * Answer GNOME's "Add Keyboard Shortcuts" window. It opens with the shortcut
 * row focused, where Enter edits the key, so Add is Shift+Tab then Enter and
 * Cancel is Esc. With `ifShown`, a window that never opens is fine: GNOME
 * only asks about a key it hasn't approved.
 */
async function answerGnomeWindow(answer: "add" | "cancel", { ifShown = false } = {}) {
  const deadline = Date.now() + (ifShown ? 8_000 : 30_000);
  while (!portalRequestPending()) {
    if (Date.now() > deadline) {
      if (ifShown) return false;
      throw new Error("GNOME's Add Keyboard Shortcuts window never opened");
    }
    await pause(250);
  }
  await pause(1_500); // The window animates in before it takes keys.
  if (answer === "add") {
    pressKeys("tap", "shift+tab");
    pressKeys("tap", "enter");
  } else {
    pressKeys("tap", "esc");
  }
  await expect.poll(portalRequestPending, { timeout: 10_000 }).toBe(false);
  return true;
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
  // The app writes the shortcut's name, key and command, then lists it.
  await expect
    .poll(customKeybindings, { timeout: 30_000 })
    .toContain("/custom-keybindings/PrivateTranscribe/'");
  expect(gsettings("binding")).toBe("'<Control>space'");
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

  // A run after the decline test asks about Ctrl+Space again.
  await answerGnomeWindow("add", { ifShown: true });
  await expect
    .poll(holdState, { timeout: 30_000 })
    .toMatchObject({ available: true, active: true });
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
  await expect
    .poll(holdState, { timeout: 10_000 })
    .toMatchObject({ available: true, active: false });
  await expect.poll(() => gsettings("binding"), { timeout: 10_000 }).toBe("'<Control>space'");

  await panel.getByRole("button", { name: "Hold", exact: true }).click();
  await expect
    .poll(holdState, { timeout: 10_000 })
    .toMatchObject({ available: true, active: true });
  expect(customKeybindings()).not.toContain("/PrivateTranscribe/'");

  // The portal has the key, not the custom shortcut it just replaced: GNOME
  // keeps a key bound within a second of the custom shortcut going.
  await pause(3_000); // The last recording finishes.
  const afterSwitch = await recordSends(app);
  pressKeys("hold", "1.5", "ctrl+space");
  await expect
    .poll(
      async () =>
        (await afterSwitch())
          .filter((m) => /^(start|stop|toggle|cancel)-dictation$/.test(m.channel))
          .map((m) => m.channel),
      { timeout: 5_000 }
    )
    .toEqual(["start-dictation", "stop-dictation"]);
});

test("the hotkey field gives the key back at once while GNOME's window waits", async ({
  userDataDir,
  controlPanel,
  relaunchElectronApp,
}) => {
  test.setTimeout(180_000);
  forgetGnomeApprovals();
  await controlPanel.evaluate(() => {
    localStorage.setItem("activationMode", "push");
    localStorage.setItem("dictationKey", "CommandOrControl+Alt+U");
  });
  shareGnomeSettings(userDataDir);
  const { electronApp: app, controlPanel: panel } = await relaunchElectronApp();
  const holdState = async () =>
    (await panel.evaluate(() => window.electronAPI?.getHotkeyModeInfo?.()))?.gnomeHold;
  await expect.poll(portalRequestPending, { timeout: 30_000 }).toBe(true);

  // Entering the field takes the key away; Esc leaves it on the same key.
  await panel.getByRole("button", { name: "Dictation", exact: true }).click();
  const field = panel.getByRole("button", { name: "Dictation hotkey" });
  await field.click();
  await expect(field).toContainText("Recording");
  await pause(1_000);
  const leftAt = Date.now();
  await panel.keyboard.press("Escape");
  await expect(field).not.toContainText("Recording");
  // The tap shortcut is back before GNOME's window is answered.
  await expect.poll(() => gsettings("binding"), { timeout: 5_000 }).toBe("'<Control><Alt>u'");
  console.log(`key back ${Date.now() - leftAt} ms after leaving the field`);
  expect(await holdState()).toMatchObject({ active: false, asking: true });

  await allowMicrophone(app);
  const sends = await recordSends(app);
  const dictation = async () =>
    (await sends())
      .filter((m) => /^(start|stop|toggle|cancel)-dictation$/.test(m.channel))
      .map((m) => m.channel);
  pressKeys("tap", "ctrl+alt+u");
  await expect.poll(dictation, { timeout: 5_000 }).toEqual(["toggle-dictation"]);
  await pause(1_500);
  pressKeys("tap", "ctrl+alt+u");
  await expect
    .poll(dictation, { timeout: 5_000 })
    .toEqual(["toggle-dictation", "toggle-dictation"]);
  await pause(3_000);

  // One window, and Add hands the key to the portal.
  await answerGnomeWindow("add");
  await expect.poll(holdState, { timeout: 15_000 }).toMatchObject({ active: true });
  await pause(3_000);
  expect(portalRequestPending()).toBe(false);
  expect(customKeybindings()).not.toContain("/PrivateTranscribe/'");
  const held = await recordSends(app);
  pressKeys("hold", "1.5", "ctrl+alt+u");
  await expect
    .poll(
      async () =>
        (await held())
          .filter((m) => /^(start|stop|toggle|cancel)-dictation$/.test(m.channel))
          .map((m) => m.channel),
      { timeout: 5_000 }
    )
    .toEqual(["start-dictation", "stop-dictation"]);
});

/** GNOME's own session on seat0, which the lock screen covers. */
function graphicalSession() {
  return execFileSync(
    "loginctl",
    ["show-user", os.userInfo().username, "-p", "Display", "--value"],
    {
      encoding: "utf8",
    }
  ).trim();
}

const screenLocked = () =>
  execFileSync(
    "gdbus",
    [
      "call",
      "--session",
      "--dest",
      "org.gnome.ScreenSaver",
      "--object-path",
      "/org/gnome/ScreenSaver",
      "--method",
      "org.gnome.ScreenSaver.GetActive",
    ],
    { encoding: "utf8" }
  ).includes("true");

test("a key GNOME dropped for another asks again, and taps meanwhile (A, B, back to A)", async ({
  userDataDir,
  controlPanel,
  relaunchElectronApp,
}) => {
  test.setTimeout(180_000);
  forgetGnomeApprovals();
  await controlPanel.evaluate(() => {
    localStorage.setItem("activationMode", "push");
    localStorage.setItem("dictationKey", "CommandOrControl+Alt+U");
  });
  shareGnomeSettings(userDataDir);
  const { electronApp: app, controlPanel: panel } = await relaunchElectronApp();
  const holdState = async () =>
    (await panel.evaluate(() => window.electronAPI?.getHotkeyModeInfo?.()))?.gnomeHold;
  // GNOME keeps one approved list per app: approving B replaces A. A bind
  // that opens GNOME's window settles once the window is answered.
  const switchTo = (key: string) => panel.evaluate((k) => window.electronAPI.updateHotkey(k), key);
  await answerGnomeWindow("add");
  await expect.poll(holdState, { timeout: 15_000 }).toMatchObject({ active: true });

  const toKeyB = switchTo("CommandOrControl+Alt+J");
  await answerGnomeWindow("add");
  await toKeyB;
  await expect.poll(holdState, { timeout: 15_000 }).toMatchObject({ active: true });

  const backToA = switchTo("CommandOrControl+Alt+U");
  await expect.poll(portalRequestPending, { timeout: 15_000 }).toBe(true);
  expect(await holdState()).toMatchObject({ active: false, asking: true });
  await allowMicrophone(app);
  const sends = await recordSends(app);
  const dictation = async () =>
    (await sends())
      .filter((m) => /^(start|stop|toggle|cancel)-dictation$/.test(m.channel))
      .map((m) => m.channel);
  // The key taps while GNOME's window waits.
  pressKeys("tap", "ctrl+alt+u");
  await expect.poll(dictation, { timeout: 5_000 }).toEqual(["toggle-dictation"]);
  await pause(1_500);
  pressKeys("tap", "ctrl+alt+u");
  await expect
    .poll(dictation, { timeout: 5_000 })
    .toEqual(["toggle-dictation", "toggle-dictation"]);
  await pause(3_000);

  await answerGnomeWindow("add");
  await backToA;
  await expect.poll(holdState, { timeout: 15_000 }).toMatchObject({ active: true });
  await pause(3_000);
  const held = await recordSends(app);
  pressKeys("hold", "1.5", "ctrl+alt+u");
  await expect
    .poll(
      async () =>
        (await held())
          .filter((m) => /^(start|stop|toggle|cancel)-dictation$/.test(m.channel))
          .map((m) => m.channel),
      { timeout: 5_000 }
    )
    .toEqual(["start-dictation", "stop-dictation"]);
});

test("a held key the screen lock interrupts is discarded, and the next press works", async ({
  userDataDir,
  controlPanel,
  relaunchElectronApp,
}) => {
  test.setTimeout(120_000);
  await controlPanel.evaluate(() => localStorage.setItem("activationMode", "push"));
  shareGnomeSettings(userDataDir);
  const { electronApp: app, controlPanel: panel, overlayWindow } = await relaunchElectronApp();
  const holdState = async () =>
    (await panel.evaluate(() => window.electronAPI?.getHotkeyModeInfo?.()))?.gnomeHold;
  await answerGnomeWindow("add", { ifShown: true });
  await expect.poll(holdState, { timeout: 30_000 }).toMatchObject({ active: true });

  await allowMicrophone(app);
  const sends = await recordSends(app);
  const dictation = async () =>
    (await sends())
      .filter((m) => /^(start|stop|toggle|cancel|discard)-dictation$/.test(m.channel))
      .map((m) => m.channel);
  const session = graphicalSession();
  const holding = spawn("sudo", ["-n", "python3", KEYS_SCRIPT, "hold", "6", "ctrl+space"], {
    stdio: "inherit",
  });
  const released = new Promise((resolve) => holding.on("exit", resolve));
  try {
    await expect(recordingHalo(overlayWindow)).toBeVisible({ timeout: 2_500 });
    // GNOME sends no key-up for a key held across a lock, measured on 26.04.
    execFileSync("sudo", ["-n", "loginctl", "lock-session", session]);
    await expect
      .poll(dictation, { timeout: 5_000 })
      // As on Windows: the overlay drops the recording, then the press ends.
      .toEqual(["start-dictation", "discard-dictation", "cancel-dictation"]);
    await expect(recordingHalo(overlayWindow)).toBeHidden({ timeout: 10_000 });
    await released;
  } finally {
    execFileSync("sudo", ["-n", "loginctl", "unlock-session", session]);
  }
  await expect.poll(screenLocked, { timeout: 10_000 }).toBe(false);
  await pause(1_000);

  // The key was never left down, so the next hold records.
  const after = await recordSends(app);
  pressKeys("hold", "1.5", "ctrl+space");
  await expect
    .poll(
      async () =>
        (await after())
          .filter((m) => /^(start|stop|toggle|cancel)-dictation$/.test(m.channel))
          .map((m) => m.channel),
      { timeout: 5_000 }
    )
    .toEqual(["start-dictation", "stop-dictation"]);
});

test("a hands-free dictation ends at the screen lock, and the next tap starts a new one", async ({
  userDataDir,
  controlPanel,
  relaunchElectronApp,
}) => {
  test.setTimeout(120_000);
  // Tap mode never opens the portal, which was the only part that heard a lock.
  await controlPanel.evaluate(() => localStorage.setItem("activationMode", "tap"));
  shareGnomeSettings(userDataDir);
  const { electronApp: app, overlayWindow } = await relaunchElectronApp();
  await expect
    .poll(customKeybindings, { timeout: 30_000 })
    .toContain("/custom-keybindings/PrivateTranscribe/'");

  await allowMicrophone(app);
  await recordPastes(app);
  const sends = await recordSends(app);
  const dictation = async () =>
    (await sends())
      .filter((m) => /^(start|stop|toggle|cancel|discard)-dictation$/.test(m.channel))
      .map((m) => m.channel);
  const session = graphicalSession();

  pressKeys("tap", "ctrl+space");
  await expect(recordingHalo(overlayWindow)).toBeVisible({ timeout: 5_000 });
  // No key is down any more. Only the lock itself can end this recording.
  await pause(1_000);
  try {
    execFileSync("sudo", ["-n", "loginctl", "lock-session", session]);
    await expect
      .poll(dictation, { timeout: 5_000 })
      .toEqual(["toggle-dictation", "discard-dictation"]);
    await expect(recordingHalo(overlayWindow)).toBeHidden({ timeout: 10_000 });
  } finally {
    execFileSync("sudo", ["-n", "loginctl", "unlock-session", session]);
  }
  await expect.poll(screenLocked, { timeout: 10_000 }).toBe(false);
  await pause(3_000); // The recording the lock ended finishes.
  expect(await dictation()).toEqual(["toggle-dictation", "discard-dictation"]);
  expect(await readPastes(app)).toEqual([]);

  // The next tap starts a recording. It used to stop the one from before the lock.
  pressKeys("tap", "ctrl+space");
  await expect(recordingHalo(overlayWindow)).toBeVisible({ timeout: 5_000 });
  expect(await dictation()).toEqual(["toggle-dictation", "discard-dictation", "toggle-dictation"]);
  pressKeys("tap", "ctrl+space");
  await expect(recordingHalo(overlayWindow)).toBeHidden({ timeout: 10_000 });
});

test("a declined GNOME window keeps the key on tap until the user asks again", async ({
  userDataDir,
  controlPanel,
  relaunchElectronApp,
}) => {
  test.setTimeout(240_000);
  forgetGnomeApprovals();
  // A key GNOME hasn't approved for the app, so GNOME asks.
  await controlPanel.evaluate(() => {
    localStorage.setItem("activationMode", "push");
    localStorage.setItem("dictationKey", "CommandOrControl+Alt+J");
  });
  shareGnomeSettings(userDataDir);
  let { electronApp: app, controlPanel: panel } = await relaunchElectronApp();
  const holdState = async () =>
    (await panel.evaluate(() => window.electronAPI?.getHotkeyModeInfo?.()))?.gnomeHold;

  await answerGnomeWindow("cancel");
  await expect
    .poll(holdState, { timeout: 10_000 })
    .toMatchObject({ available: true, active: false, declined: true });
  await expect.poll(() => gsettings("binding"), { timeout: 10_000 }).toBe("'<Control><Alt>j'");

  // The key still works as Tap, one toggle per press.
  await allowMicrophone(app);
  let sends = await recordSends(app);
  const dictation = async () =>
    (await sends())
      .filter((m) => /^(start|stop|toggle|cancel)-dictation$/.test(m.channel))
      .map((m) => m.channel);
  pressKeys("tap", "ctrl+alt+j");
  await expect.poll(dictation, { timeout: 5_000 }).toEqual(["toggle-dictation"]);
  await pause(1_000);
  expect(await dictation()).toEqual(["toggle-dictation"]);
  pressKeys("tap", "ctrl+alt+j");
  await expect
    .poll(dictation, { timeout: 5_000 })
    .toEqual(["toggle-dictation", "toggle-dictation"]);

  // A restart remembers the decline and doesn't open GNOME's window again.
  ({ electronApp: app, controlPanel: panel } = await relaunchElectronApp());
  await expect.poll(holdState, { timeout: 15_000 }).toMatchObject({ declined: true });
  await pause(3_000);
  expect(portalRequestPending()).toBe(false);

  // Settings says so, and its button asks again.
  await panel.getByRole("button", { name: "Dictation", exact: true }).click();
  const note = panel.getByTestId("gnome-hold-note");
  await expect(note).toContainText("Tap only for now");
  await panel.getByRole("button", { name: "Ask GNOME again" }).click();
  await answerGnomeWindow("add");
  await expect
    .poll(holdState, { timeout: 10_000 })
    .toMatchObject({ active: true, declined: false });
  await expect(note).toBeHidden();
  expect(customKeybindings()).not.toContain("/PrivateTranscribe/'");

  // Two holds in a row are two recordings.
  await allowMicrophone(app);
  sends = await recordSends(app);
  pressKeys("hold", "1.5", "ctrl+alt+j");
  await expect.poll(dictation, { timeout: 5_000 }).toEqual(["start-dictation", "stop-dictation"]);
  await pause(1_500);
  pressKeys("hold", "1.5", "ctrl+alt+j");
  await expect
    .poll(dictation, { timeout: 5_000 })
    .toEqual(["start-dictation", "stop-dictation", "start-dictation", "stop-dictation"]);
  await pause(3_000); // Let the second recording finish before the key changes.

  // A new key in Hold goes to GNOME under a new id; the old key goes quiet.
  // The update resolves once GNOME's window is answered, so answer it first.
  const updating = panel.evaluate(() => {
    localStorage.setItem("dictationKey", "CommandOrControl+Space");
    return window.electronAPI.updateHotkey("CommandOrControl+Space");
  });
  await answerGnomeWindow("add", { ifShown: true });
  expect(await updating).toMatchObject({ success: true });
  await expect.poll(holdState, { timeout: 15_000 }).toMatchObject({ active: true });
  sends = await recordSends(app);
  pressKeys("tap", "ctrl+alt+j");
  await pause(1_500);
  expect(await dictation()).toEqual([]);
  pressKeys("hold", "1.5", "ctrl+space");
  await expect.poll(dictation, { timeout: 5_000 }).toEqual(["start-dictation", "stop-dictation"]);
});

/** Crash reports written since the test began; a portal crash leaves one. */
function crashReportsSince(startedAt: number) {
  try {
    return fs
      .readdirSync("/var/crash")
      .filter((name) => fs.statSync(path.join("/var/crash", name)).mtimeMs >= startedAt);
  } catch {
    return [];
  }
}

test("the key taps while GNOME's window waits, and quitting then leaves nothing stuck", async ({
  userDataDir,
  controlPanel,
  relaunchElectronApp,
}) => {
  test.setTimeout(240_000);
  const startedAt = Date.now();
  forgetGnomeApprovals();
  // A key GNOME hasn't approved, so its window opens and stays unanswered.
  await controlPanel.evaluate(() => {
    localStorage.setItem("activationMode", "push");
    localStorage.setItem("dictationKey", "CommandOrControl+Alt+U");
  });
  shareGnomeSettings(userDataDir);
  let { electronApp: app, controlPanel: panel } = await relaunchElectronApp();
  const holdState = async () =>
    (await panel.evaluate(() => window.electronAPI?.getHotkeyModeInfo?.()))?.gnomeHold;

  await expect.poll(portalRequestPending, { timeout: 30_000 }).toBe(true);
  await pause(1_500);
  expect(await holdState()).toMatchObject({
    available: true,
    active: false,
    declined: false,
    deferred: false,
  });
  await panel.getByRole("button", { name: "Dictation", exact: true }).click();
  await expect(panel.getByTestId("gnome-hold-note")).toContainText("Waiting for GNOME");

  // Until GNOME answers, the key toggles dictation through the custom shortcut.
  expect(gsettings("binding")).toBe("'<Control><Alt>u'");
  await allowMicrophone(app);
  const sends = await recordSends(app);
  const dictation = async () =>
    (await sends())
      .filter((m) => /^(start|stop|toggle|cancel)-dictation$/.test(m.channel))
      .map((m) => m.channel);
  pressKeys("tap", "ctrl+alt+u");
  await expect.poll(dictation, { timeout: 5_000 }).toEqual(["toggle-dictation"]);
  await pause(1_500);
  pressKeys("tap", "ctrl+alt+u");
  await expect
    .poll(dictation, { timeout: 5_000 })
    .toEqual(["toggle-dictation", "toggle-dictation"]);
  await pause(3_000); // Let the recording finish before the app quits.

  // Quit with the window still open: the path that crashed GNOME's portal
  // backend when the app closed its session itself.
  let pendingWhileClosed: boolean | null = null;
  ({ electronApp: app, controlPanel: panel } = await relaunchElectronApp({
    whileClosed: async () => {
      await pause(2_000);
      pendingWhileClosed = portalRequestPending();
      // The app can't close GNOME's window, so it stays with nothing behind
      // it. Closing it then is harmless.
      pressKeys("tap", "esc");
      await pause(2_000);
    },
  }));
  expect(pendingWhileClosed).toBe(false);
  expect(crashReportsSince(startedAt)).toEqual([]);

  // The next start asks again, and Add gives the hold.
  await answerGnomeWindow("add");
  await expect.poll(holdState, { timeout: 15_000 }).toMatchObject({ active: true });
  expect(customKeybindings()).not.toContain("/PrivateTranscribe/'");
  await allowMicrophone(app);
  const after = await recordSends(app);
  pressKeys("hold", "1.5", "ctrl+alt+u");
  await expect
    .poll(
      async () =>
        (await after())
          .filter((m) => /^(start|stop|toggle|cancel)-dictation$/.test(m.channel))
          .map((m) => m.channel),
      { timeout: 5_000 }
    )
    .toEqual(["start-dictation", "stop-dictation"]);
  await pause(3_000);
  expect(crashReportsSince(startedAt)).toEqual([]);
  expect(portalRequestPending()).toBe(false);
});

test("a key changed in the Settings field asks GNOME once and holds", async ({
  userDataDir,
  controlPanel,
  relaunchElectronApp,
}) => {
  test.setTimeout(180_000);
  await controlPanel.evaluate(() => {
    localStorage.setItem("activationMode", "push");
    localStorage.setItem("dictationKey", "CommandOrControl+Space");
  });
  shareGnomeSettings(userDataDir);
  const { electronApp: app, controlPanel: panel } = await relaunchElectronApp();
  const holdState = async () =>
    (await panel.evaluate(() => window.electronAPI?.getHotkeyModeInfo?.()))?.gnomeHold;
  await answerGnomeWindow("add", { ifShown: true });
  await expect.poll(holdState, { timeout: 15_000 }).toMatchObject({ active: true });

  // The field captures the new key as a user presses it. Leaving capture and
  // saving the key both bind, which must still be one GNOME window.
  await panel.getByRole("button", { name: "Dictation", exact: true }).click();
  const field = panel.getByRole("button", { name: "Dictation hotkey" });
  await field.click();
  await expect(field).toContainText("Recording");
  await panel.keyboard.press("Control+Alt+J");
  await answerGnomeWindow("add", { ifShown: true });
  await pause(2_000);
  expect(portalRequestPending()).toBe(false);
  await expect
    .poll(() => panel.evaluate(() => localStorage.getItem("dictationKey")))
    .toBe("CommandOrControl+Alt+J");
  await expect.poll(holdState, { timeout: 15_000 }).toMatchObject({ active: true });
  expect(customKeybindings()).not.toContain("/PrivateTranscribe/'");

  await allowMicrophone(app);
  const sends = await recordSends(app);
  const dictation = async () =>
    (await sends())
      .filter((m) => /^(start|stop|toggle|cancel)-dictation$/.test(m.channel))
      .map((m) => m.channel);
  pressKeys("tap", "ctrl+space");
  await pause(1_500);
  expect(await dictation()).toEqual([]);
  pressKeys("hold", "1.5", "ctrl+alt+j");
  await expect.poll(dictation, { timeout: 5_000 }).toEqual(["start-dictation", "stop-dictation"]);
});

// A GNOME window a failed test left open would take the next test's keys.
// The app can't close it, so close it the way a user would.
test.beforeEach(async () => {
  pressKeys("tap", "esc");
  await pause(500);
});

test.describe("first-run setup", () => {
  test.use({ completeOnboarding: false });

  test("holds GNOME's window back until the hotkey step asks for it", async ({
    userDataDir,
    controlPanel,
    relaunchElectronApp,
  }) => {
    test.setTimeout(180_000);
    forgetGnomeApprovals();
    // A key GNOME hasn't approved for the app, so a bind would ask at once.
    await controlPanel.evaluate(() => {
      localStorage.setItem("activationMode", "push");
      localStorage.setItem("dictationKey", "CommandOrControl+Alt+K");
      localStorage.setItem("onboardingCurrentStep", "4");
    });
    shareGnomeSettings(userDataDir);
    const { controlPanel: panel } = await relaunchElectronApp();
    const holdState = async () =>
      (await panel.evaluate(() => window.electronAPI?.getHotkeyModeInfo?.()))?.gnomeHold;

    await expect
      .poll(holdState, { timeout: 15_000 })
      .toMatchObject({ available: true, active: false, deferred: true });
    await pause(3_000);
    expect(portalRequestPending()).toBe(false);

    const note = panel.getByTestId("onboarding-gnome-hold");
    await expect(note).toContainText("Add Keyboard Shortcuts window opens when you press Allow");
    await note.getByRole("button", { name: "Allow" }).click();
    await answerGnomeWindow("add");
    await expect
      .poll(holdState, { timeout: 15_000 })
      .toMatchObject({ active: true, deferred: false });
    await expect(note).toBeHidden();
  });
});

test("names what GNOME already runs on a key", async ({ controlPanel }) => {
  const owner = (key: string) =>
    controlPanel.evaluate((k) => window.electronAPI?.gnomeKeyOwner?.(k), key);
  expect(await owner("Control+Alt+D")).toBe("show desktop");
  expect(await owner("Super+H")).toBe("minimize");
  expect(await owner("Control+Alt+J")).toBeNull();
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

  test("the playback keys skip back and forward through GNOME custom shortcuts", async ({
    userDataDir,
    controlPanel,
    relaunchElectronApp,
  }) => {
    await controlPanel.evaluate(() => {
      localStorage.setItem("readAloudEnabled", "true");
      localStorage.setItem("activationMode", "tap");
    });
    shareGnomeSettings(userDataDir);
    const { electronApp: app, overlayWindow } = await relaunchElectronApp();

    // The overlay holds these keys only while a read is on screen.
    await overlayWindow.evaluate(() =>
      (window as unknown as { electronAPI: any }).electronAPI.readAloudSetPlaybackActive(true, {})
    );
    await expect
      .poll(customKeybindings, { timeout: 15_000 })
      .toContain("/PrivateTranscribe-key-ctrl-alt-period/");
    expect(await customKeybindings()).toContain("/PrivateTranscribe-key-ctrl-alt-comma/");
    const sends = await recordSends(app);

    pressKeys("tap", "ctrl+alt+comma");
    pressKeys("tap", "ctrl+alt+dot");
    await expect
      .poll(
        async () =>
          (await sends()).filter((m) => m.channel === "readaloud-control").map((m) => m.op),
        { timeout: 10_000 }
      )
      .toEqual(["back", "forward"]);
    // A GNOME binding on the same key would have taken the press instead.

    await overlayWindow.evaluate(() =>
      (window as unknown as { electronAPI: any }).electronAPI.readAloudSetPlaybackActive(false, {})
    );
    await expect
      .poll(customKeybindings, { timeout: 15_000 })
      .not.toContain("/PrivateTranscribe-key-ctrl-alt-period/");
  });
});

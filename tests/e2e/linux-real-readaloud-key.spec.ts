import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { test, expect } from "./fixtures/electron-app";

/**
 * The Read Aloud key on a real Linux desktop (#193): press the key, and the
 * text selected in another app is read.
 *
 * Two faults made the key do nothing. At startup the dictation key's setup
 * called globalShortcut.unregisterAll(), which dropped the Read Aloud key the
 * overlay had just registered. And a press that did arrive captured nothing,
 * because the selection reader only knew the Windows route.
 *
 * This needs what CI has not got: a logged-in X11 session and real key events.
 * It runs on the Linux test VM, where `keys.py` presses keys through
 * /dev/uinput (passwordless sudo), so the X server treats them as a keyboard.
 */
const REAL_KEYS = process.platform === "linux" && process.env.PT_E2E_REAL_KEYS === "1";
test.skip(!REAL_KEYS, "needs the Linux test VM: an X11 session and /dev/uinput");

const KEYS_SCRIPT = process.env.PT_E2E_KEYS_SCRIPT ?? path.join(os.homedir(), "keys.py");
const READ_ALOUD_KEY = "Ctrl+Alt+R";
const SELECTED = "Read this selected line out loud.";

test.use({
  seedKokoroModel: true,
  appEnv: { PRIVATETRANSCRIBE_DIAG_DISABLE_GLOBAL_SHORTCUT: "0" },
});

const pressKeys = (...args: string[]) =>
  execFileSync("sudo", ["-n", "python3", KEYS_SCRIPT, ...args], { stdio: "inherit" });

let selectionOwner: ChildProcess | null = null;
test.afterEach(() => {
  selectionOwner?.kill();
  selectionOwner = null;
});

test("the Read Aloud key survives startup and reads the selected text", async ({
  controlPanel,
  relaunchElectronApp,
}) => {
  await controlPanel.evaluate((hotkey) => {
    localStorage.setItem("readAloudEnabled", "true");
    localStorage.setItem("readAloudHotkey", hotkey);
  }, READ_ALOUD_KEY);

  // A cold start runs the order the bug lived in: the overlay registers the
  // Read Aloud key, then the dictation key is set up.
  const { electronApp: app } = await relaunchElectronApp();

  await expect
    .poll(
      () =>
        app.evaluate(({ globalShortcut }, key) => globalShortcut.isRegistered(key), READ_ALOUD_KEY),
      { timeout: 30_000 }
    )
    .toBe(true);
  // Let the dictation key's setup finish, then look again.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  expect(
    await app.evaluate(
      ({ globalShortcut }, key) => globalShortcut.isRegistered(key),
      READ_ALOUD_KEY
    )
  ).toBe(true);

  // Record what the main process sends the overlay.
  await app.evaluate(({ BrowserWindow }) => {
    const g = globalThis as unknown as { __ptSent?: Array<{ channel: string; payload: unknown }> };
    g.__ptSent = [];
    for (const win of BrowserWindow.getAllWindows()) {
      const contents = win.webContents;
      const original = contents.send.bind(contents);
      contents.send = (channel: string, ...args: unknown[]) => {
        g.__ptSent!.push({ channel, payload: args[0] });
        return original(channel, ...args);
      };
    }
  });

  // Another X11 client owns the primary selection, as an editor does once the
  // user selects a line.
  selectionOwner = spawn("xclip", ["-selection", "primary", "-quiet", "-in"]);
  selectionOwner.stdin?.end(SELECTED);
  await new Promise((resolve) => setTimeout(resolve, 500));

  pressKeys("tap", "ctrl+alt+r");

  await expect
    .poll(
      () =>
        app.evaluate(() => {
          const g = globalThis as unknown as {
            __ptSent?: Array<{ channel: string; payload: unknown }>;
          };
          return (g.__ptSent ?? []).filter((m) => m.channel.startsWith("readaloud-"));
        }),
      { timeout: 15_000 }
    )
    .toContainEqual({
      channel: "readaloud-speak",
      payload: { text: SELECTED, source: "selection" },
    });
});

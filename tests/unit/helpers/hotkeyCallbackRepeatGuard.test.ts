import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Under X11 and XWayland the dictation callback drops presses inside the key
 * repeat delay, since Electron sees a held key as more presses (#194). GNOME
 * runs its custom shortcut again on every repeat tick, so its presses take the
 * same guard (#214).
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const WindowManager = require("../../../src/helpers/windowManager");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const microphoneAccess = require("../../../src/helpers/microphoneAccess");

const realPlatform = process.platform;
const realSession = process.env.XDG_SESSION_TYPE;
const realWayland = process.env.WAYLAND_DISPLAY;
const realDesktop = process.env.XDG_CURRENT_DESKTOP;

/**
 * What GNOME sent during a held key on Ubuntu 26.04 (dbus-monitor): a call at
 * the press, the next 500 ms later, then one every 30 ms until the release.
 */
async function holdGnomeKey(
  callback: (trigger?: object) => Promise<void>,
  from: number,
  ms: number
) {
  vi.setSystemTime(from);
  await callback({ source: "gnome" });
  for (let at = 500; at <= ms; at += 30) {
    vi.setSystemTime(from + at);
    await callback({ source: "gnome" });
  }
}

function fakeManager() {
  const sent: string[] = [];
  const webContents = { send: (channel: string) => sent.push(channel) };
  const overlay = { isDestroyed: () => false, moveTop: () => {}, webContents };
  const manager = Object.create(WindowManager.prototype);
  Object.assign(manager, {
    hotkeyManager: { isInListeningMode: () => false },
    controlPanelWindow: { isDestroyed: () => false, webContents: {} },
    mainWindow: overlay,
    isOverlaySuppressed: () => false,
    showDictationPanel: vi.fn(async () => overlay),
    openControlPanel: vi.fn(async () => {}),
    activationModeCache: "tap",
    getActivationMode: async () => "tap",
  });
  return { manager, sent };
}

beforeEach(() => {
  // An X11 session: the guard is on.
  Object.defineProperty(process, "platform", { value: "linux" });
  process.env.XDG_SESSION_TYPE = "x11";
  delete process.env.WAYLAND_DISPLAY;
  vi.spyOn(microphoneAccess, "resolve").mockResolvedValue(true);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_000_000);
});

afterEach(() => {
  Object.defineProperty(process, "platform", { value: realPlatform });
  if (realSession === undefined) delete process.env.XDG_SESSION_TYPE;
  else process.env.XDG_SESSION_TYPE = realSession;
  if (realWayland !== undefined) process.env.WAYLAND_DISPLAY = realWayland;
  else delete process.env.WAYLAND_DISPLAY;
  if (realDesktop === undefined) delete process.env.XDG_CURRENT_DESKTOP;
  else process.env.XDG_CURRENT_DESKTOP = realDesktop;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the dictation callback under X11", () => {
  it("drops an Electron press inside the repeat delay", async () => {
    const { manager, sent } = fakeManager();
    const callback = manager.createHotkeyCallback();
    await callback();
    vi.setSystemTime(1_000_300);
    await callback();
    expect(sent).toEqual(["toggle-dictation"]);
  });

  it("counts a 3 s hold of GNOME's shortcut once, and the next press after it", async () => {
    const { manager, sent } = fakeManager();
    const callback = manager.createHotkeyCallback();
    await holdGnomeKey(callback, 1_000_000, 3000);
    expect(sent).toEqual(["toggle-dictation"]);
    // Released at 3 s; the next press a second later stops the recording.
    vi.setSystemTime(1_004_000);
    await callback({ source: "gnome" });
    expect(sent).toEqual(["toggle-dictation", "toggle-dictation"]);
  });
});

describe("the dictation callback on GNOME Wayland without XWayland", () => {
  it("counts a held GNOME shortcut once", async () => {
    process.env.XDG_SESSION_TYPE = "wayland";
    process.env.WAYLAND_DISPLAY = "wayland-0";
    process.env.XDG_CURRENT_DESKTOP = "ubuntu:GNOME";
    const { manager, sent } = fakeManager();
    const callback = manager.createHotkeyCallback();
    await holdGnomeKey(callback, 1_000_000, 2000);
    expect(sent).toEqual(["toggle-dictation"]);
  });
});

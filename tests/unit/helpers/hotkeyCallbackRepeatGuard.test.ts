import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Under X11 and XWayland the dictation callback drops presses inside the key
 * repeat delay, since Electron sees a held key as more presses (#194). GNOME's
 * custom shortcut runs once per press, so its presses skip that guard (#195).
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const WindowManager = require("../../../src/helpers/windowManager");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const microphoneAccess = require("../../../src/helpers/microphoneAccess");

const realPlatform = process.platform;
const realSession = process.env.XDG_SESSION_TYPE;
const realWayland = process.env.WAYLAND_DISPLAY;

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

  it("keeps a second GNOME press inside the repeat delay", async () => {
    const { manager, sent } = fakeManager();
    const callback = manager.createHotkeyCallback();
    await callback({ source: "gnome" });
    vi.setSystemTime(1_000_300);
    await callback({ source: "gnome" });
    expect(sent).toEqual(["toggle-dictation", "toggle-dictation"]);
  });
});

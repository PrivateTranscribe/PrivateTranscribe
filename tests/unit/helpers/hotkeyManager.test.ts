import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const register = vi.fn(() => true);
const unregister = vi.fn();
const isRegistered = vi.fn(() => false);
const unregisterAll = vi.fn();

vi.mock("electron", () => ({
  Tray: vi.fn(),
  Menu: { buildFromTemplate: vi.fn() },
  nativeImage: {},
  app: {},
  globalShortcut: {
    register,
    unregister,
    isRegistered,
    unregisterAll,
  },
}));

function setPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, "platform", {
    value: platform,
    configurable: true,
  });
}

async function loadHotkeyManager(platform: NodeJS.Platform = "win32") {
  setPlatform(platform);
  return await import("../../../src/helpers/hotkeyManager.js");
}

describe("HotkeyManager Windows native routing", () => {
  beforeEach(() => {
    register.mockClear();
    unregister.mockClear();
    isRegistered.mockClear();
    unregisterAll.mockClear();
    register.mockReturnValue(true);
    isRegistered.mockReturnValue(false);
  });

  it("routes normal tap-mode accelerators through the Windows native listener", async () => {
    const mod = await loadHotkeyManager("win32");

    expect(mod.shouldUseWindowsNativeListener("CommandOrControl+Space", "tap")).toBe(true);
    expect(mod.shouldUseWindowsNativeListener("Control+Space", "tap")).toBe(true);
  });

  it("suppresses the global shortcut while the Windows native listener owns the gesture", async () => {
    const mod = await loadHotkeyManager("win32");
    const HotkeyManager = mod.default ?? mod;
    const manager = new HotkeyManager();

    manager.setWindowsNativeListenerActive(true);
    expect(manager.shouldHandleWindowsGlobalShortcut()).toBe(false);

    manager.setWindowsNativeListenerActive(false);
    expect(manager.shouldHandleWindowsGlobalShortcut()).toBe(true);
  });

  it("routes normal accelerators through the Windows native listener for tap+hold", async () => {
    const mod = await loadHotkeyManager("win32");

    expect(mod.normalizeActivationMode("tapHold")).toBe("tapHold");
    expect(mod.shouldUseWindowsNativeListener("CommandOrControl+Space", "tapHold")).toBe(true);
    expect(mod.shouldUseWindowsNativeListener("Control+Space", "tapHold")).toBe(true);
  });

  it("routes Mouse4 through the Windows native listener instead of globalShortcut", async () => {
    const mod = await loadHotkeyManager("win32");
    const HotkeyManager = mod.default ?? mod;
    const manager = new HotkeyManager();

    expect(mod.shouldUseWindowsNativeListener("Mouse4", "tap")).toBe(true);
    expect(manager.isNativeListenerHotkey("Mouse4")).toBe(true);

    const result = manager.setupShortcuts("Mouse4", vi.fn());

    expect(result.success).toBe(true);
    expect(register).not.toHaveBeenCalled();
  });

  it("routes Danish/backquote OEM keys through the Windows native listener", async () => {
    const mod = await loadHotkeyManager("win32");
    const HotkeyManager = mod.default ?? mod;
    const manager = new HotkeyManager();

    expect(mod.shouldUseWindowsNativeListener("½", "tap")).toBe(true);
    expect(mod.shouldUseWindowsNativeListener("`", "tap")).toBe(true);
    expect(manager.isNativeListenerHotkey("½")).toBe(true);
    expect(manager.isNativeListenerHotkey("`")).toBe(true);

    const result = manager.setupShortcuts("½", vi.fn());

    expect(result.success).toBe(true);
    expect(register).not.toHaveBeenCalled();
  });

  it("normalizes Danish/backquote OEM keys to Backquote for the native listener", async () => {
    const mod = await loadHotkeyManager("win32");

    expect(mod.normalizeForWindowsListener("½")).toBe("Backquote");
    expect(mod.normalizeForWindowsListener("`")).toBe("Backquote");
    expect(mod.normalizeForWindowsListener("CommandOrControl+½")).toBe(
      "CommandOrControl+Backquote"
    );
  });

  it("does not accept unknown invalid keys just because push mode is native", async () => {
    const mod = await loadHotkeyManager("win32");

    expect(mod.shouldUseWindowsNativeListener("DefinitelyNotAKey", "push")).toBe(false);
  });

  it("keeps native hotkey changes paused until the session toggle is enabled again", async () => {
    const mod = await loadHotkeyManager("win32");
    const HotkeyManager = mod.default ?? mod;
    const manager = new HotkeyManager();

    manager.setupShortcuts("Mouse4", vi.fn());
    register.mockClear();

    await manager.setSessionHotkeyEnabled(false);
    expect(manager.isSessionHotkeyEnabled()).toBe(false);

    manager.setupShortcuts("Mouse5", vi.fn());
    expect(register).not.toHaveBeenCalled();
    expect(manager.getCurrentHotkey()).toBe("Mouse5");

    await manager.setSessionHotkeyEnabled(true);
    expect(manager.isSessionHotkeyEnabled()).toBe(true);
  });
});

describe("HotkeyManager GNOME hold state", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reports no check to wait for off GNOME, so Settings asks once", async () => {
    const mod = await loadHotkeyManager("win32");
    const HotkeyManager = mod.default ?? mod;
    expect(new HotkeyManager().getGnomeHoldState()).toEqual({
      probed: true,
      available: false,
      active: false,
    });
  });

  it("waits for GNOME's check on GNOME Wayland until the setup has ended", async () => {
    vi.stubEnv("XDG_SESSION_TYPE", "wayland");
    vi.stubEnv("XDG_CURRENT_DESKTOP", "ubuntu:GNOME");
    const mod = await loadHotkeyManager("linux");
    const HotkeyManager = mod.default ?? mod;
    const manager = new HotkeyManager();
    expect(manager.getGnomeHoldState().probed).toBe(false);
    manager.gnomeCheckDone = true;
    expect(manager.getGnomeHoldState().probed).toBe(true);
  });

  it("binds the old key again when GNOME can't bind the one just chosen", async () => {
    const mod = await loadHotkeyManager("linux");
    const HotkeyManager = mod.default ?? mod;
    const manager = new HotkeyManager();
    const registerKeybinding = vi.fn(async (shortcut: string) => shortcut !== "<Control>num1");
    manager.gnomeManager = { registerKeybinding };
    manager.currentHotkey = "Control+Space";

    expect(await manager.bindGnomeAfterCapture("Control+num1")).toBe(false);
    expect(registerKeybinding.mock.calls).toEqual([["<Control>num1"], ["<Control>space"]]);
    expect(manager.currentHotkey).toBe("Control+Space");

    registerKeybinding.mockClear();
    expect(await manager.bindGnomeAfterCapture("Alt+K")).toBe(true);
    expect(registerKeybinding.mock.calls).toEqual([["<Alt>k"]]);
    expect(manager.currentHotkey).toBe("Alt+K");
  });

  it("leaves a mode change to the start-up bind until the saved key is read", async () => {
    const mod = await loadHotkeyManager("linux");
    const HotkeyManager = mod.default ?? mod;
    const manager = new HotkeyManager();
    const updateKeybinding = vi.fn(async () => true);
    manager.useGnome = true;
    manager.gnomeManager = { updateKeybinding };

    // Still the default: binding it now would bind a key the user doesn't use.
    expect(await manager.applyGnomeActivationMode()).toBe(false);
    expect(updateKeybinding).not.toHaveBeenCalled();

    manager.gnomeHotkeyRead = true;
    manager.currentHotkey = "Control+Alt+J";
    expect(await manager.applyGnomeActivationMode()).toBe(true);
    expect(updateKeybinding).toHaveBeenCalledWith("<Control><Alt>j");
  });
});

describe("HotkeyManager without the app's D-Bus service on GNOME", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    ["answers false", () => Promise.resolve(false)],
    ["throws", () => Promise.reject(new Error("no session bus"))],
  ])(
    "moves the app's other keys to Electron's shortcuts when the service %s",
    async (_label, init) => {
      vi.stubEnv("XDG_SESSION_TYPE", "wayland");
      vi.stubEnv("XDG_CURRENT_DESKTOP", "ubuntu:GNOME");
      const mod = await loadHotkeyManager("linux");
      const HotkeyManager = mod.default ?? mod;
      const requireHelper = createRequire(import.meta.url);
      const { GnomeWaylandDictationKey: DictationKey } = requireHelper(
        "../../../src/helpers/gnomeWaylandDictationKey.js"
      );
      const { getGnomeShortcutRegistry } = requireHelper(
        "../../../src/helpers/gnomeShortcutRegistry.js"
      );
      vi.spyOn(DictationKey.prototype, "initDBusService").mockImplementation(init);
      const fallBackTo = vi
        .spyOn(getGnomeShortcutRegistry(), "fallBackTo")
        .mockImplementation(() => {});

      expect(await new HotkeyManager().initializeGnomeShortcuts(vi.fn())).toBe(false);
      expect(fallBackTo).toHaveBeenCalledTimes(1);
      // The argument is Electron's globalShortcut, which the electron mock can't
      // reach inside a CommonJS helper; the registry's own test covers the move.
    }
  );
});

describe("TrayManager hotkey toggle", () => {
  it("shows the session-only disabled state and enables it from the checkbox", async () => {
    const mod = await import("../../../src/helpers/tray.js");
    const TrayManager = mod.default ?? mod;
    const setSessionHotkeyEnabled = vi.fn().mockResolvedValue({ success: true });
    const manager = new TrayManager();
    manager.setWindowManager({
      getOverlayState: () => ({ mode: "shown" }),
      isDictationPanelVisible: () => false,
      setOverlayStateChangeCallback: vi.fn(),
      setSessionHotkeyEnabled,
      hotkeyManager: { isSessionHotkeyEnabled: () => false },
    });

    const template = manager.buildContextMenuTemplate();
    const toggle = template.find((item: any) => item.label === "Enable dictation hotkey");
    const status = template.find((item: any) => item.label?.startsWith("Hotkey disabled until"));

    expect(toggle).toMatchObject({ type: "checkbox", checked: false });
    expect(status).toMatchObject({ enabled: false });

    await toggle.click();
    expect(setSessionHotkeyEnabled).toHaveBeenCalledWith(true);
  });
});

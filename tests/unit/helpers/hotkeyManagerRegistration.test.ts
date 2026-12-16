import { createRequire } from "node:module";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Registration is where a dictation hotkey either works or silently does not.
 * hotkeyManager.test.ts covers which listener a key is routed to; these tests
 * cover what happens at registration itself: refusals, fallbacks, the session
 * toggle and saving the key. `require("electron")` in src/helpers is CommonJS,
 * which vi.mock cannot replace, so a stand-in globalShortcut goes into Node's
 * module cache and the manager is loaded fresh on top of it.
 */

const globalShortcut = {
  register: vi.fn((_key: string, _cb: () => void) => true),
  unregister: vi.fn(),
  isRegistered: vi.fn((_key: string) => false),
  unregisterAll: vi.fn(),
};

const nodeRequire = createRequire(import.meta.url);
const ELECTRON_PATH = nodeRequire.resolve("electron");
const MANAGER_PATH = nodeRequire.resolve("../../../src/helpers/hotkeyManager.js");
let realElectron: NodeJS.Module | undefined;
let HotkeyManager: any;

beforeAll(() => {
  realElectron = nodeRequire.cache[ELECTRON_PATH];
  nodeRequire.cache[ELECTRON_PATH] = {
    id: ELECTRON_PATH,
    filename: ELECTRON_PATH,
    loaded: true,
    exports: { globalShortcut },
  } as NodeJS.Module;
  delete nodeRequire.cache[MANAGER_PATH];
  HotkeyManager = nodeRequire(MANAGER_PATH);
});

afterAll(() => {
  if (realElectron) nodeRequire.cache[ELECTRON_PATH] = realElectron;
  else delete nodeRequire.cache[ELECTRON_PATH];
  delete nodeRequire.cache[MANAGER_PATH];
});

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
function setPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
}

function fakeWindow(saved = "") {
  return {
    isDestroyed: () => false,
    webContents: {
      executeJavaScript: vi.fn(async (code: string) => (code.includes("getItem") ? saved : true)),
      send: vi.fn(),
    },
  };
}

beforeEach(() => {
  setPlatform("win32");
  vi.stubEnv("PRIVATETRANSCRIBE_DIAG_DISABLE_GLOBAL_SHORTCUT", "");
  vi.stubEnv("DICTATION_KEY", "");
  globalShortcut.register.mockReset().mockReturnValue(true);
  globalShortcut.unregister.mockReset();
  globalShortcut.isRegistered.mockReset().mockReturnValue(false);
  globalShortcut.unregisterAll.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  Object.defineProperty(process, "platform", originalPlatform);
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("setupShortcuts", () => {
  it("needs a callback", () => {
    expect(() => new HotkeyManager().setupShortcuts("F8")).toThrow(/Callback function/);
  });

  it("takes no key from the desktop when test runs disable it", () => {
    vi.stubEnv("PRIVATETRANSCRIBE_DIAG_DISABLE_GLOBAL_SHORTCUT", "yes");
    const manager = new HotkeyManager();

    expect(manager.setupShortcuts("F8", () => {})).toMatchObject({
      success: true,
      hotkey: "F8",
      diagnostic: expect.stringContaining("disabled"),
    });
    expect(globalShortcut.register).not.toHaveBeenCalled();
    expect(manager.getCurrentHotkey()).toBe("F8");
  });

  it("refuses a key globalShortcut cannot handle, with other keys to try", () => {
    setPlatform("linux");
    const result = new HotkeyManager().setupShortcuts("Mouse4", () => {});

    expect(result).toMatchObject({ success: false, reason: "unsupported_key" });
    expect(result.suggestions).toEqual(["F8", "F9", "F10"]);
    expect(globalShortcut.register).not.toHaveBeenCalled();
  });

  it("only records the key while the session toggle has it off", async () => {
    const manager = new HotkeyManager();
    await manager.setSessionHotkeyEnabled(false);

    expect(manager.setupShortcuts("F9", () => {})).toEqual({ success: true, hotkey: "F9" });
    expect(globalShortcut.register).not.toHaveBeenCalled();
    expect(manager.getCurrentHotkey()).toBe("F9");
  });

  it("leaves a key that is already current and registered alone", () => {
    const manager = new HotkeyManager();
    globalShortcut.isRegistered.mockReturnValue(true);

    expect(manager.setupShortcuts("CommandOrControl+Space", () => {})).toEqual({
      success: true,
      hotkey: "CommandOrControl+Space",
    });
    expect(globalShortcut.register).not.toHaveBeenCalled();
  });

  it("swaps the old key for the new one", () => {
    const manager = new HotkeyManager();
    globalShortcut.unregister.mockImplementationOnce(() => {
      throw new Error("not registered");
    });

    expect(manager.setupShortcuts("F8", () => {})).toEqual({ success: true, hotkey: "F8" });
    expect(globalShortcut.unregister).toHaveBeenCalledWith("CommandOrControl+Space");
    expect(globalShortcut.register).toHaveBeenCalledWith("F8", expect.any(Function));
    expect(manager.getCurrentHotkey()).toBe("F8");
  });

  it("on Windows, fires the shortcut only while the native listener is not handling it", () => {
    const manager = new HotkeyManager();
    const callback = vi.fn();
    manager.setupShortcuts("F8", callback);
    const registered = globalShortcut.register.mock.calls[0][1];

    registered();
    expect(callback).toHaveBeenCalledTimes(1);

    manager.setWindowsNativeListenerActive(true);
    registered();
    manager.setWindowsNativeListenerActive(false);
    manager.setActivationMode("push");
    registered();
    expect(callback).toHaveBeenCalledTimes(1);

    manager.setActivationMode("anything else");
    registered();
    expect(callback).toHaveBeenCalledTimes(2);
  });

  it("passes the callback straight through on Linux, after clearing a stale grab", () => {
    setPlatform("linux");
    const manager = new HotkeyManager();
    const callback = vi.fn();

    manager.setupShortcuts("F8", callback);
    expect(globalShortcut.unregister).toHaveBeenCalledWith("F8");
    expect(globalShortcut.register).toHaveBeenCalledWith("F8", callback);
  });

  it("accepts a Windows native-only key without registering it", () => {
    const manager = new HotkeyManager();

    expect(manager.setupShortcuts("Mouse4", () => {})).toMatchObject({
      success: true,
      hotkey: "Mouse4",
      message: expect.stringContaining("Windows native listener"),
    });
    expect(globalShortcut.register).not.toHaveBeenCalled();
    expect(manager.isHotkeyRegistered("Mouse4")).toBe(false);
    expect(manager.isNativeListenerHotkey("Control+Super")).toBe(true);
    expect(manager.isMouseHotkey("Mouse5")).toBe(true);

    // Moving off a native-only key has nothing to unregister.
    globalShortcut.unregister.mockClear();
    manager.setupShortcuts("F8", () => {});
    expect(globalShortcut.unregister).not.toHaveBeenCalled();
  });

  it("offers the Globe key on macOS only", () => {
    expect(new HotkeyManager().setupShortcuts("GLOBE", () => {})).toEqual({
      success: false,
      error: "The Globe key is only available on macOS.",
    });

    setPlatform("darwin");
    const mac = new HotkeyManager();
    expect(mac.getCurrentHotkey()).toBe("GLOBE");
    expect(mac.setupShortcuts("GLOBE", () => {})).toEqual({ success: true, hotkey: "GLOBE" });
  });

  it("reports a throw from Electron as a failure", () => {
    globalShortcut.register.mockImplementation(() => {
      throw new Error("conversion failure");
    });

    expect(new HotkeyManager().setupShortcuts("F8", () => {})).toEqual({
      success: false,
      error: "conversion failure",
    });
  });
});

describe("why a registration failed", () => {
  it("names another app holding the key", () => {
    globalShortcut.register.mockReturnValue(false);
    globalShortcut.isRegistered.mockImplementation((key) => key === "F10");

    const result = new HotkeyManager().setupShortcuts("F10", () => {});
    expect(result).toMatchObject({ success: false, reason: "already_registered" });
    expect(result.error).toContain("already registered by another application");
    expect(result.suggestions).toEqual(["F8", "F9", "Pause"]);
  });

  it("names keys Windows reserves", () => {
    globalShortcut.register.mockReturnValue(false);

    const result = new HotkeyManager().setupShortcuts("Super+K", () => {});
    expect(result).toMatchObject({ success: false, reason: "os_reserved" });
    expect(result.error).toContain("reserved by Windows. Try: CommandOrControl+Shift+Space");
  });

  it("names desktop-environment combinations on Linux", () => {
    setPlatform("linux");
    globalShortcut.register.mockReturnValue(false);

    const result = new HotkeyManager().setupShortcuts("Meta+K", () => {});
    expect(result).toMatchObject({ success: false, reason: "os_reserved" });
    expect(result.error).toContain("desktop environment");
  });

  it("falls back to a general reason", () => {
    globalShortcut.register.mockReturnValue(false);

    const result = new HotkeyManager().setupShortcuts("Alt+Space", () => {});
    expect(result).toMatchObject({ success: false, reason: "registration_failed" });
    expect(result.suggestions).not.toContain("Alt+Space");
  });
});

describe("the session hotkey toggle", () => {
  it("releases the key when turned off and takes it back when turned on", async () => {
    const manager = new HotkeyManager();
    const callback = vi.fn();
    manager.setupShortcuts("F8", callback);
    globalShortcut.register.mockClear();

    await expect(manager.setSessionHotkeyEnabled(false)).resolves.toEqual({ success: true });
    expect(globalShortcut.unregister).toHaveBeenCalledWith("F8");
    expect(manager.isSessionHotkeyEnabled()).toBe(false);
    await expect(manager.setSessionHotkeyEnabled(false)).resolves.toEqual({ success: true });

    await expect(manager.setSessionHotkeyEnabled(true)).resolves.toMatchObject({
      success: true,
      hotkey: "F8",
    });
    expect(globalShortcut.register).toHaveBeenCalledWith("F8", expect.any(Function));
  });

  it("stays off when the key cannot be taken back", async () => {
    const manager = new HotkeyManager();
    manager.setupShortcuts("F8", () => {});
    await manager.setSessionHotkeyEnabled(false);
    globalShortcut.register.mockReturnValue(false);

    const result = await manager.setSessionHotkeyEnabled(true);
    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
    expect(manager.isSessionHotkeyEnabled()).toBe(false);
  });

  it("turns on without registering when no callback was ever set", async () => {
    const manager = new HotkeyManager();
    await manager.setSessionHotkeyEnabled(false);
    await expect(manager.setSessionHotkeyEnabled(true)).resolves.toEqual({ success: true });
  });

  it("goes through the GNOME keybinding when GNOME owns the key", async () => {
    const manager = new HotkeyManager();
    const gnome = {
      unregisterKeybinding: vi.fn(async () => true),
      registerKeybinding: vi.fn(async () => true),
    };
    manager.gnomeManager = gnome;
    manager.useGnome = true;

    await expect(manager.setSessionHotkeyEnabled(false)).resolves.toEqual({ success: true });
    expect(gnome.unregisterKeybinding).toHaveBeenCalledTimes(1);
    await expect(manager.setSessionHotkeyEnabled(true)).resolves.toEqual({ success: true });
    expect(gnome.registerKeybinding).toHaveBeenCalledTimes(1);
  });

  it("stays on when GNOME will not release the key", async () => {
    const manager = new HotkeyManager();
    manager.useGnome = true;
    manager.gnomeManager = { unregisterKeybinding: vi.fn(async () => false) };
    await expect(manager.setSessionHotkeyEnabled(false)).resolves.toMatchObject({
      success: false,
    });
    expect(manager.isSessionHotkeyEnabled()).toBe(true);

    manager.gnomeManager = {
      unregisterKeybinding: vi.fn(async () => {
        throw new Error("dbus gone");
      }),
    };
    await expect(manager.setSessionHotkeyEnabled(false)).resolves.toEqual({
      success: false,
      error: "dbus gone",
    });
    expect(manager.isSessionHotkeyEnabled()).toBe(true);
  });
});

describe("updateHotkey", () => {
  it("needs a callback", async () => {
    await expect(new HotkeyManager().updateHotkey("F8")).rejects.toThrow(/Callback/);
  });

  it("registers the new key and saves it for the next start", async () => {
    const manager = new HotkeyManager();
    const environmentManager = { saveAllKeysToEnvFile: vi.fn(async () => {}) };
    manager.setEnvironmentManager(environmentManager);
    manager.mainWindow = fakeWindow();

    await expect(manager.updateHotkey('Ctrl+"', () => {})).resolves.toMatchObject({
      success: false,
    });

    await expect(manager.updateHotkey("F8", () => {})).resolves.toEqual({
      success: true,
      message: "Hotkey updated to: F8",
    });
    expect(environmentManager.saveAllKeysToEnvFile).toHaveBeenCalledTimes(1);
    expect(manager.mainWindow.webContents.executeJavaScript).toHaveBeenCalledWith(
      'localStorage.setItem("dictationKey", "F8"); true;'
    );
  });

  it("still succeeds when the key cannot be saved", async () => {
    const manager = new HotkeyManager();
    manager.mainWindow = { isDestroyed: () => true };

    await expect(manager.updateHotkey("F8", () => {})).resolves.toMatchObject({ success: true });

    manager.mainWindow = fakeWindow();
    manager.mainWindow.webContents.executeJavaScript.mockRejectedValue(new Error("gone"));
    await expect(manager.updateHotkey("F9", () => {})).resolves.toMatchObject({ success: true });
  });

  it("records a key chosen while the toggle is off, or says why not", async () => {
    const manager = new HotkeyManager();
    manager.mainWindow = fakeWindow();
    await manager.setSessionHotkeyEnabled(false);

    await expect(manager.updateHotkey("F9", () => {})).resolves.toEqual({
      success: true,
      message: "Hotkey updated to: F9",
    });
    expect(globalShortcut.register).not.toHaveBeenCalled();

    setPlatform("linux");
    await expect(manager.updateHotkey("Mouse4", () => {})).resolves.toMatchObject({
      success: false,
      suggestions: ["F8", "F9", "F10"],
    });
  });

  it("updates a GNOME keybinding", async () => {
    const manager = new HotkeyManager();
    manager.mainWindow = fakeWindow();
    manager.useGnome = true;
    manager.gnomeManager = { updateKeybinding: vi.fn(async () => true) };

    await expect(manager.updateHotkey("Alt+R", () => {})).resolves.toMatchObject({
      success: true,
      message: expect.stringContaining("GNOME"),
    });
    expect(manager.getCurrentHotkey()).toBe("Alt+R");

    manager.gnomeManager.updateKeybinding.mockResolvedValue(false);
    await expect(manager.updateHotkey("Alt+T", () => {})).resolves.toMatchObject({
      success: false,
    });
    expect(manager.getCurrentHotkey()).toBe("Alt+R");

    manager.gnomeManager.updateKeybinding.mockRejectedValue(new Error("bus"));
    await expect(manager.updateHotkey("Alt+T", () => {})).resolves.toEqual({
      success: false,
      message: "Failed to update hotkey: bus",
    });
  });
});

describe("restoring the hotkey at start", () => {
  it("uses the saved key", async () => {
    vi.stubEnv("DICTATION_KEY", "F9");
    const manager = new HotkeyManager();

    await manager.loadSavedHotkeyOrDefault(fakeWindow(), () => {});
    expect(manager.getCurrentHotkey()).toBe("F9");
  });

  it("moves a key found only in the page's storage into the saved settings", async () => {
    const manager = new HotkeyManager();

    await manager.loadSavedHotkeyOrDefault(fakeWindow("F10"), () => {});
    expect(manager.getCurrentHotkey()).toBe("F10");
    expect(process.env.DICTATION_KEY).toBe("F10");
  });

  it("falls back to a free key and tells the page which one", async () => {
    const manager = new HotkeyManager();
    const win = fakeWindow();
    manager.mainWindow = win;
    globalShortcut.register.mockImplementation((key) => key === "F9");

    await manager.loadSavedHotkeyOrDefault(win, () => {});
    expect(manager.getCurrentHotkey()).toBe("F9");
    expect(win.webContents.send).toHaveBeenCalledWith(
      "hotkey-fallback-used",
      expect.objectContaining({ original: "CommandOrControl+Space", fallback: "F9" })
    );
  });

  it("tells the page when no key at all could be registered", async () => {
    vi.stubEnv("DICTATION_KEY", "F7");
    const manager = new HotkeyManager();
    const win = fakeWindow();
    manager.mainWindow = win;
    globalShortcut.register.mockReturnValue(false);

    await manager.loadSavedHotkeyOrDefault(win, () => {});
    const failures = win.webContents.send.mock.calls.filter(
      ([channel]) => channel === "hotkey-registration-failed"
    );
    expect(failures.map(([, payload]) => payload.hotkey)).toEqual(["F7", "CommandOrControl+Space"]);
  });

  it("keeps the Globe key as the macOS default", async () => {
    setPlatform("darwin");
    const manager = new HotkeyManager();
    await manager.loadSavedHotkeyOrDefault(fakeWindow(), () => {});
    expect(manager.getCurrentHotkey()).toBe("GLOBE");
  });

  it("survives a page that cannot be read", async () => {
    const manager = new HotkeyManager();
    const win = fakeWindow();
    win.webContents.executeJavaScript.mockRejectedValue(new Error("crashed"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(manager.loadSavedHotkeyOrDefault(win, () => {})).resolves.toBeUndefined();
  });

  // Read Aloud and its playback keys register before the dictation key does.
  // Clearing every shortcut here dropped them on Linux for the whole session.
  it("clears only its own old X11 key before it restores the key", async () => {
    setPlatform("linux");
    vi.stubEnv("XDG_SESSION_TYPE", "x11");
    vi.stubEnv("WAYLAND_DISPLAY", "");
    const manager = new HotkeyManager();
    await expect(manager.initializeHotkey(null, () => {})).rejects.toThrow(/required/);

    const restore = vi.spyOn(manager, "loadSavedHotkeyOrDefault").mockResolvedValue(undefined);
    await manager.initializeHotkey(fakeWindow(), () => {});
    expect(restore).toHaveBeenCalledTimes(1);

    manager.currentHotkey = "Control+Space";
    await manager.initializeHotkey(fakeWindow(), () => {});
    expect(globalShortcut.unregisterAll).not.toHaveBeenCalled();
    expect(globalShortcut.unregister).toHaveBeenLastCalledWith("Control+Space");
  });

  // The window it is handed has loaded, and the Windows key listener starts on
  // the key registered here, so a second's wait only made the key answer later.
  it("registers the saved key before it returns, with no wait", async () => {
    vi.useFakeTimers();
    vi.stubEnv("DICTATION_KEY", "F9");
    const manager = new HotkeyManager();

    await manager.initializeHotkey(fakeWindow(), () => {});
    expect(globalShortcut.register).toHaveBeenCalledWith("F9", expect.any(Function));
    expect(manager.getCurrentHotkey()).toBe("F9");
  });
});

describe("tidying up", () => {
  it("sends default suggestions when a failure carried none", () => {
    const manager = new HotkeyManager();
    const win = fakeWindow();
    manager.mainWindow = win;

    manager.notifyHotkeyFailure("F7", undefined);
    expect(win.webContents.send).toHaveBeenCalledWith("hotkey-registration-failed", {
      hotkey: "F7",
      error: 'Could not register "F7"',
      suggestions: ["F8", "F9", "CommandOrControl+Shift+Space"],
    });
  });

  it("releases the GNOME keybinding and every shortcut", () => {
    const manager = new HotkeyManager();
    const gnome = {
      unregisterKeybinding: vi.fn(async () => {
        throw new Error("bus");
      }),
      close: vi.fn(),
    };
    manager.gnomeManager = gnome;
    manager.useGnome = true;

    manager.unregisterAll();
    expect(gnome.close).toHaveBeenCalledTimes(1);
    expect(manager.isUsingGnome()).toBe(false);
    expect(globalShortcut.unregisterAll).toHaveBeenCalledTimes(1);
  });

  it("tracks listening mode", () => {
    const manager = new HotkeyManager();
    manager.setListeningMode(true);
    expect(manager.isInListeningMode()).toBe(true);
  });
});

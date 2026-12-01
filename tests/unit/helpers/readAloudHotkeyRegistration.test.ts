/**
 * ReadAloudHotkey holds the one global shortcut that reads the selection out
 * loud. What a user loses when it goes wrong: the key silently stops working
 * after the dictation hotkey is changed (HotkeyManager calls unregisterAll()),
 * or a key they turned off stays bound and is taken from every other app.
 *
 * `require("electron")` in src/helpers is CommonJS, which vi.mock cannot reach
 * (see readAloudPlaybackKeys.test.ts). Loading the module through Node's own
 * require with a fake "electron" in require.cache gives it the fake
 * globalShortcut without changing the module.
 */
import { createRequire } from "node:module";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const nodeRequire = createRequire(import.meta.url);
const MODULE_PATH = nodeRequire.resolve("../../../src/helpers/readAloudHotkey.js");
const ELECTRON_PATH = nodeRequire.resolve("electron");
const DIAG_FLAG = "PRIVATETRANSCRIBE_DIAG_DISABLE_GLOBAL_SHORTCUT";

/** A stand-in for Electron's globalShortcut that remembers what the OS holds. */
function makeShortcuts() {
  const held = new Map<string, () => void>();
  const shortcuts = {
    held,
    refuse: new Set<string>(),
    register: vi.fn((accelerator: string, callback: () => void) => {
      if (shortcuts.refuse.has(accelerator)) return false;
      held.set(accelerator, callback);
      return true;
    }),
    unregister: vi.fn((accelerator: string) => {
      held.delete(accelerator);
    }),
    isRegistered: vi.fn((accelerator: string) => held.has(accelerator)),
    unregisterAll: () => held.clear(),
  };
  return shortcuts;
}

let shortcuts: ReturnType<typeof makeShortcuts>;
const savedElectron = nodeRequire.cache[ELECTRON_PATH];
const savedFlag = process.env[DIAG_FLAG];

function load() {
  shortcuts = makeShortcuts();
  nodeRequire.cache[ELECTRON_PATH] = {
    id: ELECTRON_PATH,
    filename: ELECTRON_PATH,
    loaded: true,
    exports: { globalShortcut: shortcuts, app: { getPath: () => "", isReady: () => false } },
  } as any;
  delete nodeRequire.cache[MODULE_PATH];
  return nodeRequire(MODULE_PATH);
}

beforeEach(() => {
  delete process.env[DIAG_FLAG];
});

afterEach(() => {
  delete nodeRequire.cache[MODULE_PATH];
  if (savedElectron) nodeRequire.cache[ELECTRON_PATH] = savedElectron;
  else delete nodeRequire.cache[ELECTRON_PATH];
});

afterAll(() => {
  if (savedFlag === undefined) delete process.env[DIAG_FLAG];
  else process.env[DIAG_FLAG] = savedFlag;
});

describe("ReadAloudHotkey", () => {
  it("binds the key when enabled and runs the callback on a press", async () => {
    const ReadAloudHotkey = load();
    const onTrigger = vi.fn();
    const hotkey = new ReadAloudHotkey(onTrigger);

    expect(hotkey.apply({ enabled: true, hotkey: "F7" })).toEqual({
      registered: true,
      hotkey: "F7",
    });
    shortcuts.held.get("F7")!();
    await vi.waitFor(() => expect(onTrigger).toHaveBeenCalledOnce());
    expect(hotkey.getStatus()).toEqual({ registered: true, hotkey: "F7", enabled: true });
  });

  it("falls back to the default key when none or only spaces are given", () => {
    const ReadAloudHotkey = load();
    const hotkey = new ReadAloudHotkey(vi.fn());

    expect(hotkey.apply({ enabled: true, hotkey: "   " }).hotkey).toBe(
      ReadAloudHotkey.DEFAULT_READ_ALOUD_HOTKEY
    );
    expect(shortcuts.held.has("Ctrl+Alt+R")).toBe(true);
  });

  it("releases the key when turned off", () => {
    const ReadAloudHotkey = load();
    const hotkey = new ReadAloudHotkey(vi.fn());
    hotkey.apply({ enabled: true, hotkey: "F7" });

    expect(hotkey.apply({ enabled: false, hotkey: "F7" })).toMatchObject({
      registered: false,
      reason: "disabled",
    });
    expect(shortcuts.held.size).toBe(0);
    expect(hotkey.getStatus()).toEqual({ registered: false, hotkey: "F7", enabled: false });
  });

  it("does not register the same key twice", () => {
    const ReadAloudHotkey = load();
    const hotkey = new ReadAloudHotkey(vi.fn());
    hotkey.apply({ enabled: true, hotkey: "F7" });
    hotkey.apply({ enabled: true, hotkey: "F7" });

    expect(shortcuts.register).toHaveBeenCalledOnce();
    expect(shortcuts.unregister).not.toHaveBeenCalled();
  });

  it("moves to a new key and frees the old one", () => {
    const ReadAloudHotkey = load();
    const hotkey = new ReadAloudHotkey(vi.fn());
    hotkey.apply({ enabled: true, hotkey: "F7" });
    hotkey.apply({ enabled: true, hotkey: "F6" });

    expect([...shortcuts.held.keys()]).toEqual(["F6"]);
  });

  it("says the key is taken when another app holds it", () => {
    const ReadAloudHotkey = load();
    const hotkey = new ReadAloudHotkey(vi.fn());
    shortcuts.refuse.add("F7");

    expect(hotkey.apply({ enabled: true, hotkey: "F7" })).toEqual({
      registered: false,
      hotkey: "F7",
      reason: "unavailable",
    });
    expect(hotkey.getStatus().registered).toBe(false);
  });

  it("reports a register call that throws instead of throwing", () => {
    const ReadAloudHotkey = load();
    const hotkey = new ReadAloudHotkey(vi.fn());
    shortcuts.register.mockImplementationOnce(() => {
      throw new Error("bad accelerator");
    });

    expect(hotkey.apply({ enabled: true, hotkey: "Nope+" })).toEqual({
      registered: false,
      hotkey: "Nope+",
      reason: "bad accelerator",
    });
  });

  it("keeps a failing callback from escaping the key press", async () => {
    const ReadAloudHotkey = load();
    const onTrigger = vi.fn(async () => {
      throw new Error("read aloud failed");
    });
    const hotkey = new ReadAloudHotkey(onTrigger);
    hotkey.apply({ enabled: true, hotkey: "F7" });

    expect(() => shortcuts.held.get("F7")!()).not.toThrow();
    await vi.waitFor(() => expect(onTrigger).toHaveBeenCalledOnce());
  });

  it("binds nothing while the diagnostic flag is set, as in e2e runs", () => {
    const ReadAloudHotkey = load();
    process.env[DIAG_FLAG] = "true";
    const hotkey = new ReadAloudHotkey(vi.fn());

    expect(hotkey.apply({ enabled: true, hotkey: "F7" })).toMatchObject({
      registered: false,
      reason: "diagnostic-flag",
    });
    expect(shortcuts.register).not.toHaveBeenCalled();
  });

  it("puts the key back after something cleared every shortcut", () => {
    const ReadAloudHotkey = load();
    const hotkey = new ReadAloudHotkey(vi.fn());
    hotkey.apply({ enabled: true, hotkey: "F7" });

    shortcuts.unregisterAll();
    expect(hotkey.reapply()).toEqual({ registered: true, hotkey: "F7" });
    expect(shortcuts.held.has("F7")).toBe(true);
    expect(shortcuts.register).toHaveBeenCalledTimes(2);
  });

  it("leaves a key that is still held alone on reapply", () => {
    const ReadAloudHotkey = load();
    const hotkey = new ReadAloudHotkey(vi.fn());
    hotkey.apply({ enabled: true, hotkey: "F7" });

    expect(hotkey.reapply()).toEqual({ registered: true, hotkey: "F7" });
    expect(shortcuts.register).toHaveBeenCalledOnce();
  });

  it("binds nothing on reapply when the key was never turned on", () => {
    const ReadAloudHotkey = load();
    const hotkey = new ReadAloudHotkey(vi.fn());

    expect(hotkey.reapply()).toMatchObject({ registered: false, reason: "disabled" });
    expect(shortcuts.register).not.toHaveBeenCalled();
  });
});

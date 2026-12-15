import { createRequire } from "node:module";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Read Aloud shortcut must be held exactly while it is switched on, come
 * back after the dictation hotkey wipes every shortcut, and never take a key in
 * a test run. `require("electron")` in src/helpers is CommonJS, which vi.mock
 * cannot replace, so a stand-in globalShortcut goes into Node's module cache.
 */

const held = new Map<string, () => void>();
const globalShortcut = {
  register: vi.fn((key: string, cb: () => void) => {
    held.set(key, cb);
    return true;
  }),
  unregister: vi.fn((key: string) => {
    held.delete(key);
  }),
  isRegistered: vi.fn((key: string) => held.has(key)),
};

const nodeRequire = createRequire(import.meta.url);
const ELECTRON_PATH = nodeRequire.resolve("electron");
const MODULE_PATH = nodeRequire.resolve("../../../src/helpers/readAloudHotkey.js");
let realElectron: NodeJS.Module | undefined;
let ReadAloudHotkey: any;

beforeAll(() => {
  realElectron = nodeRequire.cache[ELECTRON_PATH];
  nodeRequire.cache[ELECTRON_PATH] = {
    id: ELECTRON_PATH,
    filename: ELECTRON_PATH,
    loaded: true,
    exports: { globalShortcut },
  } as NodeJS.Module;
  delete nodeRequire.cache[MODULE_PATH];
  ReadAloudHotkey = nodeRequire(MODULE_PATH);
});

afterAll(() => {
  if (realElectron) nodeRequire.cache[ELECTRON_PATH] = realElectron;
  else delete nodeRequire.cache[ELECTRON_PATH];
  delete nodeRequire.cache[MODULE_PATH];
});

beforeEach(() => {
  held.clear();
  vi.stubEnv("PRIVATETRANSCRIBE_DIAG_DISABLE_GLOBAL_SHORTCUT", "");
  globalShortcut.register.mockClear();
  globalShortcut.unregister.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("ReadAloudHotkey", () => {
  it("holds nothing while switched off", () => {
    const hotkey = new ReadAloudHotkey(() => {});

    expect(hotkey.apply()).toEqual({
      registered: false,
      hotkey: ReadAloudHotkey.DEFAULT_READ_ALOUD_HOTKEY,
      reason: "disabled",
    });
    expect(globalShortcut.register).not.toHaveBeenCalled();
    expect(hotkey.getStatus()).toEqual({
      registered: false,
      hotkey: "Ctrl+Alt+R",
      enabled: false,
    });
  });

  it("registers once, runs the reader on each press, and releases on switch-off", async () => {
    const onTrigger = vi.fn();
    const hotkey = new ReadAloudHotkey(onTrigger);

    expect(hotkey.apply({ enabled: true, hotkey: " Ctrl+Alt+T " })).toEqual({
      registered: true,
      hotkey: "Ctrl+Alt+T",
    });
    hotkey.apply({ enabled: true, hotkey: "Ctrl+Alt+T" });
    expect(globalShortcut.register).toHaveBeenCalledTimes(1);

    held.get("Ctrl+Alt+T")!();
    await flush();
    expect(onTrigger).toHaveBeenCalledTimes(1);

    hotkey.apply({ enabled: false, hotkey: "Ctrl+Alt+T" });
    expect(held.has("Ctrl+Alt+T")).toBe(false);
    expect(hotkey.getStatus()).toMatchObject({ registered: false, enabled: false });
  });

  it("moves to a new key and falls back to the default for a blank one", () => {
    const hotkey = new ReadAloudHotkey(() => {});
    hotkey.apply({ enabled: true, hotkey: "Ctrl+Alt+T" });

    expect(hotkey.apply({ enabled: true, hotkey: "" })).toEqual({
      registered: true,
      hotkey: "Ctrl+Alt+R",
    });
    expect([...held.keys()]).toEqual(["Ctrl+Alt+R"]);
  });

  it("keeps a failing handler from escaping the shortcut", async () => {
    const hotkey = new ReadAloudHotkey(async () => {
      throw new Error("no selection");
    });
    hotkey.apply({ enabled: true });

    expect(() => held.get("Ctrl+Alt+R")!()).not.toThrow();
    await flush();
  });

  it("reports a key another app holds, and a register that throws", () => {
    const hotkey = new ReadAloudHotkey(() => {});
    globalShortcut.register.mockReturnValueOnce(false);
    expect(hotkey.apply({ enabled: true })).toEqual({
      registered: false,
      hotkey: "Ctrl+Alt+R",
      reason: "unavailable",
    });

    globalShortcut.register.mockImplementationOnce(() => {
      throw new Error("bad accelerator");
    });
    expect(hotkey.apply({ enabled: true, hotkey: "Ctrl+Alt+Q" })).toEqual({
      registered: false,
      hotkey: "Ctrl+Alt+Q",
      reason: "bad accelerator",
    });
    expect(hotkey.getStatus()).toEqual({
      registered: false,
      hotkey: "Ctrl+Alt+Q",
      enabled: true,
    });
  });

  it("takes no key in a test run", () => {
    vi.stubEnv("PRIVATETRANSCRIBE_DIAG_DISABLE_GLOBAL_SHORTCUT", "true");
    const hotkey = new ReadAloudHotkey(() => {});

    expect(hotkey.apply({ enabled: true })).toMatchObject({
      registered: false,
      reason: "diagnostic-flag",
    });
    expect(globalShortcut.register).not.toHaveBeenCalled();
  });

  it("puts the key back after something wiped every shortcut", () => {
    const hotkey = new ReadAloudHotkey(() => {});
    hotkey.apply({ enabled: true });

    // Still held: nothing to do.
    expect(hotkey.reapply()).toEqual({ registered: true, hotkey: "Ctrl+Alt+R" });
    expect(globalShortcut.register).toHaveBeenCalledTimes(1);

    held.clear(); // what globalShortcut.unregisterAll() does
    expect(hotkey.reapply()).toEqual({ registered: true, hotkey: "Ctrl+Alt+R" });
    expect(globalShortcut.register).toHaveBeenCalledTimes(2);
  });

  it("ignores an unregister that throws", () => {
    const hotkey = new ReadAloudHotkey(() => {});
    hotkey.apply({ enabled: true });
    globalShortcut.unregister.mockImplementationOnce(() => {
      throw new Error("shutting down");
    });

    expect(() => hotkey.unregister()).not.toThrow();
    expect(hotkey.getStatus().registered).toBe(false);
  });
});

describe("a held Read Aloud key", () => {
  it("starts one read, not one per repeat (#214)", async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const KeyRepeatGuard = nodeRequire("../../../src/helpers/keyRepeatGuard.js");
    let now = 0;
    const onTrigger = vi.fn();
    const hotkey = new ReadAloudHotkey(onTrigger, {
      shortcuts: globalShortcut,
      repeatGuard: new KeyRepeatGuard({ repeatDelayMs: 500, now: () => now }),
    });
    hotkey.apply({ enabled: true, hotkey: "Ctrl+Alt+R" });
    const press = held.get("Ctrl+Alt+R")!;
    // A 1.5 s hold as GNOME sends it: the press, 500 ms, then every 30 ms.
    press();
    for (now = 500; now <= 1500; now += 30) press();
    // The next press, a second after the release, stops the read.
    now = 2500;
    press();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onTrigger).toHaveBeenCalledTimes(2);
  });
});

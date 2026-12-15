import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The pause/skip keys are the only shortcuts in the app that are supposed to
 * come and go. What matters is therefore not that they can be registered, but
 * that they are released again — a read that ends while
 * Ctrl+Alt+Space is still bound would quietly take the combination from
 * every other app on the machine forever.
 *
 * Dependencies are injected rather than vi.mock'd: `require("electron")` inside
 * src/helpers is CommonJS and vitest cannot replace it (outside Electron it
 * resolves to the npm package's binary path), which is why hotkeyManager's own
 * test can only assert on decisions and never on registration. Handing the
 * helper a fake globalShortcut is what makes the registration itself provable.
 */

const ACCELERATORS = ["Ctrl+Alt+Space", "Ctrl+Alt+Left", "Ctrl+Alt+Right"];

let register: ReturnType<typeof vi.fn>;
let unregister: ReturnType<typeof vi.fn>;
let warn: ReturnType<typeof vi.fn>;
let logger: { warn: typeof warn; error: ReturnType<typeof vi.fn> };

async function loadPlaybackKeys() {
  const mod: any = await import("../../../src/helpers/readAloudPlaybackKeys.js");
  return mod.default ?? mod;
}

function makeDeps() {
  register = vi.fn(() => true);
  unregister = vi.fn();
  warn = vi.fn();
  logger = { warn, error: vi.fn() };
  return { shortcuts: { register, unregister }, logger };
}

// The defaults differ on Linux, so these run as Windows on any CI runner.
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  vi.resetModules();
});
afterEach(() => {
  Object.defineProperty(process, "platform", realPlatform);
  vi.resetModules();
});

describe("ReadAloudPlaybackKeys", () => {
  it("replaces active shortcuts and routes custom keys to the right action", async () => {
    const ReadAloudPlaybackKeys = await loadPlaybackKeys();
    const onControl = vi.fn();
    const keys = new ReadAloudPlaybackKeys(onControl, makeDeps());
    keys.apply({ active: true });
    register.mockClear();
    const hotkeys = { toggle: "F8", back: "F9", forward: "F10" };
    expect(keys.apply({ active: true, hotkeys }).registered).toEqual(Object.values(hotkeys));
    expect(unregister.mock.calls.map((call) => call[0])).toEqual(ACCELERATORS);
    for (const call of register.mock.calls) (call[1] as () => void)();
    expect(onControl.mock.calls.map((call) => call[0])).toEqual(["toggle", "back", "forward"]);
    keys.apply({ active: false });
    expect(keys.apply({ active: true }).registered).toEqual(Object.values(hotkeys));
  });

  it("keeps capture unbound, then restores the latest choice while paused", async () => {
    const ReadAloudPlaybackKeys = await loadPlaybackKeys();
    const keys = new ReadAloudPlaybackKeys(() => {}, makeDeps());
    keys.apply({ active: true });
    keys.suspend();
    register.mockClear();
    keys.apply({ active: true, hotkeys: { toggle: "F8", back: "F9", forward: "F10" } });
    expect(register).not.toHaveBeenCalled();
    expect(keys.resume().registered).toEqual(["F8", "F9", "F10"]);
    keys.suspend();
    keys.apply({ active: false });
    expect(keys.resume().registered).toEqual([]);
  });

  beforeEach(() => {
    delete process.env.PRIVATETRANSCRIBE_DIAG_DISABLE_GLOBAL_SHORTCUT;
  });

  afterEach(() => {
    delete process.env.PRIVATETRANSCRIBE_DIAG_DISABLE_GLOBAL_SHORTCUT;
  });

  it("registers exactly the three playback accelerators when a read starts", async () => {
    const ReadAloudPlaybackKeys = await loadPlaybackKeys();
    const keys = new ReadAloudPlaybackKeys(() => {}, makeDeps());

    const result = keys.apply({ active: true });

    expect(register).toHaveBeenCalledTimes(3);
    expect(register.mock.calls.map((call) => call[0])).toEqual(ACCELERATORS);
    expect(result.active).toBe(true);
    expect(result.registered).toEqual(ACCELERATORS);
  });

  it("is idempotent - a second apply while already active registers nothing extra", async () => {
    const ReadAloudPlaybackKeys = await loadPlaybackKeys();
    const keys = new ReadAloudPlaybackKeys(() => {}, makeDeps());

    keys.apply({ active: true });
    register.mockClear();

    const result = keys.apply({ active: true });

    expect(register).not.toHaveBeenCalled();
    expect(result.registered).toEqual(ACCELERATORS);
  });

  it("releases all three when the read ends", async () => {
    const ReadAloudPlaybackKeys = await loadPlaybackKeys();
    const keys = new ReadAloudPlaybackKeys(() => {}, makeDeps());

    keys.apply({ active: true });
    const result = keys.apply({ active: false });

    expect(unregister.mock.calls.map((call) => call[0])).toEqual(ACCELERATORS);
    expect(result.active).toBe(false);
    expect(keys.getStatus()).toEqual({ active: false, registered: [] });
  });

  it("never binds a machine-global key when the diagnostic flag is set", async () => {
    process.env.PRIVATETRANSCRIBE_DIAG_DISABLE_GLOBAL_SHORTCUT = "1";
    const ReadAloudPlaybackKeys = await loadPlaybackKeys();
    const keys = new ReadAloudPlaybackKeys(() => {}, makeDeps());

    const result = keys.apply({ active: true });

    expect(register).not.toHaveBeenCalled();
    expect(result).toEqual({ active: false, registered: [], reason: "diagnostic-flag" });
    expect(warn).toHaveBeenCalled();
  });

  it("swallows a registration throw and keeps the keys that did bind", async () => {
    const ReadAloudPlaybackKeys = await loadPlaybackKeys();
    const deps = makeDeps();
    register.mockImplementation((accelerator: string) => {
      if (accelerator === "Ctrl+Alt+Left") throw new Error("taken by the OS");
      return true;
    });
    const keys = new ReadAloudPlaybackKeys(() => {}, deps);

    const result = keys.apply({ active: true });

    expect(result.active).toBe(true);
    expect(result.registered).toEqual(["Ctrl+Alt+Space", "Ctrl+Alt+Right"]);
    expect(warn).toHaveBeenCalledWith(
      '[ReadAloud] Playback key "Ctrl+Alt+Left" failed to register',
      {
        error: "taken by the OS",
      }
    );
  });

  it("forwards a press as an op to the overlay callback", async () => {
    const ReadAloudPlaybackKeys = await loadPlaybackKeys();
    const onControl = vi.fn();
    const keys = new ReadAloudPlaybackKeys(onControl, makeDeps());

    keys.apply({ active: true });

    // Fire each accelerator's registered handler.
    for (const call of register.mock.calls) (call[1] as () => void)();

    expect(onControl.mock.calls.map((call) => call[0])).toEqual(["toggle", "back", "forward"]);
  });

  it("uses Ctrl+Alt+Comma and Period on Linux, where GNOME switches workspaces with the arrows", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    try {
      vi.resetModules();
      const ReadAloudPlaybackKeys = await loadPlaybackKeys();
      const keys = new ReadAloudPlaybackKeys(vi.fn(), makeDeps());
      keys.apply({ active: true });
      expect(register.mock.calls.map(([accelerator]) => accelerator)).toEqual([
        "Ctrl+Alt+Space",
        "Ctrl+Alt+,",
        "Ctrl+Alt+.",
      ]);
    } finally {
      Object.defineProperty(process, "platform", platform);
      vi.resetModules();
    }
  });
});

describe("a held playback key", () => {
  it("pauses once, with each key guarded on its own (#214)", async () => {
    const ReadAloudPlaybackKeys = await loadPlaybackKeys();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const KeyRepeatGuard = require("../../../src/helpers/keyRepeatGuard.js");
    let now = 0;
    const onControl = vi.fn();
    const keys = new ReadAloudPlaybackKeys(onControl, {
      ...makeDeps(),
      createRepeatGuard: () => new KeyRepeatGuard({ repeatDelayMs: 500, now: () => now }),
    });
    keys.apply({ active: true });
    const handlers = Object.fromEntries(
      register.mock.calls.map(([key, cb]: [string, () => void]) => [key, cb])
    );
    const [pauseKey, otherKey] = Object.keys(handlers);
    handlers[pauseKey]();
    for (now = 500; now <= 2000; now += 30) handlers[pauseKey]();
    // Another key right after the hold still counts.
    now = 2010;
    handlers[otherKey]();
    expect(onControl).toHaveBeenCalledTimes(2);
  });
});

import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const X11Paste = require("../../../src/helpers/x11Paste");

afterEach(() => {
  vi.useRealTimers();
});

/** An X11 paste with Electron's clipboard and xdotool faked. */
function setup({ activeWindow = "71303175", keysCode = 0 } = {}) {
  const selections = { clipboard: "dictated", primary: "user's selection" };
  const clipboard = {
    readText: async () => selections.clipboard,
    selection: {
      readText: async () => selections.primary,
      writeText: async (text: string) => {
        selections.primary = text;
      },
    },
  };
  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    if (args[0] === "getactivewindow") {
      return activeWindow
        ? { code: 0, stdout: `${activeWindow}\n`, stderr: "" }
        : { code: 1, stdout: "", stderr: "no window" };
    }
    return { code: keysCode, stdout: "", stderr: keysCode ? "XGetWindowProperty failed" : "" };
  };
  const restored: unknown[] = [];
  const paste = new X11Paste({
    clipboard,
    restoreDelayMs: 1000,
    restoreClipboard: async (snapshot: unknown) => {
      restored.push(snapshot);
      selections.clipboard = "before";
    },
    run,
    wait: async () => {},
  });
  return { paste, selections, calls, restored };
}

describe("pasting on X11", () => {
  it("knows an X11 session from a Wayland one with XWayland", () => {
    expect(X11Paste.isX11Session({ XDG_SESSION_TYPE: "x11", DISPLAY: ":0" })).toBe(true);
    // KDE and XFCE on X11 take the same path.
    expect(X11Paste.isX11Session({ DISPLAY: ":0", XDG_CURRENT_DESKTOP: "KDE" })).toBe(true);
    expect(X11Paste.isX11Session({ XDG_SESSION_TYPE: "wayland", DISPLAY: ":0" })).toBe(false);
    expect(X11Paste.isX11Session({ WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" })).toBe(false);
    expect(X11Paste.isX11Session({ XDG_SESSION_TYPE: "x11" })).toBe(false);
  });

  it("sends the measured Shift+Insert to the focused window, with the text in both selections", async () => {
    const { paste, selections, calls } = setup();
    const result = await paste.paste("dictated", { text: "before" }, "user's selection");
    expect(selections.primary).toBe("dictated");
    expect(calls).toEqual([
      ["getactivewindow"],
      ["windowactivate", "--sync", "71303175", "key", "--clearmodifiers", "shift+Insert"],
    ]);
    expect(result).toMatchObject({
      delivered: true,
      dispatched: true,
      method: "xdotool-shift-insert",
    });
  });

  it("sends the keys without a window id when xdotool finds no focused window", async () => {
    const { paste, calls } = setup({ activeWindow: "" });
    await paste.paste("dictated", { text: "before" }, null);
    expect(calls[1]).toEqual(["key", "--clearmodifiers", "shift+Insert"]);
  });

  it("gives both selections back 1 s after the keys", async () => {
    vi.useFakeTimers();
    const { paste, selections, restored } = setup();
    await paste.paste("dictated", { text: "before" }, "user's selection");
    await vi.advanceTimersByTimeAsync(999);
    expect(restored).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(restored).toEqual([{ text: "before" }]);
    expect(selections.clipboard).toBe("before");
    expect(selections.primary).toBe("user's selection");
  });

  it("leaves a selection the user changed during the wait", async () => {
    vi.useFakeTimers();
    const { paste, selections, restored } = setup();
    await paste.paste("dictated", { text: "before" }, "user's selection");
    selections.clipboard = "copied meanwhile";
    selections.primary = "selected meanwhile";
    await vi.advanceTimersByTimeAsync(1000);
    expect(restored).toHaveLength(0);
    expect(selections.clipboard).toBe("copied meanwhile");
    expect(selections.primary).toBe("selected meanwhile");
  });

  it("gives back only the primary when the user copied something during the wait", async () => {
    vi.useFakeTimers();
    const { paste, selections, restored } = setup();
    await paste.paste("dictated", { text: "before" }, "user's selection");
    selections.clipboard = "copied meanwhile";
    await vi.advanceTimersByTimeAsync(1000);
    expect(restored).toHaveLength(0);
    expect(selections.clipboard).toBe("copied meanwhile");
    expect(selections.primary).toBe("user's selection");
  });

  it("leaves the dictated text in the primary when it couldn't be read before", async () => {
    vi.useFakeTimers();
    const { paste, selections, restored } = setup();
    await paste.paste("dictated", { text: "before" }, null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(restored).toEqual([{ text: "before" }]);
    expect(selections.clipboard).toBe("before");
    expect(selections.primary).toBe("dictated");
  });

  it("keeps the text in both selections, with no restore, when xdotool fails", async () => {
    vi.useFakeTimers();
    const { paste, selections, restored } = setup({ keysCode: 1 });
    const result = await paste.paste("dictated", { text: "before" }, "user's selection");
    expect(result).toMatchObject({
      delivered: false,
      dispatched: false,
      clipboardPreserved: true,
      fallback: "clipboard",
      fallbackReason: "xdotool-failed",
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(restored).toHaveLength(0);
    expect(selections.primary).toBe("dictated");
  });

  it("gives back what the user had before the first of two quick dictations", async () => {
    vi.useFakeTimers();
    const { paste, selections, restored } = setup();
    await paste.paste("first", { text: "before" }, "user's selection");
    await paste.beforePaste();
    // The second dictation's snapshot sees the first one's text.
    selections.clipboard = "second";
    await paste.paste("second", { text: "first" }, "first");
    await vi.advanceTimersByTimeAsync(1000);
    expect(restored).toEqual([{ text: "before" }]);
    expect(selections.primary).toBe("user's selection");
  });
});

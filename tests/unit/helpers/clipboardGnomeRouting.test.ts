import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { afterEach, describe, expect, test, vi } from "vitest";

const filename = path.resolve("src/helpers/clipboard.js");
const requireHelper = createRequire(filename);

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * The real ClipboardManager in a GNOME Wayland session, with Electron's
 * clipboard faked. `ozonePlatform` is what the launcher passed, if anything.
 * No permission is saved, so GNOME's portal is never called.
 */
function gnomeSession(ozonePlatform: string, display = ":0", slowReadMs = 0) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "pt-gnome-route-"));
  dirs.push(userData);
  const selections = { clipboard: "before", primary: "selected before" };
  const clipboard = {
    read: async () => {
      const text = selections.clipboard;
      // A slow clipboard owner: the snapshot takes a while to come back.
      if (slowReadMs) await new Promise((resolve) => setTimeout(resolve, slowReadMs));
      return [{ types: ["text/plain"], getType: async () => new Blob([text]) }];
    },
    readText: async () => selections.clipboard,
    // Like Chromium on X11, a clipboard write also replaces the primary.
    writeText: vi.fn(async (text: string) => {
      selections.clipboard = text;
      selections.primary = text;
    }),
    write: vi.fn(async (items: { formats: Record<string, Blob> }[]) => {
      const text = await items[0].formats["text/plain"].text();
      selections.clipboard = text;
      selections.primary = text;
    }),
    selection: {
      readText: async () => selections.primary,
      writeText: async (text: string) => {
        selections.primary = text;
      },
    },
  };
  const app = {
    getPath: () => userData,
    commandLine: {
      getSwitchValue: (name: string) => (name === "ozone-platform" ? ozonePlatform : ""),
    },
  };
  const module = { exports: undefined as any };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    module,
    __dirname: path.dirname(filename),
    setTimeout,
    clearTimeout,
    console,
    process: {
      platform: "linux",
      env: { XDG_SESSION_TYPE: "wayland", XDG_CURRENT_DESKTOP: "ubuntu:GNOME", DISPLAY: display },
    },
    require: (name: string) => {
      if (name === "electron") {
        const ClipboardItem = class {
          constructor(public formats: Record<string, Blob>) {}
        };
        return { clipboard, ClipboardItem, app };
      }
      return requireHelper(name);
    },
  });
  const manager = new module.exports();
  const xdotool = vi.spyOn(manager, "pasteLinux");
  return { manager, selections, xdotool, clipboard };
}

describe("ClipboardManager on GNOME Wayland", () => {
  test("leaves the text in both selections until the user allows pasting", async () => {
    const { manager, selections, xdotool } = gnomeSession("x11");
    const result = await manager.pasteText("dictated");
    expect(result).toMatchObject({
      delivered: false,
      dispatched: false,
      clipboardPreserved: true,
      fallbackReason: "gnome-permission",
      method: "gnome-remote-desktop",
    });
    // xdotool reports success on GNOME Wayland while nothing arrives.
    expect(xdotool).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(selections).toEqual({ clipboard: "dictated", primary: "dictated" });
    expect(manager.checkPasteTools()).toMatchObject({
      method: "gnome-remote-desktop",
      gnomePaste: { allowed: false, declined: false },
    });
  });

  test("gives both selections back after a paste, though a clipboard write replaces the primary", async () => {
    vi.useFakeTimers();
    const { manager, selections } = gnomeSession("x11");
    const gnomePaste = manager.getGnomeWaylandPaste();
    const chords: string[] = [];
    gnomePaste.paster = {
      paste: async (chord: string) => {
        chords.push(chord);
        // The target reads both selections when the keys arrive.
        expect(selections).toEqual({ clipboard: "dictated", primary: "dictated" });
        return "pasted";
      },
    };
    expect(await manager.pasteText("dictated")).toMatchObject({ delivered: true });
    expect(chords).toEqual(["shift+insert"]);
    // A Firefox still loading read more than 200 ms after the keys arrived.
    await vi.advanceTimersByTimeAsync(500);
    expect(selections).toEqual({ clipboard: "dictated", primary: "dictated" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(selections).toEqual({ clipboard: "before", primary: "selected before" });
  });

  test("presses nothing when started without the launcher", async () => {
    const { manager, xdotool } = gnomeSession("");
    expect(await manager.pasteText("dictated")).toMatchObject({
      delivered: false,
      dispatched: false,
      fallbackReason: "native-wayland",
      // No other app can read a native Wayland window's clipboard.
      clipboardPreserved: false,
      clipboardUnreachable: true,
    });
    expect(xdotool).not.toHaveBeenCalled();
  });

  test("names the missing XWayland when GNOME runs no X server", async () => {
    const { manager } = gnomeSession("", "");
    expect(await manager.pasteText("dictated")).toMatchObject({
      delivered: false,
      fallbackReason: "no-xwayland",
      clipboardUnreachable: true,
    });
  });

  test("a dictation right as the last one's restore comes due pastes its own text", async () => {
    // Back-to-back prompts: the second starts as the first one's 1 s restore fires.
    vi.useFakeTimers();
    const { manager, selections } = gnomeSession("x11", ":0", 20);
    const gnomePaste = manager.getGnomeWaylandPaste();
    const atKeys: (typeof selections)[] = [];
    gnomePaste.paster = {
      paste: async () => {
        atKeys.push({ ...selections });
        return "pasted";
      },
    };
    const first = manager.pasteText("one");
    await vi.advanceTimersByTimeAsync(20);
    await first;
    await vi.advanceTimersByTimeAsync(990);
    const second = manager.pasteText("two");
    await vi.advanceTimersByTimeAsync(100);
    await second;
    expect(atKeys).toEqual([
      { clipboard: "one", primary: "one" },
      { clipboard: "two", primary: "two" },
    ]);
    // What the user had before both dictations comes back, not "one".
    await vi.advanceTimersByTimeAsync(2000);
    expect(selections).toEqual({ clipboard: "before", primary: "selected before" });
  });

  describe('with "Copy to clipboard" on', () => {
    function pastingSession() {
      vi.useFakeTimers();
      const session = gnomeSession("x11");
      session.manager.getGnomeWaylandPaste().paster = { paste: async () => "pasted" };
      return session;
    }

    test("the dictated text stays on the clipboard and only the primary goes back", async () => {
      const { manager, selections, clipboard } = pastingSession();
      await manager.pasteText("dictated");
      expect(await manager.writeClipboard("dictated")).toEqual({ success: true });
      // The target may still be reading, so the same text is not written again.
      expect(clipboard.writeText).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(selections).toEqual({ clipboard: "dictated", primary: "selected before" });
    });

    test("the next dictation gives back the copied one, not what was there before both", async () => {
      const { manager, selections } = pastingSession();
      await manager.pasteText("one");
      await manager.writeClipboard("one");
      await vi.advanceTimersByTimeAsync(300);
      // The user turned the setting off in between.
      await manager.pasteText("two");
      await vi.advanceTimersByTimeAsync(2000);
      expect(selections).toEqual({ clipboard: "one", primary: "selected before" });
    });

    test("a copy that comes while the restore runs lands after it", async () => {
      const { manager, selections } = pastingSession();
      await manager.pasteText("dictated");
      vi.advanceTimersByTime(1000);
      await manager.writeClipboard("dictated");
      expect(selections.clipboard).toBe("dictated");
    });

    test("another text is copied as usual", async () => {
      const { manager, selections } = pastingSession();
      await manager.pasteText("dictated");
      await manager.writeClipboard("something else");
      await vi.advanceTimersByTimeAsync(2000);
      expect(selections.clipboard).toBe("something else");
    });
  });
});

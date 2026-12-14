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
function gnomeSession(ozonePlatform: string, display = ":0") {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "pt-gnome-route-"));
  dirs.push(userData);
  const selections = { clipboard: "before", primary: "selected before" };
  const clipboard = {
    read: async () => [
      { types: ["text/plain"], getType: async () => new Blob([selections.clipboard]) },
    ],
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
  return { manager, selections, xdotool };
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
});

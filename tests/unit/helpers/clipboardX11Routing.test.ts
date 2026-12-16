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
 * The real ClipboardManager on Linux, with Electron's clipboard faked and
 * xdotool's presence set. `session` is the session's environment.
 */
function linuxSession(session: Record<string, string>, hasXdotool = true) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "pt-x11-route-"));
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
  const app = { getPath: () => userData, commandLine: { getSwitchValue: () => "" } };
  const module = { exports: undefined as any };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    module,
    __dirname: path.dirname(filename),
    setTimeout,
    clearTimeout,
    console,
    process: { platform: "linux", env: session },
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
  vi.spyOn(manager, "commandExists").mockImplementation(
    (cmd: string) => hasXdotool && cmd === "xdotool"
  );
  const oldRouting = vi.spyOn(manager, "pasteLinux").mockResolvedValue(undefined);
  return { manager, selections, oldRouting };
}

const XORG = { XDG_SESSION_TYPE: "x11", XDG_CURRENT_DESKTOP: "ubuntu:GNOME", DISPLAY: ":0" };

describe("ClipboardManager on X11", () => {
  test("pastes with Shift+Insert from both selections, then gives both back", async () => {
    vi.useFakeTimers();
    const { manager, selections, oldRouting } = linuxSession(XORG);
    const x11Paste = manager.getX11Paste();
    const keys: string[][] = [];
    x11Paste.wait = async () => {};
    x11Paste.run = async (args: string[]) => {
      if (args[0] === "getactivewindow") return { code: 0, stdout: "4242\n", stderr: "" };
      keys.push(args);
      // The target reads the selections when the keys arrive.
      expect(selections).toEqual({ clipboard: "dictated", primary: "dictated" });
      return { code: 0, stdout: "", stderr: "" };
    };
    expect(await manager.pasteText("dictated")).toMatchObject({
      delivered: true,
      dispatched: true,
      method: "xdotool-shift-insert",
    });
    expect(keys).toEqual([
      ["windowactivate", "--sync", "4242", "key", "--clearmodifiers", "shift+Insert"],
    ]);
    expect(oldRouting).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(selections).toEqual({ clipboard: "dictated", primary: "dictated" });
    await vi.advanceTimersByTimeAsync(500);
    expect(selections).toEqual({ clipboard: "before", primary: "selected before" });
  });

  test("keeps the old routing without xdotool, which names the tool to install", async () => {
    const { manager, oldRouting } = linuxSession(XORG, false);
    expect(manager.getX11Paste()).toBeNull();
    await manager.pasteText("dictated");
    expect(oldRouting).toHaveBeenCalledTimes(1);
  });

  test("keeps the old routing on a Wayland desktop other than GNOME", async () => {
    const { manager, oldRouting } = linuxSession({
      XDG_SESSION_TYPE: "wayland",
      XDG_CURRENT_DESKTOP: "KDE",
      WAYLAND_DISPLAY: "wayland-0",
      DISPLAY: ":0",
    });
    expect(manager.getX11Paste()).toBeNull();
    await manager.pasteText("dictated");
    expect(oldRouting).toHaveBeenCalledTimes(1);
  });
});

import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const GnomeShortcutManager = require("../../../src/helpers/gnomeShortcut");

const LIST = ["get", "org.gnome.settings-daemon.plugins.media-keys", "custom-keybindings"];
const OURS = "/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/PrivateTranscribe/";
const USERS = "/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/custom0/";

/** A gsettings stand-in that holds the list and records every write. */
function fakeGsettings({ list = `['${USERS}']`, failRead = false } = {}) {
  const writes: string[][] = [];
  let current = list;
  const run = vi.fn((args: string[]) => {
    if (args.join(" ") === LIST.join(" ")) {
      if (failRead) throw new Error("gsettings: cannot connect to dconf");
      return `${current}\n`;
    }
    writes.push(args);
    if (args[0] === "set" && args[2] === "custom-keybindings") current = args[3];
    return "";
  });
  return { run, writes, list: () => current };
}

describe("GNOME's custom shortcut list", () => {
  beforeEach(() => vi.stubEnv("XDG_CURRENT_DESKTOP", "ubuntu:GNOME"));
  afterEach(() => vi.unstubAllEnvs());

  it("adds ours beside the user's own shortcuts", async () => {
    const gsettings = fakeGsettings();
    const manager = new GnomeShortcutManager({ run: gsettings.run });
    expect(await manager.registerKeybinding("<Control>space")).toBe(true);
    expect(gsettings.list()).toBe(`['${USERS}', '${OURS}']`);
  });

  it("writes no list when it can't read the current one", async () => {
    const gsettings = fakeGsettings({ failRead: true });
    const manager = new GnomeShortcutManager({ run: gsettings.run });

    expect(await manager.registerKeybinding("<Control>space")).toBe(false);
    manager.isRegistered = true;
    expect(await manager.unregisterKeybinding()).toBe(false);
    expect(gsettings.writes.filter((args) => args[2] === "custom-keybindings")).toEqual([]);
    expect(manager.isRegistered).toBe(true);
  });

  it("writes no list when gsettings answers something that isn't one", async () => {
    const gsettings = fakeGsettings({ list: "No such schema" });
    const manager = new GnomeShortcutManager({ run: gsettings.run });
    expect(await manager.unregisterKeybinding()).toBe(false);
    expect(gsettings.writes).toEqual([]);
  });

  it("takes only its own entry out and leaves the list alone when ours isn't in it", async () => {
    const gsettings = fakeGsettings({ list: `['${USERS}', '${OURS}']` });
    const manager = new GnomeShortcutManager({ run: gsettings.run });
    expect(await manager.unregisterKeybinding()).toBe(true);
    expect(gsettings.list()).toBe(`['${USERS}']`);

    const listWrites = () => gsettings.writes.filter((args) => args[2] === "custom-keybindings");
    const before = listWrites().length;
    expect(await manager.unregisterKeybinding()).toBe(true);
    expect(listWrites().length).toBe(before);
    expect(gsettings.list()).toBe(`['${USERS}']`);
  });

  it("reads GNOME's empty list", async () => {
    const gsettings = fakeGsettings({ list: "@as []" });
    const manager = new GnomeShortcutManager({ run: gsettings.run });
    expect(manager.getExistingKeybindings()).toEqual([]);
    expect(await manager.registerKeybinding("<Control>space")).toBe(true);
    expect(gsettings.list()).toBe(`['${OURS}']`);
  });

  it("never drops a modifier, which would bind a shorter key than the user chose", () => {
    const convert = GnomeShortcutManager.convertToGnomeFormat;
    expect(convert("CmdOrCtrl+Alt+K")).toBe("<Control><Alt>k");
    expect(convert("CommandOrControl+Shift+Space")).toBe("<Control><Shift>space");
    expect(convert("Super+K")).toBe("<Super>k");
    expect(convert("AltGr+Ctrl+K")).toBe("");
    expect(GnomeShortcutManager.isValidShortcut(convert("AltGr+Ctrl+K"))).toBe(false);
  });

  it("binds Read Aloud's Linux playback keys, Ctrl+Alt+Comma and Period", () => {
    for (const [accelerator, gnome] of [
      ["Ctrl+Alt+,", "<Control><Alt>comma"],
      ["Ctrl+Alt+.", "<Control><Alt>period"],
    ]) {
      expect(GnomeShortcutManager.convertToGnomeFormat(accelerator)).toBe(gnome);
      expect(GnomeShortcutManager.isValidShortcut(gnome)).toBe(true);
    }
  });
});

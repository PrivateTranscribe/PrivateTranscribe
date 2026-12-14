import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  GnomeShortcutRegistry,
  canonicalBinding,
  findGnomeKeyOwner,
  keyIdFor,
  PATH_PREFIX,
} = require("../../../src/helpers/gnomeShortcutRegistry");

const LIST_KEY = "org.gnome.settings-daemon.plugins.media-keys custom-keybindings";

// A stand-in for gsettings: one list of custom shortcuts and their keys.
function fakeGsettings(initialList: string[] = []) {
  let list = [...initialList];
  const values = new Map<string, string>();
  const run = (args: string[]) => {
    const [verb, schema, key, value] = args;
    if (verb === "get" && `${schema} ${key}` === LIST_KEY) {
      return list.length ? `['${list.join("', '")}']` : "@as []";
    }
    if (verb === "set" && `${schema} ${key}` === LIST_KEY) {
      list = value === "[]" ? [] : value.slice(2, -2).split("', '");
      return "";
    }
    if (verb === "set") {
      values.set(`${schema} ${key}`, value);
      return "";
    }
    if (verb === "reset-recursively") {
      for (const name of [...values.keys()]) if (name.startsWith(schema)) values.delete(name);
      return "";
    }
    throw new Error(`unexpected gsettings ${args.join(" ")}`);
  };
  return { run, list: () => list, values };
}

const silent = { log() {}, warn() {} };
const pathFor = (accelerator: string) => `${PATH_PREFIX}${keyIdFor(accelerator)}/`;
const schemaFor = (accelerator: string) =>
  `org.gnome.settings-daemon.plugins.media-keys.custom-keybinding:${pathFor(accelerator)}`;

describe("GnomeShortcutRegistry", () => {
  it("binds a key as a custom shortcut that sends its id to the app", () => {
    const gsettings = fakeGsettings(["/other/app/"]);
    const registry = new GnomeShortcutRegistry({ run: gsettings.run, logger: silent });

    expect(registry.register("Ctrl+Alt+R", () => undefined)).toBe(true);
    expect(gsettings.list()).toEqual(["/other/app/", pathFor("Ctrl+Alt+R")]);
    expect(gsettings.values.get(`${schemaFor("Ctrl+Alt+R")} binding`)).toBe("<Control><Alt>r");
    expect(gsettings.values.get(`${schemaFor("Ctrl+Alt+R")} command`)).toBe(
      "dbus-send --session --type=method_call --dest=com.PrivateTranscribe.App " +
        "/com/PrivateTranscribe/App com.PrivateTranscribe.App.Press string:ctrl-alt-r"
    );
    expect(registry.isRegistered("Ctrl+Alt+R")).toBe(true);
  });

  it("runs the key's handler when its press arrives over D-Bus", () => {
    const registry = new GnomeShortcutRegistry({ run: fakeGsettings().run, logger: silent });
    const pressed: string[] = [];
    registry.register("Ctrl+Alt+Space", () => pressed.push("toggle"));
    registry.register("Ctrl+Alt+Left", () => pressed.push("back"));

    expect(registry.dispatch("ctrl-alt-left")).toBe(true);
    expect(registry.dispatch("ctrl-alt-space")).toBe(true);
    expect(registry.dispatch("ctrl-alt-q")).toBe(false);
    expect(pressed).toEqual(["back", "toggle"]);
  });

  it("keeps a throwing handler from reaching D-Bus", () => {
    const registry = new GnomeShortcutRegistry({ run: fakeGsettings().run, logger: silent });
    registry.register("Ctrl+Alt+R", () => {
      throw new Error("boom");
    });
    expect(registry.dispatch("ctrl-alt-r")).toBe(true);
  });

  it("refuses a key twice, as globalShortcut does", () => {
    const registry = new GnomeShortcutRegistry({ run: fakeGsettings().run, logger: silent });
    expect(registry.register("Ctrl+Alt+R", () => undefined)).toBe(true);
    expect(registry.register("Ctrl+Alt+R", () => undefined)).toBe(false);
  });

  it("refuses a key GNOME can't bind", () => {
    const gsettings = fakeGsettings();
    const registry = new GnomeShortcutRegistry({ run: gsettings.run, logger: silent });
    expect(registry.register("Ctrl+Alt+MediaPlayPause", () => undefined)).toBe(false);
    expect(gsettings.list()).toEqual([]);
  });

  it("removes only its own shortcut on unregister", () => {
    const gsettings = fakeGsettings(["/other/app/"]);
    const registry = new GnomeShortcutRegistry({ run: gsettings.run, logger: silent });
    registry.register("Ctrl+Alt+R", () => undefined);
    registry.register("Ctrl+Alt+Left", () => undefined);

    registry.unregister("Ctrl+Alt+R");
    expect(gsettings.list()).toEqual(["/other/app/", pathFor("Ctrl+Alt+Left")]);
    expect(gsettings.values.has(`${schemaFor("Ctrl+Alt+R")} binding`)).toBe(false);
    expect(registry.isRegistered("Ctrl+Alt+R")).toBe(false);

    registry.unregisterAll();
    expect(gsettings.list()).toEqual(["/other/app/"]);
  });

  it("clears shortcuts a crashed run left behind, before its first bind", () => {
    const leftover = `${PATH_PREFIX}ctrl-alt-p/`;
    const gsettings = fakeGsettings(["/other/app/", leftover]);
    const registry = new GnomeShortcutRegistry({ run: gsettings.run, logger: silent });

    registry.register("Ctrl+Alt+R", () => undefined);
    expect(gsettings.list()).toEqual(["/other/app/", pathFor("Ctrl+Alt+R")]);
  });
});

describe("key ids", () => {
  it("keeps punctuation keys apart, within what the D-Bus Press method accepts", () => {
    const ids = ["Ctrl+.", "Ctrl+/", "Ctrl+=", "Ctrl+;", "Ctrl+[", "Ctrl++", "Ctrl+Alt+R"].map(
      keyIdFor
    );
    expect(ids).toEqual([
      "ctrl-period",
      "ctrl-slash",
      "ctrl-equal",
      "ctrl-semicolon",
      "ctrl-bracketleft",
      "ctrl-plus",
      "ctrl-alt-r",
    ]);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9-]{1,48}$/);
  });
});

describe("what GNOME already runs on a key", () => {
  const CUSTOM = "org.gnome.settings-daemon.plugins.media-keys.custom-keybinding";
  const OTHER = "/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/custom0/";
  const OURS = `${PATH_PREFIX}ctrl-alt-j/`;
  const run = (args: string[]) => {
    const [verb, schema, key] = args;
    if (verb === "list-recursively" && schema === "org.gnome.desktop.wm.keybindings") {
      return [
        "org.gnome.desktop.wm.keybindings switch-to-workspace-down ['<Control><Alt>Down']",
        "org.gnome.desktop.wm.keybindings minimize ['<Super>h']",
        "org.gnome.desktop.wm.keybindings show-desktop @as []",
      ].join("\n");
    }
    if (verb === "list-recursively" && schema === "org.gnome.mutter.wayland.keybindings") {
      throw new Error("No such schema");
    }
    if (verb === "list-recursively") return "";
    if (verb === "get" && key === "custom-keybindings") return `['${OTHER}', '${OURS}']`;
    if (verb === "get" && schema === `${CUSTOM}:${OTHER}` && key === "binding") {
      return "'<Primary><Shift>t'";
    }
    if (verb === "get" && schema === `${CUSTOM}:${OTHER}` && key === "name") return "'Terminal'";
    if (verb === "get" && schema === `${CUSTOM}:${OURS}` && key === "binding") {
      return "'<Control><Alt>j'";
    }
    return "";
  };

  it("matches a key whatever the modifier order or spelling", () => {
    expect(canonicalBinding("<Primary><Alt>D")).toBe(canonicalBinding("<Alt><Control>d"));
  });

  it("names a GNOME setting that uses the key", () => {
    expect(findGnomeKeyOwner("Control+Alt+Down", { run })).toBe("switch to workspace down");
    expect(findGnomeKeyOwner("Super+H", { run })).toBe("minimize");
  });

  it("names another custom shortcut on the key", () => {
    expect(findGnomeKeyOwner("CommandOrControl+Shift+T", { run })).toBe(
      'the custom shortcut "Terminal"'
    );
  });

  it("ignores the app's own shortcuts and free keys", () => {
    expect(findGnomeKeyOwner("Control+Alt+J", { run })).toBeNull();
    expect(findGnomeKeyOwner("Control+Alt+K", { run })).toBeNull();
  });

  it("moves its keys to Electron's own shortcuts when the app's D-Bus service is down", () => {
    const gsettings = fakeGsettings(["/other/app/"]);
    const registry = new GnomeShortcutRegistry({ run: gsettings.run, logger: silent });
    const pressed: string[] = [];
    registry.register("Ctrl+Alt+R", () => pressed.push("read"));

    const electron = new Map<string, () => void>();
    const globalShortcut = {
      register: (accelerator: string, callback: () => void) => {
        electron.set(accelerator, callback);
        return true;
      },
      unregister: (accelerator: string) => void electron.delete(accelerator),
      isRegistered: (accelerator: string) => electron.has(accelerator),
    };
    registry.fallBackTo(globalShortcut);

    // No custom shortcut is left that runs a dbus-send nobody answers.
    expect(gsettings.list()).toEqual(["/other/app/"]);
    expect(registry.isRegistered("Ctrl+Alt+R")).toBe(true);
    electron.get("Ctrl+Alt+R")!();
    expect(pressed).toEqual(["read"]);

    expect(registry.register("Ctrl+Alt+Right", () => undefined)).toBe(true);
    expect(gsettings.list()).toEqual(["/other/app/"]);
    registry.unregister("Ctrl+Alt+Right");
    expect(electron.has("Ctrl+Alt+Right")).toBe(false);

    // Only its own keys go: the dictation key is Electron's too.
    electron.set("Control+Space", () => undefined);
    registry.unregisterAll();
    expect([...electron.keys()]).toEqual(["Control+Space"]);
  });
});

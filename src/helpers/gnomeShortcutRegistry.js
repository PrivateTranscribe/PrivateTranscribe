/**
 * App keys other than dictation on GNOME Wayland, bound as GNOME custom
 * shortcuts that call the app over D-Bus.
 *
 * On GNOME Wayland the app runs under XWayland, where Electron's
 * globalShortcut only fires while one of the app's own windows has focus
 * (checked on Ubuntu 26.04). GNOME's shortcuts portal could bind them, but
 * GNOME keeps one approved list per app, so every key added later would ask
 * the user again for all of them. A custom shortcut needs no approval, takes
 * any key, and a press is all Read Aloud and its playback keys need.
 *
 * This has globalShortcut's register, unregister, isRegistered and
 * unregisterAll, so ReadAloudHotkey and ReadAloudPlaybackKeys take it in its
 * place. Each key gets its own custom-keybinding path, whose command sends the
 * key's id to the app's D-Bus service (gnomeShortcut.js), which hands it to
 * dispatch().
 */

const { execFileSync } = require("child_process");
const debugLogger = require("./debugLogger");
const GnomeShortcutManager = require("./gnomeShortcut");

const MEDIA_KEYS_SCHEMA = "org.gnome.settings-daemon.plugins.media-keys";
const KEYBINDING_SCHEMA = "org.gnome.settings-daemon.plugins.media-keys.custom-keybinding";
const PATH_ROOT = "/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/";
const PATH_PREFIX = `${PATH_ROOT}PrivateTranscribe-key-`;

function runGsettings(args) {
  return execFileSync("gsettings", args, { encoding: "utf-8", stdio: "pipe" });
}

// A key that is punctuation gets its name, so "Ctrl+." and "Ctrl+/" stay two
// entries. Anything else outside [a-z0-9] becomes its char code.
const KEY_NAMES = {
  ".": "period",
  ",": "comma",
  "/": "slash",
  "\\": "backslash",
  ";": "semicolon",
  "'": "quote",
  "`": "grave",
  "-": "minus",
  "=": "equal",
  "+": "plus",
  "[": "bracketleft",
  "]": "bracketright",
};

/** "Ctrl+Alt+R" -> "ctrl-alt-r", "Ctrl+." -> "ctrl-period". */
function keyIdFor(accelerator) {
  const text = String(accelerator || "");
  // "Ctrl++" ends in the plus key itself.
  const parts = text.endsWith("++") ? [...text.slice(0, -2).split("+"), "+"] : text.split("+");
  return parts
    .map((part) =>
      (KEY_NAMES[part] ?? part)
        .toLowerCase()
        .replace(/[^a-z0-9]/g, (char) => `u${char.charCodeAt(0).toString(16)}`)
    )
    .filter(Boolean)
    .join("-");
}

function parseList(output) {
  const match = String(output || "").match(/\[([^\]]*)\]/);
  if (!match || !match[1].trim()) return [];
  return match[1]
    .split(",")
    .map((item) => item.trim().replace(/'/g, ""))
    .filter(Boolean);
}

class GnomeShortcutRegistry {
  /**
   * @param {object} [options]
   * @param {(args: string[]) => string} [options.run] runs gsettings
   * @param {{log: Function, warn: Function}} [options.logger]
   */
  constructor({
    run = runGsettings,
    logger = debugLogger,
    serviceName = "com.PrivateTranscribe.App",
    objectPath = "/com/PrivateTranscribe/App",
  } = {}) {
    this.run = run;
    this.logger = logger;
    this.serviceName = serviceName;
    this.objectPath = objectPath;
    /** key id -> { accelerator, callback } */
    this.keys = new Map();
    this.cleaned = false;
    /** Electron's globalShortcut, once the app's D-Bus service has failed. */
    this.fallback = null;
    this.fallbackKeys = new Set();
  }

  /**
   * Move every key to Electron's own shortcuts, and register later ones there.
   * Under XWayland those fire only while the app has focus, which beats a
   * custom shortcut that reaches no running service.
   */
  fallBackTo(shortcuts) {
    if (this.fallback) return;
    const moving = [...this.keys.values()];
    this.unregisterAll();
    this.fallback = shortcuts;
    for (const { accelerator, callback } of moving) this.register(accelerator, callback);
  }

  register(accelerator, callback) {
    if (this.fallback) {
      const ok = this.fallback.register(accelerator, callback);
      if (ok) this.fallbackKeys.add(accelerator);
      return ok;
    }
    const shortcut = GnomeShortcutManager.convertToGnomeFormat(accelerator);
    const id = keyIdFor(accelerator);
    if (!id || !GnomeShortcutManager.isValidShortcut(shortcut)) {
      this.logger.warn(`[GnomeShortcuts] GNOME can't bind "${accelerator}"`);
      return false;
    }
    this._removeLeftovers();
    if (this.keys.has(id)) return false;

    const path = `${PATH_PREFIX}${id}/`;
    const command =
      `dbus-send --session --type=method_call --dest=${this.serviceName} ` +
      `${this.objectPath} ${this.serviceName}.Press string:${id}`;
    try {
      this.run(["set", `${KEYBINDING_SCHEMA}:${path}`, "name", `PrivateTranscribe ${accelerator}`]);
      this.run(["set", `${KEYBINDING_SCHEMA}:${path}`, "command", command]);
      this.run(["set", `${KEYBINDING_SCHEMA}:${path}`, "binding", shortcut]);
      const list = this._readList();
      if (!list.includes(path)) this._writeList([...list, path]);
    } catch (err) {
      this.logger.warn(`[GnomeShortcuts] Could not bind "${accelerator}":`, err.message);
      return false;
    }
    this.keys.set(id, { accelerator, callback });
    this.logger.log(`[GnomeShortcuts] Bound "${accelerator}" as a GNOME custom shortcut`);
    return true;
  }

  unregister(accelerator) {
    if (this.fallback) {
      if (this.fallbackKeys.delete(accelerator)) this.fallback.unregister(accelerator);
      return;
    }
    const id = keyIdFor(accelerator);
    if (!this.keys.delete(id)) return;
    this._removePaths([`${PATH_PREFIX}${id}/`]);
  }

  isRegistered(accelerator) {
    if (this.fallback) return this.fallback.isRegistered(accelerator);
    return this.keys.has(keyIdFor(accelerator));
  }

  unregisterAll() {
    if (this.fallback) {
      for (const accelerator of this.fallbackKeys) this.fallback.unregister(accelerator);
      this.fallbackKeys.clear();
      return;
    }
    const paths = [...this.keys.keys()].map((id) => `${PATH_PREFIX}${id}/`);
    this.keys.clear();
    this._removePaths(paths);
  }

  /** A press arrived over D-Bus. */
  dispatch(id) {
    const entry = this.keys.get(id);
    if (!entry) return false;
    try {
      entry.callback();
    } catch (err) {
      this.logger.warn(`[GnomeShortcuts] Handler for "${entry.accelerator}" failed:`, err.message);
    }
    return true;
  }

  // A crash leaves custom shortcuts behind that call a service nobody runs,
  // and hold their keys. The first bind of a run clears them.
  _removeLeftovers() {
    if (this.cleaned) return;
    this.cleaned = true;
    try {
      const leftovers = this._readList().filter((path) => path.startsWith(PATH_PREFIX));
      if (leftovers.length) this._removePaths(leftovers);
    } catch (err) {
      this.logger.warn("[GnomeShortcuts] Could not read GNOME's custom shortcuts:", err.message);
    }
  }

  _removePaths(paths) {
    if (!paths.length) return;
    try {
      const remove = new Set(paths);
      this._writeList(this._readList().filter((path) => !remove.has(path)));
      for (const path of paths) {
        this.run(["reset-recursively", `${KEYBINDING_SCHEMA}:${path}`]);
      }
    } catch (err) {
      this.logger.warn("[GnomeShortcuts] Could not remove a custom shortcut:", err.message);
    }
  }

  _readList() {
    return parseList(this.run(["get", MEDIA_KEYS_SCHEMA, "custom-keybindings"]));
  }

  _writeList(list) {
    const value = list.length ? `['${list.join("', '")}']` : "[]";
    this.run(["set", MEDIA_KEYS_SCHEMA, "custom-keybindings", value]);
  }
}

// GNOME's own key settings. A key bound here or in another custom shortcut
// runs that binding, and the app's shortcut never fires.
const KEYBINDING_SCHEMAS = [
  "org.gnome.desktop.wm.keybindings",
  "org.gnome.shell.keybindings",
  "org.gnome.mutter.keybindings",
  "org.gnome.mutter.wayland.keybindings",
  MEDIA_KEYS_SCHEMA,
];

/** "<Primary><Alt>D" and "<Alt><Control>d" -> "alt+control+d". */
function canonicalBinding(binding) {
  const modifiers = new Set();
  const key = String(binding || "")
    .replace(/<(\w+)>/g, (_match, name) => {
      const lower = name.toLowerCase();
      modifiers.add(lower === "primary" || lower === "ctrl" ? "control" : lower);
      return "";
    })
    .trim()
    .toLowerCase();
  if (!key) return "";
  return [...[...modifiers].sort(), key].join("+");
}

/** The bindings in one gsettings value: 'a', ['a', 'b'] or @as []. */
function bindingsIn(value) {
  return [...String(value || "").matchAll(/'([^']*)'/g)].map((m) => m[1]).filter(Boolean);
}

/**
 * Every key GNOME already runs something on: canonical binding -> a name a
 * person reads. The app's own custom shortcuts don't count. About a dozen
 * gsettings calls, so callers cache the result.
 */
function readGnomeKeyOwners({ run = runGsettings } = {}) {
  const owners = new Map();
  const add = (binding, name) => {
    const key = canonicalBinding(binding);
    if (key && !owners.has(key)) owners.set(key, name);
  };
  for (const schema of KEYBINDING_SCHEMAS) {
    let output = "";
    try {
      output = run(["list-recursively", schema]);
    } catch {
      continue; // This GNOME has no such schema.
    }
    for (const line of output.split("\n")) {
      const [, key, value] = line.match(/^\S+\s+(\S+)\s+(.*)$/) || [];
      if (!key || key === "custom-keybindings") continue;
      for (const binding of bindingsIn(value)) add(binding, key.replace(/-/g, " "));
    }
  }
  try {
    const paths = parseList(run(["get", MEDIA_KEYS_SCHEMA, "custom-keybindings"]));
    for (const path of paths) {
      if (path.includes("/PrivateTranscribe")) continue;
      const binding = bindingsIn(run(["get", `${KEYBINDING_SCHEMA}:${path}`, "binding"]))[0];
      if (!binding) continue;
      const name = bindingsIn(run(["get", `${KEYBINDING_SCHEMA}:${path}`, "name"]))[0];
      add(binding, name ? `the custom shortcut "${name}"` : "a custom shortcut");
    }
  } catch {
    // No custom shortcuts to compare.
  }
  return owners;
}

/** What GNOME already runs on this key, as a name a person reads, or null. */
function findGnomeKeyOwner(accelerator, { owners, run } = {}) {
  const wanted = canonicalBinding(GnomeShortcutManager.convertToGnomeFormat(accelerator));
  if (!wanted) return null;
  return (owners ?? readGnomeKeyOwners({ run })).get(wanted) ?? null;
}

let shared = null;

/** The one registry the app's D-Bus service and the key owners share. */
function getGnomeShortcutRegistry() {
  shared ??= new GnomeShortcutRegistry();
  return shared;
}

/** GNOME on Wayland, where these keys need GNOME's custom shortcuts. */
function usesGnomeShortcuts() {
  return (
    process.platform === "linux" &&
    GnomeShortcutManager.isWayland() &&
    GnomeShortcutManager.isGnome()
  );
}

module.exports = {
  findGnomeKeyOwner,
  readGnomeKeyOwners,
  canonicalBinding,
  GnomeShortcutRegistry,
  getGnomeShortcutRegistry,
  usesGnomeShortcuts,
  keyIdFor,
  PATH_PREFIX,
};

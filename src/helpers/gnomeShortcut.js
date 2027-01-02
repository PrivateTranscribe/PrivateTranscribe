const { execFileSync } = require("child_process");
const debugLogger = require("./debugLogger");

const DBUS_SERVICE_NAME = "com.PrivateTranscribe.App";
const DBUS_OBJECT_PATH = "/com/PrivateTranscribe/App";
const DBUS_INTERFACE = "com.PrivateTranscribe.App";

const KEYBINDING_PATH =
  "/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/PrivateTranscribe/";
const KEYBINDING_SCHEMA = "org.gnome.settings-daemon.plugins.media-keys.custom-keybinding";

// Valid pattern for GNOME shortcut format (e.g., "<Alt>r", "<Control><Shift>space")
// Supports: letters/digits, function keys (F1-F24), navigation, and special keys
const VALID_SHORTCUT_PATTERN =
  /^(<(Control|Alt|Shift|Super)>)*(F([1-9]|1[0-9]|2[0-4])|[a-z0-9]|space|escape|tab|backspace|grave|pause|scroll_lock|insert|delete|home|end|page_up|page_down|up|down|left|right|return|print|comma|period)$/i;

// Map Electron modifier names to GNOME's
const ELECTRON_TO_GNOME_MODIFIER_MAP = {
  commandorcontrol: "<Control>",
  cmdorctrl: "<Control>",
  control: "<Control>",
  ctrl: "<Control>",
  alt: "<Alt>",
  option: "<Alt>",
  shift: "<Shift>",
  super: "<Super>",
  meta: "<Super>",
  win: "<Super>",
};

// Map Electron key names to GNOME keysym names
const ELECTRON_TO_GNOME_KEY_MAP = {
  pageup: "page_up",
  pagedown: "page_down",
  scrolllock: "scroll_lock",
  printscreen: "print",
  enter: "return",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
  // Read Aloud's Linux playback keys are Ctrl+Alt+Comma and Period.
  ",": "comma",
  ".": "period",
};

// DBUS_REQUEST_NAME_REPLY_PRIMARY_OWNER and _ALREADY_OWNER.
const NAME_OWNED_REPLIES = new Set([1, 4]);
const NAME_REQUEST_TIMEOUT_MS = 5000;

// Loaded only here, on Linux, so the Windows start path never loads it. This
// used to require dbus-next, which was never a dependency, so the service never
// started and the GNOME shortcut's dbus-send reached nothing (#195).
function getDBus() {
  try {
    return require("@homebridge/dbus-native");
  } catch (err) {
    debugLogger.log("[GnomeShortcut] Failed to load dbus-native:", err.message);
    return null;
  }
}

function runGsettings(args) {
  return execFileSync("gsettings", args, { encoding: "utf-8", stdio: "pipe" });
}

class GnomeShortcutManager {
  /**
   * @param {object} [options]
   * @param {(args: string[]) => string} [options.run] runs gsettings
   */
  constructor({ run = runGsettings } = {}) {
    this.run = run;
    this.bus = null;
    this.callback = null;
    /** Gets the id a custom shortcut from gnomeShortcutRegistry.js sends. */
    this.onPress = null;
    this.isRegistered = false;
  }

  static isGnome() {
    const desktop = process.env.XDG_CURRENT_DESKTOP || "";
    return (
      desktop.toLowerCase().includes("gnome") ||
      desktop.toLowerCase().includes("ubuntu") ||
      desktop.toLowerCase().includes("unity")
    );
  }

  static isWayland() {
    return process.env.XDG_SESSION_TYPE === "wayland";
  }

  async initDBusService(callback, { loadDbus = getDBus } = {}) {
    this.callback = callback;

    const dbusModule = loadDbus();
    if (!dbusModule) {
      return false;
    }

    let bus = null;
    try {
      bus = dbusModule.sessionBus();
      bus.connection.on("error", (err) => {
        debugLogger.log("[GnomeShortcut] D-Bus connection error:", err.message);
      });
      const reply = await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("D-Bus name request timed out")),
          NAME_REQUEST_TIMEOUT_MS
        );
        timer.unref?.();
        bus.requestName(DBUS_SERVICE_NAME, 0, (err, result) => {
          clearTimeout(timer);
          if (err) reject(err);
          else resolve(result);
        });
      });
      if (!NAME_OWNED_REPLIES.has(reply)) {
        throw new Error(`D-Bus name request returned ${reply}`);
      }

      bus.exportInterface(
        {
          Toggle: () => {
            this.callback?.();
          },
          // Triggers only: the one argument is the id of a key the app bound
          // itself (gnomeShortcutRegistry), never text, a path or a command.
          // Anything else is ignored.
          Press: (keyId) => {
            if (typeof keyId !== "string" || !/^[a-z0-9-]{1,48}$/.test(keyId)) return;
            this.onPress?.(keyId);
          },
        },
        DBUS_OBJECT_PATH,
        { name: DBUS_INTERFACE, methods: { Toggle: ["", ""], Press: ["s", ""] } }
      );

      this.bus = bus;
      debugLogger.log("[GnomeShortcut] D-Bus service initialized successfully");
      return true;
    } catch (err) {
      debugLogger.log("[GnomeShortcut] Failed to initialize D-Bus service:", err.message);
      try {
        bus?.connection.end();
      } catch {}
      this.bus = null;
      return false;
    }
  }

  static isValidShortcut(shortcut) {
    if (!shortcut || typeof shortcut !== "string") {
      return false;
    }
    return VALID_SHORTCUT_PATTERN.test(shortcut);
  }

  async registerKeybinding(shortcut = "<Alt>r") {
    if (!GnomeShortcutManager.isGnome()) {
      debugLogger.log("[GnomeShortcut] Not running on GNOME, skipping registration");
      return false;
    }

    if (!GnomeShortcutManager.isValidShortcut(shortcut)) {
      debugLogger.log(`[GnomeShortcut] Invalid shortcut format: "${shortcut}"`);
      return false;
    }

    try {
      const existing = this.getExistingKeybindings();
      const alreadyRegistered = existing.includes(KEYBINDING_PATH);

      const command = `dbus-send --session --type=method_call --dest=${DBUS_SERVICE_NAME} ${DBUS_OBJECT_PATH} ${DBUS_INTERFACE}.Toggle`;

      this.run([
        "set",
        `${KEYBINDING_SCHEMA}:${KEYBINDING_PATH}`,
        "name",
        "PrivateTranscribe Toggle",
      ]);
      this.run(["set", `${KEYBINDING_SCHEMA}:${KEYBINDING_PATH}`, "binding", shortcut]);
      this.run(["set", `${KEYBINDING_SCHEMA}:${KEYBINDING_PATH}`, "command", command]);

      if (!alreadyRegistered) {
        const newBindings = [...existing, KEYBINDING_PATH];
        const bindingsStr = "['" + newBindings.join("', '") + "']";
        this.run([
          "set",
          "org.gnome.settings-daemon.plugins.media-keys",
          "custom-keybindings",
          bindingsStr,
        ]);
      }

      this.isRegistered = true;
      debugLogger.log(`[GnomeShortcut] Keybinding "${shortcut}" registered successfully`);
      return true;
    } catch (err) {
      debugLogger.log("[GnomeShortcut] Failed to register keybinding:", err.message);
      return false;
    }
  }

  async updateKeybinding(shortcut) {
    if (!this.isRegistered) {
      return this.registerKeybinding(shortcut);
    }

    if (!GnomeShortcutManager.isValidShortcut(shortcut)) {
      debugLogger.log(`[GnomeShortcut] Invalid shortcut format for update: "${shortcut}"`);
      return false;
    }

    try {
      this.run(["set", `${KEYBINDING_SCHEMA}:${KEYBINDING_PATH}`, "binding", shortcut]);
      debugLogger.log(`[GnomeShortcut] Keybinding updated to "${shortcut}"`);
      return true;
    } catch (err) {
      debugLogger.log("[GnomeShortcut] Failed to update keybinding:", err.message);
      return false;
    }
  }

  /** Whether GNOME's list holds this app's dictation entry, from any run. */
  hasKeybinding() {
    return this.getExistingKeybindings().includes(KEYBINDING_PATH);
  }

  async unregisterKeybinding() {
    try {
      const existing = this.getExistingKeybindings();
      // Only our own entry leaves the list; the user's shortcuts stay.
      if (existing.includes(KEYBINDING_PATH)) {
        const filtered = existing.filter((p) => p !== KEYBINDING_PATH);
        const bindingsStr = filtered.length ? "['" + filtered.join("', '") + "']" : "[]";
        this.run([
          "set",
          "org.gnome.settings-daemon.plugins.media-keys",
          "custom-keybindings",
          bindingsStr,
        ]);
      }

      this.run(["reset", `${KEYBINDING_SCHEMA}:${KEYBINDING_PATH}`, "name"]);
      this.run(["reset", `${KEYBINDING_SCHEMA}:${KEYBINDING_PATH}`, "binding"]);
      this.run(["reset", `${KEYBINDING_SCHEMA}:${KEYBINDING_PATH}`, "command"]);

      this.isRegistered = false;
      debugLogger.log("[GnomeShortcut] Keybinding unregistered successfully");
      return true;
    } catch (err) {
      debugLogger.log("[GnomeShortcut] Failed to unregister keybinding:", err.message);
      return false;
    }
  }

  /**
   * GNOME's list of custom shortcuts. Throws when it can't be read, so a
   * register or unregister never writes a list that has lost the user's own
   * shortcuts.
   */
  getExistingKeybindings() {
    const output = this.run([
      "get",
      "org.gnome.settings-daemon.plugins.media-keys",
      "custom-keybindings",
    ]);
    // "@as []" when empty, "['/a/', '/b/']" otherwise.
    const match = String(output).match(/\[([^\]]*)\]/);
    if (!match) throw new Error(`Unexpected custom-keybindings value: ${String(output).trim()}`);
    return match[1]
      .split(",")
      .map((s) => s.trim().replace(/'/g, ""))
      .filter(Boolean);
  }

  static convertToGnomeFormat(hotkey) {
    if (!hotkey || typeof hotkey !== "string") {
      return "";
    }

    const parts = hotkey
      .split("+")
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length === 0) {
      return "";
    }

    const key = parts.pop();
    const modifiers = parts.map((mod) => ELECTRON_TO_GNOME_MODIFIER_MAP[mod.toLowerCase()]);
    // Left out, a modifier GNOME doesn't have would bind a shorter key than the
    // one the user chose.
    if (modifiers.includes(undefined)) return "";

    let gnomeKey = key.toLowerCase();

    if (gnomeKey === "`" || gnomeKey === "backquote") {
      gnomeKey = "grave";
    }
    if (gnomeKey === " ") {
      gnomeKey = "space";
    }
    if (ELECTRON_TO_GNOME_KEY_MAP[gnomeKey]) {
      gnomeKey = ELECTRON_TO_GNOME_KEY_MAP[gnomeKey];
    }

    return modifiers.join("") + gnomeKey;
  }

  close() {
    if (this.bus) {
      try {
        this.bus.connection.end();
      } catch {}
      this.bus = null;
    }
  }
}

module.exports = GnomeShortcutManager;

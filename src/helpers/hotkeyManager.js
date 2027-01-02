const { globalShortcut } = require("electron");
const debugLogger = require("./debugLogger");
const { markLaunchStage } = require("./launchTiming");
const GnomeShortcutManager = require("./gnomeShortcut");
const { GnomeWaylandDictationKey } = require("./gnomeWaylandDictationKey");
const { getGnomeShortcutRegistry, usesGnomeShortcuts } = require("./gnomeShortcutRegistry");

// GNOME on Wayland still waits this long after the window loads before it reads
// the saved key from the page. No release builds or tests that path, so it keeps
// the delay it was written with.
const GNOME_HOTKEY_REGISTRATION_DELAY_MS = 1000;
// The dictation key a new install starts with, outside macOS.
const DEFAULT_DICTATION_HOTKEY = "CommandOrControl+Space";

// Suggested alternative hotkeys when registration fails
const SUGGESTED_HOTKEYS = {
  single: ["F8", "F9", "F10", "Pause", "ScrollLock"],
  compound: [
    "CommandOrControl+Shift+Space",
    "CommandOrControl+Shift+D",
    "Alt+Space",
    "CommandOrControl+`",
  ],
};

const isDiagFlagEnabled = (name) => {
  const raw = String(process.env[name] || "")
    .trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
};

// Keys that Electron globalShortcut cannot handle. These must be routed through
// native OS listeners (WindowsKeyManager on Windows, etc.) or rejected.
const NON_ACCELERATOR_KEYS = new Set([
  "Mouse4",
  "Mouse5",
  "XButton1",
  "XButton2",
  "½",
  "§",
  "°",
  "´",
  "`",
  "¨",
  "^",
  "~",
]);

// Modifier key names — a combo of only these cannot be registered via globalShortcut.
// On Windows, modifier-only combos (e.g. Control+Super) must go through the native
// WindowsKeyManager listener instead.
const MODIFIER_NAMES = new Set([
  "control",
  "ctrl",
  "commandorcontrol",
  "cmdorctrl",
  "alt",
  "option",
  "altgr",
  "shift",
  "super",
  "meta",
  "win",
  "command",
  "cmd",
]);

function isModifierOnlyHotkey(hotkey) {
  if (!hotkey || !hotkey.includes("+")) return false;
  return hotkey.split("+").every((part) => MODIFIER_NAMES.has(part.trim().toLowerCase()));
}

function getHotkeyBaseKey(hotkey) {
  if (!hotkey || typeof hotkey !== "string") return "";
  return hotkey.includes("+") ? hotkey.split("+").pop().trim() : hotkey.trim();
}

function isNonAcceleratorHotkey(hotkey) {
  return NON_ACCELERATOR_KEYS.has(getHotkeyBaseKey(hotkey));
}

function isWindowsNativeOnlyHotkey(hotkey) {
  return (
    isNonAcceleratorHotkey(hotkey) || isModifierOnlyHotkey(hotkey) || isMouseHotkeyValue(hotkey)
  );
}

function normalizeForWindowsListener(hotkey) {
  if (!hotkey || typeof hotkey !== "string") return hotkey;
  const parts = hotkey.split("+").map((part) => part.trim());
  const base = parts.pop();

  // On Danish/Nordic layouts the physical Backquote/OEM_3 key is often labelled
  // as `½`. The native listener is layout-agnostic and expects the physical key.
  const normalizedBase = base === "½" || base === "`" ? "Backquote" : base;
  return [...parts, normalizedBase].filter(Boolean).join("+");
}

function normalizeActivationMode(mode) {
  if (mode === "push" || mode === "tapHold") return mode;
  return "tap";
}

function shouldUseWindowsNativeListener(hotkey, _activationMode = "tap") {
  if (!hotkey || hotkey === "GLOBE") return false;
  if (isWindowsNativeOnlyHotkey(hotkey)) return true;

  // Every activation mode needs key-up detection: Tap must reject long presses,
  // Hold must reject short presses, and Both must distinguish between the two.
  // Electron globalShortcut cannot tell us when the user releases an accelerator.
  return isValidAccelerator(hotkey);
}

// Valid accelerator key names per Electron docs (partial list for validation).
// See: https://www.electronjs.org/docs/latest/api/accelerator
const VALID_ELECTRON_KEYS = new Set([
  // Modifiers
  "Command",
  "Cmd",
  "Control",
  "Ctrl",
  "CommandOrControl",
  "CmdOrCtrl",
  "Alt",
  "Option",
  "AltGr",
  "Shift",
  "Super",
  "Meta",
  "Win",
  // Special keys
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
  "F13",
  "F14",
  "F15",
  "F16",
  "F17",
  "F18",
  "F19",
  "F20",
  "F21",
  "F22",
  "F23",
  "F24",
  "Plus",
  "Space",
  "Tab",
  "Backspace",
  "Delete",
  "Insert",
  "Return",
  "Enter",
  "Up",
  "Down",
  "Left",
  "Right",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  // Escape is deliberately absent: it is the universal cancel key, so binding
  // it globally takes "get me out of here" away from every other app.
  "VolumeUp",
  "VolumeDown",
  "VolumeMute",
  "MediaNextTrack",
  "MediaPreviousTrack",
  "MediaStop",
  "MediaPlayPause",
  "PrintScreen",
  "Numlock",
  "Scrolllock",
  "Capslock",
  // Mouse buttons (Electron doesn't support these via globalShortcut, but we list them for completeness)
  "LeftButton",
  "RightButton",
  "MiddleButton",
  // Digits
  "0",
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
  // Letters
  "A",
  "B",
  "C",
  "D",
  "E",
  "F",
  "G",
  "H",
  "I",
  "J",
  "K",
  "L",
  "M",
  "N",
  "O",
  "P",
  "Q",
  "R",
  "S",
  "T",
  "U",
  "V",
  "W",
  "X",
  "Y",
  "Z",
  // Numpad
  "num0",
  "num1",
  "num2",
  "num3",
  "num4",
  "num5",
  "num6",
  "num7",
  "num8",
  "num9",
  "numadd",
  "numsub",
  "nummult",
  "numdiv",
  "numdec",
]);

function isValidAccelerator(hotkey) {
  if (!hotkey || typeof hotkey !== "string") return false;

  // Check for known non-accelerator keys first
  const baseKey = hotkey.includes("+") ? hotkey.split("+").pop().trim() : hotkey.trim();
  if (NON_ACCELERATOR_KEYS.has(baseKey)) return false;

  // Validate each part of the accelerator
  const parts = hotkey.split("+").map((p) => p.trim());
  for (const part of parts) {
    // Allow numpad keys with 'num' prefix (case-insensitive)
    if (/^num\d$/.test(part.toLowerCase())) continue;
    if (/^num(add|sub|mult|div|dec)$/.test(part.toLowerCase())) continue;
    if (!VALID_ELECTRON_KEYS.has(part)) {
      // Unknown key — likely not a valid accelerator
      return false;
    }
  }
  return true;
}

class HotkeyManager {
  constructor() {
    // Default: Ctrl+Space on Windows/Linux. It is a normal Electron accelerator,
    // so tap mode stays on globalShortcut instead of the native Windows listener.
    this.currentHotkey = process.platform === "darwin" ? "GLOBE" : "CommandOrControl+Space";
    this.isInitialized = false;
    this.isListeningMode = false;
    this.gnomeManager = null;
    this.useGnome = false;
    this.hotkeyCallback = null;
    this.activationMode = "tap";
    /** Turns the portal's key down and up into a tap or a hold (main.js). */
    this.gnomeHoldHandler = null;
    this.windowsNativeListenerActive = false;
    this.sessionHotkeyEnabled = true;
    /** The app's EnvironmentManager, which persists DICTATION_KEY. */
    this.environmentManager = null;
  }

  setEnvironmentManager(environmentManager) {
    this.environmentManager = environmentManager;
  }

  setActivationMode(mode) {
    this.activationMode = normalizeActivationMode(mode);
    this.gnomeManager?.setWantsHold?.(this.activationMode !== "tap");
    debugLogger.log(`[HotkeyManager] Activation mode set to: ${this.activationMode}`);
  }

  setGnomeHoldHandler(handler) {
    this.gnomeHoldHandler = handler;
  }

  // GNOME on Wayland, in a hold mode: the portal reports the key going down
  // and up. A key-up always goes through, so a press that started before the
  // key was paused cannot leave a hold running.
  _handleGnomeHoldKey(phase) {
    const handler = this.gnomeHoldHandler;
    if (phase === "up") {
      handler?.keyUp();
      return;
    }
    if (this.isListeningMode || !this.sessionHotkeyEnabled) return;
    if (handler) handler.keyDown();
    else this.hotkeyCallback?.();
  }

  /** Bind the GNOME Wayland key again after the activation mode changed. */
  async applyGnomeActivationMode() {
    if (!this.useGnome || !this.gnomeManager) return false;
    // Until the saved key is read, the start-up bind applies the mode itself.
    if (!this.gnomeHotkeyRead) return false;
    if (!this.sessionHotkeyEnabled || this.isListeningMode) return false;
    const gnomeHotkey = GnomeShortcutManager.convertToGnomeFormat(this.currentHotkey);
    return this.gnomeManager.updateKeybinding(gnomeHotkey);
  }

  /**
   * Bind the key again once the hotkey field has stopped listening, which took
   * the GNOME binding away. When GNOME can't bind the new key, the old one comes
   * back, or no key would start a dictation.
   */
  async bindGnomeAfterCapture(hotkey) {
    const bind = (key) =>
      this.gnomeManager.registerKeybinding(GnomeShortcutManager.convertToGnomeFormat(key));
    if (await bind(hotkey)) {
      this.currentHotkey = hotkey;
      return true;
    }
    if (this.currentHotkey && this.currentHotkey !== hotkey) await bind(this.currentHotkey);
    return false;
  }

  /** Show GNOME's hold dialog again, after a decline or from setup. */
  async askGnomeHoldAgain() {
    if (!this.useGnome || !this.gnomeManager?.askAgain) return false;
    if (!this.sessionHotkeyEnabled || this.isListeningMode) return false;
    return this.gnomeManager.askAgain();
  }

  /** Whether the GNOME Wayland key can report a hold, and does now. */
  getGnomeHoldState() {
    if (!this.useGnome || !this.gnomeManager?.getHoldState) {
      // Only GNOME on Wayland has a check to wait for, and only until
      // initializeGnomeShortcuts has ended.
      const pending =
        process.platform === "linux" &&
        GnomeShortcutManager.isWayland() &&
        GnomeShortcutManager.isGnome() &&
        !this.gnomeCheckDone;
      return { probed: !pending, available: false, active: false };
    }
    return this.gnomeManager.getHoldState();
  }

  setWindowsNativeListenerActive(active) {
    this.windowsNativeListenerActive = Boolean(active);
  }

  shouldHandleWindowsGlobalShortcut() {
    return this.activationMode === "tap" && !this.windowsNativeListenerActive;
  }

  setListeningMode(enabled) {
    this.isListeningMode = enabled;
    debugLogger.log(`[HotkeyManager] Listening mode: ${enabled ? "enabled" : "disabled"}`);
  }

  isInListeningMode() {
    return this.isListeningMode;
  }

  isSessionHotkeyEnabled() {
    return this.sessionHotkeyEnabled;
  }

  /** Test runs set this flag so they never take a key from the desktop. */
  areGlobalShortcutsDisabled() {
    return isDiagFlagEnabled("PRIVATETRANSCRIBE_DIAG_DISABLE_GLOBAL_SHORTCUT");
  }

  async setSessionHotkeyEnabled(enabled) {
    const nextEnabled = Boolean(enabled);
    if (nextEnabled === this.sessionHotkeyEnabled) {
      return { success: true };
    }

    if (!nextEnabled) {
      this.sessionHotkeyEnabled = false;
      if (this.useGnome && this.gnomeManager) {
        try {
          const success = await this.gnomeManager.unregisterKeybinding();
          if (!success) {
            this.sessionHotkeyEnabled = true;
            return { success: false, error: "Could not unregister the dictation hotkey" };
          }
        } catch (error) {
          this.sessionHotkeyEnabled = true;
          return { success: false, error: error.message };
        }
      } else if (
        this.currentHotkey &&
        this.currentHotkey !== "GLOBE" &&
        !isWindowsNativeOnlyHotkey(this.currentHotkey)
      ) {
        globalShortcut.unregister(this.currentHotkey);
      }
      debugLogger.log("[HotkeyManager] Dictation hotkey disabled for this session");
      return { success: true };
    }

    this.sessionHotkeyEnabled = true;
    let result;
    try {
      if (this.useGnome && this.gnomeManager) {
        const gnomeHotkey = GnomeShortcutManager.convertToGnomeFormat(this.currentHotkey);
        const success = await this.gnomeManager.registerKeybinding(gnomeHotkey);
        result = { success };
      } else if (this.hotkeyCallback) {
        result = this.setupShortcuts(this.currentHotkey, this.hotkeyCallback);
      } else {
        result = { success: true };
      }
    } catch (error) {
      result = { success: false, error: error.message };
    }

    if (!result.success) {
      this.sessionHotkeyEnabled = false;
      return {
        ...result,
        error: result.error || "Could not register the dictation hotkey",
      };
    }

    debugLogger.log("[HotkeyManager] Dictation hotkey enabled for this session");
    return result;
  }

  /**
   * Returns true for hotkeys that must be handled by the native WindowsKeyManager
   * rather than Electron globalShortcut. This covers:
   * - Mouse side buttons (Mouse4/Mouse5)
   * - Modifier-only combos like Control+Super (Windows key)
   */
  isNativeListenerHotkey(hotkey) {
    return isWindowsNativeOnlyHotkey(hotkey);
  }

  isMouseHotkey(hotkey) {
    return isMouseHotkeyValue(hotkey);
  }

  getFailureReason(hotkey) {
    if (globalShortcut.isRegistered(hotkey)) {
      return {
        reason: "already_registered",
        message: `"${hotkey}" is already registered by another application.`,
        suggestions: this.getSuggestions(hotkey),
      };
    }

    if (process.platform === "win32") {
      // Windows reserves certain keys
      const winReserved = ["PrintScreen", "Win", "Super"];
      if (winReserved.some((k) => hotkey.includes(k))) {
        return {
          reason: "os_reserved",
          message: `"${hotkey}" is reserved by Windows.`,
          suggestions: this.getSuggestions(hotkey),
        };
      }
    }

    if (process.platform === "linux") {
      // Linux DE's often reserve Super/Meta combinations
      if (hotkey.includes("Super") || hotkey.includes("Meta")) {
        return {
          reason: "os_reserved",
          message: `"${hotkey}" may be reserved by your desktop environment.`,
          suggestions: this.getSuggestions(hotkey),
        };
      }
    }

    return {
      reason: "registration_failed",
      message: `Could not register "${hotkey}". It may be in use by another application.`,
      suggestions: this.getSuggestions(hotkey),
    };
  }

  getSuggestions(failedHotkey) {
    const isCompound = failedHotkey.includes("+");
    const suggestions = isCompound
      ? [...SUGGESTED_HOTKEYS.compound]
      : [...SUGGESTED_HOTKEYS.single];

    return suggestions.filter((s) => s !== failedHotkey).slice(0, 3);
  }

  setupShortcuts(hotkey = "`", callback) {
    if (!callback) {
      throw new Error("Callback function is required for hotkey setup");
    }

    this.hotkeyCallback = callback;
    debugLogger.log(`[HotkeyManager] Setting up hotkey: "${hotkey}"`);
    debugLogger.log(`[HotkeyManager] Platform: ${process.platform}, Arch: ${process.arch}`);
    debugLogger.log(`[HotkeyManager] Current hotkey: "${this.currentHotkey}"`);

    if (this.areGlobalShortcutsDisabled()) {
      this.currentHotkey = hotkey;
      this.hotkeyCallback = callback;
      debugLogger.warn(`[Diagnostics] Skipping globalShortcut registration for "${hotkey}"`);
      markLaunchStage("hotkeyRegistered");
      return {
        success: true,
        hotkey,
        diagnostic: "globalShortcut registration disabled by environment flag",
      };
    }

    // Validate the hotkey before attempting registration.
    // This prevents Electron crashes on keys like "½" that it cannot parse.
    const isValid = isValidAccelerator(hotkey);
    const isWindowsNativeOnly = process.platform === "win32" && isWindowsNativeOnlyHotkey(hotkey);
    if (!isValid && !isWindowsNativeOnly && hotkey !== "GLOBE") {
      debugLogger.warn(
        `[HotkeyManager] Invalid accelerator "${hotkey}" — not a key globalShortcut can handle`
      );
      const suggestions = this.getSuggestions(hotkey);
      return {
        success: false,
        error: `"${hotkey}" is not a supported hotkey. Mouse buttons and special characters cannot be used with global shortcuts. Try: ${suggestions.join(", ")}`,
        reason: "unsupported_key",
        suggestions,
      };
    }

    if (!this.sessionHotkeyEnabled) {
      this.currentHotkey = hotkey;
      return { success: true, hotkey };
    }

    // If we're already using this hotkey AND it's actually registered, return success
    // (Skip globalShortcut check for native-listener hotkeys — they are never registered there)
    if (
      hotkey === this.currentHotkey &&
      hotkey !== "GLOBE" &&
      !isWindowsNativeOnlyHotkey(hotkey) &&
      globalShortcut.isRegistered(hotkey)
    ) {
      debugLogger.log(
        `[HotkeyManager] Hotkey "${hotkey}" is already the current hotkey and registered, no change needed`
      );
      return { success: true, hotkey };
    }

    // Unregister the previous hotkey (if it's not GLOBE, mouse, or modifier-only)
    if (
      this.currentHotkey &&
      this.currentHotkey !== "GLOBE" &&
      !isWindowsNativeOnlyHotkey(this.currentHotkey)
    ) {
      debugLogger.log(`[HotkeyManager] Unregistering previous hotkey: "${this.currentHotkey}"`);
      try {
        globalShortcut.unregister(this.currentHotkey);
      } catch (err) {
        debugLogger.warn(
          `[HotkeyManager] Unregister failed for "${this.currentHotkey}": ${err.message}`
        );
      }
    }

    try {
      if (hotkey === "GLOBE") {
        if (process.platform !== "darwin") {
          debugLogger.log("[HotkeyManager] GLOBE key rejected - not on macOS");
          return {
            success: false,
            error: "The Globe key is only available on macOS.",
          };
        }
        this.currentHotkey = hotkey;
        debugLogger.log("[HotkeyManager] GLOBE key set successfully");
        return { success: true, hotkey };
      }

      // Mouse side buttons, modifier-only combos, and locale/OEM keys are not
      // supported safely by Electron globalShortcut. On Windows, these are
      // handled by the native WindowsKeyManager listener.
      if (process.platform === "win32" && isWindowsNativeOnlyHotkey(hotkey)) {
        this.currentHotkey = hotkey;
        debugLogger.log(
          `[HotkeyManager] Native-only hotkey "${hotkey}" accepted (WindowsKeyManager handles it; globalShortcut not used)`
        );
        return {
          success: true,
          hotkey,
          message: `Hotkey updated to: ${hotkey} (via Windows native listener)`,
        };
      }

      const alreadyRegistered = globalShortcut.isRegistered(hotkey);
      debugLogger.log(`[HotkeyManager] Is "${hotkey}" already registered? ${alreadyRegistered}`);

      if (process.platform === "linux") {
        globalShortcut.unregister(hotkey);
      }

      // On Windows in push-to-talk mode, WindowsKeyManager owns dictation start/stop.
      // Wrapping the callback prevents globalShortcut from double-firing, while still
      // registering the key so other apps can't steal it.
      const effectiveCallback =
        process.platform === "win32"
          ? () => {
              // Keep globalShortcut registered as a fallback, but let the native
              // listener own gestures while it is active so one press cannot fire twice.
              if (this.shouldHandleWindowsGlobalShortcut()) {
                callback();
              }
            }
          : callback;
      const success = globalShortcut.register(hotkey, effectiveCallback);
      debugLogger.log(`[HotkeyManager] Registration result for "${hotkey}": ${success}`);

      if (success) {
        this.currentHotkey = hotkey;
        debugLogger.log(`[HotkeyManager] Hotkey "${hotkey}" registered successfully`);
        markLaunchStage("hotkeyRegistered");
        return { success: true, hotkey };
      } else {
        const failureInfo = this.getFailureReason(hotkey);
        console.error(`[HotkeyManager] Failed to register hotkey: ${hotkey}`, failureInfo);
        debugLogger.log(`[HotkeyManager] Registration failed:`, failureInfo);

        let errorMessage = failureInfo.message;
        if (failureInfo.suggestions.length > 0) {
          errorMessage += ` Try: ${failureInfo.suggestions.join(", ")}`;
        }

        return {
          success: false,
          error: errorMessage,
          reason: failureInfo.reason,
          suggestions: failureInfo.suggestions,
        };
      }
    } catch (error) {
      console.error("[HotkeyManager] Error setting up shortcuts:", error);
      debugLogger.log(`[HotkeyManager] Exception during registration:`, error.message);
      return { success: false, error: error.message };
    }
  }

  async initializeGnomeShortcuts(callback) {
    if (process.platform !== "linux" || !GnomeShortcutManager.isWayland()) {
      return false;
    }

    if (GnomeShortcutManager.isGnome()) {
      try {
        this.gnomeManager = new GnomeWaylandDictationKey({
          onKey: (phase) => this._handleGnomeHoldKey(phase),
        });
        this.gnomeManager.setWantsHold(this.activationMode !== "tap");
        // GNOME's hold window waits until the saved setup state is read: a
        // mode change can bind the key before registerGnomeHotkey runs.
        this.gnomeManager.setHoldDeferred(true);
        this.gnomeManager.setPressHandler((keyId) => getGnomeShortcutRegistry().dispatch(keyId));

        // GNOME runs the custom shortcut again on every repeat tick of a held
        // key, so the callback's repeat guard takes these presses too (#214).
        const dbusOk = await this.gnomeManager.initDBusService(() => callback({ source: "gnome" }));
        if (dbusOk) {
          this.useGnome = true;
          this.hotkeyCallback = callback;
          // The portal check can take a few timeouts on a GNOME without the
          // portal, so startup doesn't wait for it; Settings shows it pending.
          this.gnomeManager.probeHold().catch((err) => {
            debugLogger.log("[HotkeyManager] GNOME shortcuts portal check failed:", err.message);
          });
          return true;
        }
        this._fallBackFromGnomeShortcuts();
      } catch (err) {
        debugLogger.log("[HotkeyManager] GNOME shortcut init failed:", err.message);
        this.gnomeManager = null;
        this.useGnome = false;
        this._fallBackFromGnomeShortcuts();
      } finally {
        this.gnomeCheckDone = true;
      }
    }

    return false;
  }

  /**
   * Without the app's D-Bus service a GNOME custom shortcut runs a dbus-send
   * nobody answers, so Read Aloud's keys move to Electron's own shortcuts,
   * which under XWayland fire while the app has focus.
   */
  _fallBackFromGnomeShortcuts() {
    if (!usesGnomeShortcuts()) return;
    debugLogger.log("[HotkeyManager] No D-Bus service: app keys use Electron's shortcuts");
    getGnomeShortcutRegistry().fallBackTo(globalShortcut);
  }

  async initializeHotkey(mainWindow, callback) {
    if (!mainWindow || !callback) {
      throw new Error("mainWindow and callback are required");
    }

    this.mainWindow = mainWindow;
    this.hotkeyCallback = callback;

    // A test run takes no key from the desktop, so it skips GNOME's shortcuts
    // and the portal's dialog as well.
    if (
      process.platform === "linux" &&
      GnomeShortcutManager.isWayland() &&
      !this.areGlobalShortcutsDisabled()
    ) {
      const gnomeOk = await this.initializeGnomeShortcuts(callback);

      if (gnomeOk) {
        const registerGnomeHotkey = async () => {
          try {
            const savedHotkey = await mainWindow.webContents.executeJavaScript(`
              localStorage.getItem("dictationKey") || ""
            `);
            // The same default as every other platform's path and the setup
            // screens. This said Alt+R, so a new user on GNOME Wayland was
            // shown Ctrl+Space while only Alt+R worked (#195).
            const hotkey =
              savedHotkey && savedHotkey.trim() !== "" ? savedHotkey : DEFAULT_DICTATION_HOTKEY;
            const gnomeHotkey = GnomeShortcutManager.convertToGnomeFormat(hotkey);
            // GNOME's dialog waits until setup has said it is coming.
            const onboarded = await mainWindow.webContents.executeJavaScript(
              `localStorage.getItem("onboardingCompleted") === "true"`
            );
            this.gnomeManager.setHoldDeferred?.(!onboarded);
            // Read here rather than waiting for main.js, so a saved hold mode
            // binds through the portal on the first try.
            this.setActivationMode(
              await mainWindow.webContents.executeJavaScript(
                `localStorage.getItem("activationMode") || "tap"`
              )
            );

            // Known before the bind, which can wait on GNOME's window: a mode
            // change meanwhile binds this key, not the default.
            this.currentHotkey = hotkey;
            this.gnomeHotkeyRead = true;
            if (!this.sessionHotkeyEnabled) return;

            const success = await this.gnomeManager.registerKeybinding(gnomeHotkey);
            if (success) {
              debugLogger.log(`[HotkeyManager] GNOME hotkey "${hotkey}" registered successfully`);
            } else {
              debugLogger.log("[HotkeyManager] GNOME keybinding failed, falling back to X11");
              this.useGnome = false;
              this.loadSavedHotkeyOrDefault(mainWindow, callback);
            }
          } catch (err) {
            debugLogger.log(
              "[HotkeyManager] GNOME keybinding failed, falling back to X11:",
              err.message
            );
            this.useGnome = false;
            this.loadSavedHotkeyOrDefault(mainWindow, callback);
          }
        };

        setTimeout(registerGnomeHotkey, GNOME_HOTKEY_REGISTRATION_DELAY_MS);
        this.isInitialized = true;
        return;
      }
    }

    // Drop only the dictation key this manager held before, if the window was
    // recreated. unregisterAll() here also took the Read Aloud and playback
    // keys, which register earlier at startup, and nothing put them back (#193).
    if (process.platform === "linux" && this.currentHotkey && this.currentHotkey !== "GLOBE") {
      try {
        globalShortcut.unregister(this.currentHotkey);
      } catch (err) {
        debugLogger.warn(
          `[HotkeyManager] Unregister failed for "${this.currentHotkey}": ${err.message}`
        );
      }
    }

    // The caller hands over a window that has finished loading, so its
    // localStorage can be read now, and the saved key usually comes from the env
    // file without reading the page at all. Registering at once, rather than a
    // second later, lets the key answer sooner after launch, and the Windows key
    // listener starts on the key registered here.
    this.isInitialized = true;
    await this.loadSavedHotkeyOrDefault(mainWindow, callback);
  }

  async loadSavedHotkeyOrDefault(mainWindow, callback) {
    try {
      // First check file-based storage (environment variable) - more reliable
      let savedHotkey = process.env.DICTATION_KEY || "";

      // Fall back to localStorage if env var is empty
      if (!savedHotkey) {
        savedHotkey = await mainWindow.webContents.executeJavaScript(`
          localStorage.getItem("dictationKey") || ""
        `);

        // If we found a hotkey in localStorage but not in env, migrate it
        if (savedHotkey && savedHotkey.trim() !== "") {
          process.env.DICTATION_KEY = savedHotkey;
          debugLogger.log(
            `[HotkeyManager] Migrated hotkey "${savedHotkey}" from localStorage to env`
          );
        }
      }

      if (savedHotkey && savedHotkey.trim() !== "") {
        const result = this.setupShortcuts(savedHotkey, callback);
        if (result.success) {
          debugLogger.log(`[HotkeyManager] Restored saved hotkey: "${savedHotkey}"`);
          return;
        }
        debugLogger.log(`[HotkeyManager] Saved hotkey "${savedHotkey}" failed to register`);
        this.notifyHotkeyFailure(savedHotkey, result);
      }

      const defaultHotkey = process.platform === "darwin" ? "GLOBE" : DEFAULT_DICTATION_HOTKEY;

      if (defaultHotkey === "GLOBE") {
        this.currentHotkey = "GLOBE";
        debugLogger.log("[HotkeyManager] Using GLOBE key as default on macOS");
        return;
      }

      const result = this.setupShortcuts(defaultHotkey, callback);
      if (result.success) {
        debugLogger.log(
          `[HotkeyManager] Default hotkey "${defaultHotkey}" registered successfully`
        );
        return;
      }

      debugLogger.log(
        `[HotkeyManager] Default hotkey "${defaultHotkey}" failed, trying fallbacks...`
      );
      const fallbackHotkeys = ["F8", "F9", "CommandOrControl+Shift+Space"];

      for (const fallback of fallbackHotkeys) {
        const fallbackResult = this.setupShortcuts(fallback, callback);
        if (fallbackResult.success) {
          debugLogger.log(`[HotkeyManager] Fallback hotkey "${fallback}" registered successfully`);
          await this.saveHotkeyToRenderer(fallback);
          this.notifyHotkeyFallback(defaultHotkey, fallback);
          return;
        }
      }

      debugLogger.log("[HotkeyManager] All hotkey fallbacks failed");
      this.notifyHotkeyFailure(defaultHotkey, result);
    } catch (err) {
      console.error("Failed to initialize hotkey:", err);
      debugLogger.error("[HotkeyManager] Failed to initialize hotkey:", err.message);
    }
  }

  async saveHotkeyToRenderer(hotkey) {
    // Escape the hotkey string to prevent injection issues
    const escapedHotkey = hotkey.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

    // Save to environment variable for file-based persistence (more reliable)
    process.env.DICTATION_KEY = hotkey;

    // Persist to .env file for reliable startup. The app's own manager does it:
    // a second one would write keys.enc before it had read the saved keys.
    try {
      if (!this.environmentManager) throw new Error("no environment manager");
      await this.environmentManager.saveAllKeysToEnvFile();
      debugLogger.log(`[HotkeyManager] Saved hotkey "${hotkey}" to .env file`);
    } catch (err) {
      debugLogger.warn("[HotkeyManager] Failed to persist hotkey to .env file:", err.message);
    }

    // Also save to localStorage for backwards compatibility
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      try {
        await this.mainWindow.webContents.executeJavaScript(
          `localStorage.setItem("dictationKey", "${escapedHotkey}"); true;`
        );
        debugLogger.log(`[HotkeyManager] Saved hotkey "${hotkey}" to localStorage`);
        return true;
      } catch (err) {
        debugLogger.error("[HotkeyManager] Failed to save hotkey to localStorage:", err.message);
        return false;
      }
    } else {
      debugLogger.warn(
        "[HotkeyManager] Main window not available for saving hotkey to localStorage"
      );
      return false;
    }
  }

  notifyHotkeyFallback(originalHotkey, fallbackHotkey) {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("hotkey-fallback-used", {
        original: originalHotkey,
        fallback: fallbackHotkey,
        message: `The "${originalHotkey}" key was unavailable. Using "${fallbackHotkey}" instead. You can change this in Settings.`,
      });
    }
  }

  notifyHotkeyFailure(hotkey, result) {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("hotkey-registration-failed", {
        hotkey,
        error: result?.error || `Could not register "${hotkey}"`,
        suggestions: result?.suggestions || ["F8", "F9", "CommandOrControl+Shift+Space"],
      });
    }
  }

  async updateHotkey(hotkey, callback) {
    if (!callback) {
      throw new Error("Callback function is required for hotkey update");
    }

    try {
      if (!this.sessionHotkeyEnabled) {
        const result = this.setupShortcuts(hotkey, callback);
        if (!result.success) {
          return {
            success: false,
            message: result.error,
            suggestions: result.suggestions,
          };
        }
        await this.saveHotkeyToRenderer(hotkey);
        return { success: true, message: `Hotkey updated to: ${hotkey}` };
      }

      if (this.useGnome && this.gnomeManager) {
        debugLogger.log(`[HotkeyManager] Updating GNOME hotkey to "${hotkey}"`);
        const gnomeHotkey = GnomeShortcutManager.convertToGnomeFormat(hotkey);
        const success = await this.gnomeManager.updateKeybinding(gnomeHotkey);
        if (!success) {
          return {
            success: false,
            message: `Failed to update GNOME hotkey to "${hotkey}". Check the format is valid.`,
          };
        }
        this.currentHotkey = hotkey;
        const saved = await this.saveHotkeyToRenderer(hotkey);
        if (!saved) {
          debugLogger.warn(
            "[HotkeyManager] GNOME hotkey registered but failed to persist to localStorage"
          );
        }
        return {
          success: true,
          message: `Hotkey updated to: ${hotkey} (via GNOME native shortcut)`,
        };
      }

      const result = this.setupShortcuts(hotkey, callback);
      if (result.success) {
        const saved = await this.saveHotkeyToRenderer(hotkey);
        if (!saved) {
          debugLogger.warn(
            "[HotkeyManager] Hotkey registered but failed to persist to localStorage"
          );
        }
        return {
          success: true,
          message: result.message || `Hotkey updated to: ${hotkey}`,
        };
      } else {
        return {
          success: false,
          message: result.error,
          suggestions: result.suggestions,
        };
      }
    } catch (error) {
      debugLogger.error("[HotkeyManager] Failed to update hotkey:", error.message);
      return {
        success: false,
        message: `Failed to update hotkey: ${error.message}`,
      };
    }
  }

  getCurrentHotkey() {
    return this.currentHotkey;
  }

  unregisterAll() {
    if (this.gnomeManager) {
      this.gnomeManager.unregisterKeybinding().catch((err) => {
        debugLogger.warn("[HotkeyManager] Error unregistering GNOME keybinding:", err.message);
      });
      this.gnomeManager.close();
      this.gnomeManager = null;
      this.useGnome = false;
    }
    if (usesGnomeShortcuts()) getGnomeShortcutRegistry().unregisterAll();
    globalShortcut.unregisterAll();
  }

  isUsingGnome() {
    return this.useGnome;
  }

  isHotkeyRegistered(hotkey) {
    if (isWindowsNativeOnlyHotkey(hotkey)) return false;
    return globalShortcut.isRegistered(hotkey);
  }
}

function isMouseHotkeyValue(hotkey) {
  if (!hotkey) return false;
  const base = getHotkeyBaseKey(hotkey);
  return base === "Mouse4" || base === "Mouse5" || base === "XButton1" || base === "XButton2";
}

module.exports = HotkeyManager;
module.exports.isModifierOnlyHotkey = isModifierOnlyHotkey;
module.exports.isNonAcceleratorHotkey = isNonAcceleratorHotkey;
module.exports.isWindowsNativeOnlyHotkey = isWindowsNativeOnlyHotkey;
module.exports.normalizeForWindowsListener = normalizeForWindowsListener;
module.exports.normalizeActivationMode = normalizeActivationMode;
module.exports.shouldUseWindowsNativeListener = shouldUseWindowsNativeListener;

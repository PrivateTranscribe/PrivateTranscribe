/**
 * The dictation key on GNOME Wayland, in either of GNOME's two ways to bind it.
 *
 * - Tap mode uses a GNOME custom shortcut (gnomeShortcut.js). It needs no
 *   approval and takes any key, but it only reports a press.
 * - Hold modes use the GlobalShortcuts portal, which reports the key going
 *   down and up. GNOME asks the user once per shortcut id.
 *
 * Measured on Ubuntu 26.04 (GNOME Shell 50.1, xdg-desktop-portal 1.21.1,
 * GlobalShortcuts version 1) in December 2026, and the reason for each step:
 * - A custom shortcut on the same key beats the portal, and removing it after
 *   the portal bound does not hand the key over. GNOME's window can wait as
 *   long as the user likes, and the key should work meanwhile, so the custom
 *   shortcut stays until GNOME approves. Then it goes, and the approved id is
 *   bound again, which GNOME allows without a window.
 * - The app can't close GNOME's window: closing the portal session while it
 *   is open crashes xdg-desktop-portal-gnome 50.0 once the user presses Add.
 *   A session closes only after its window is answered. A quit while it waits
 *   leaves the window on screen with nothing behind it, and the next start
 *   asks again in a new window.
 * - GNOME keeps the key it approved for a shortcut id and ignores a new
 *   preferred trigger. The id therefore carries the key, so a changed key is a
 *   new id that GNOME asks about with the new key.
 * - GNOME keeps one approved list per app: binding from another session
 *   replaces it, and a declined bind keeps the old one.
 * - Cancel in GNOME's dialog answers 2, not the spec's 1 (see the portal
 *   client). A declined key is remembered, so the dialog doesn't come back at
 *   every launch; only askAgain(), from Settings or setup, asks again.
 * - A held key repeats Activated about every 30 ms; the portal client reports
 *   one down per hold.
 * - The portal needs an installed privatetranscribe.desktop to know the app.
 *   Without it, on a GNOME without the portal (Ubuntu 24.04), or when the user
 *   declines, the key stays a tap-mode custom shortcut.
 *
 * Callers use the same methods as GnomeShortcutManager, which this replaces in
 * HotkeyManager, so the capture-mode and session-toggle paths need no change.
 */

const debugLogger = require("./debugLogger");
const GnomeShortcutManager = require("./gnomeShortcut");
const LinuxGlobalShortcutsPortal = require("./linuxGlobalShortcutsPortal");
const { APP_ID_REGISTRATION } = require("./linuxPortal");

const { REGISTRATION } = LinuxGlobalShortcutsPortal;
const DECLINED_FILE = "gnome-hold-declined.json";

/**
 * The shortcut ids the user declined in GNOME's dialog, kept in userData so a
 * declined key stays on tap after a restart.
 */
function createDeclinedStore({ file } = {}) {
  const fs = require("fs");
  const path = require("path");
  let target = file;
  const where = () => {
    if (!target) {
      const { app } = require("electron");
      target = path.join(app.getPath("userData"), DECLINED_FILE);
    }
    return target;
  };
  const read = () => {
    try {
      const ids = JSON.parse(fs.readFileSync(where(), "utf8"));
      return new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : []);
    } catch {
      return new Set();
    }
  };
  const write = (ids) => {
    try {
      fs.writeFileSync(where(), JSON.stringify([...ids]));
    } catch (err) {
      debugLogger.warn("[GnomeWaylandKey] Could not save the declined shortcut:", err.message);
    }
  };
  return {
    has: (id) => read().has(id),
    add(id) {
      const ids = read();
      ids.add(id);
      write(ids);
    },
    delete(id) {
      const ids = read();
      if (ids.delete(id)) write(ids);
    },
  };
}
/**
 * Whether GNOME has already allowed this shortcut id for the app. GNOME 50.1
 * keeps its answers in dconf under the app's id; a GNOME that keeps them
 * elsewhere reads as "not yet", which costs only the slower first-bind path.
 */
const APPROVALS_KEY = "/org/gnome/settings-daemon/global-shortcuts/privatetranscribe/shortcuts";
function readGnomeApproval(id) {
  return new Promise((resolve) => {
    require("child_process").execFile(
      "dconf",
      ["read", APPROVALS_KEY],
      { timeout: 2000 },
      (err, stdout) => resolve(!err && String(stdout).includes(`('${id}',`))
    );
  });
}

/**
 * How long GNOME takes to let go of a removed custom shortcut's key. A portal
 * bind sooner than that leaves the key with the custom shortcut, measured on
 * GNOME 50.1.
 */
const RELEASE_WAIT_MS = 1000;

const PORTAL_MODIFIERS = { control: "CTRL", alt: "ALT", shift: "SHIFT", super: "LOGO" };

/** "<Control><Shift>space" -> "CTRL+SHIFT+space", the portal's trigger form. */
function toPortalTrigger(gnomeShortcut) {
  const modifiers = [];
  const key = String(gnomeShortcut || "").replace(/<(\w+)>/g, (_match, name) => {
    const mapped = PORTAL_MODIFIERS[name.toLowerCase()];
    if (mapped) modifiers.push(mapped);
    return "";
  });
  return [...modifiers, key].join("+");
}

/** "<Control>space" -> "dictation-control-space". */
function shortcutIdFor(gnomeShortcut) {
  const slug = String(gnomeShortcut || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug ? `dictation-${slug}` : "dictation";
}

class GnomeWaylandDictationKey {
  /**
   * @param {object} [options]
   * @param {(phase: "down"|"up") => void} [options.onKey] the portal reported the key
   * @param {GnomeShortcutManager} [options.tap] the custom-shortcut binder
   * @param {(onLost: Function) => LinuxGlobalShortcutsPortal} [options.createPortal]
   */
  constructor({
    onKey = null,
    tap = new GnomeShortcutManager(),
    createPortal = (onLost) => new LinuxGlobalShortcutsPortal({ logger: debugLogger, onLost }),
    declined = createDeclinedStore(),
    logger = debugLogger,
    isApproved = readGnomeApproval,
    releaseWaitMs = RELEASE_WAIT_MS,
  } = {}) {
    this.isApproved = isApproved;
    this.releaseWaitMs = releaseWaitMs;
    this.onKey = onKey;
    this.tap = tap;
    this.createPortal = createPortal;
    this.logger = logger;
    this.declined = declined;
    /** Setup holds the portal back until it has said GNOME will ask. */
    this.holdDeferred = false;
    this.portal = null;
    this.wantsHold = false;
    /** The portal can bind here: it exists and knows the app. */
    this.holdAvailable = false;
    /** The key is bound through the portal right now. */
    this.holdActive = false;
    this.shortcut = null;
  }

  get isRegistered() {
    return this.holdActive || this.tap.isRegistered;
  }

  initDBusService(callback) {
    return this.tap.initDBusService(callback);
  }

  /** The app's other GNOME custom shortcuts arrive over the same D-Bus service. */
  setPressHandler(handler) {
    this.tap.onPress = handler;
  }

  setWantsHold(wantsHold) {
    this.wantsHold = Boolean(wantsHold);
  }

  /** While true, hold modes bind as tap and GNOME's dialog stays shut. */
  setHoldDeferred(deferred) {
    this.holdDeferred = Boolean(deferred);
  }

  /**
   * Forget a declined or deferred hold shortcut and bind again, which shows
   * GNOME's dialog. Settings' "Ask GNOME again" and setup's hotkey step.
   */
  askAgain() {
    this.holdDeferred = false;
    if (!this.shortcut) return Promise.resolve(false);
    this.declined.delete(shortcutIdFor(this.shortcut));
    return this._bind(this.shortcut);
  }

  /** Connect to the portal once, so Settings can offer the hold modes. */
  async probeHold() {
    try {
      const portal = this._getPortal();
      const available = await portal.init();
      this.holdAvailable = available && portal.appIdRegistration !== APP_ID_REGISTRATION.FAILED;
      return this.holdAvailable;
    } finally {
      // A check that throws has still ended: hold stays unavailable.
      this.holdProbed = true;
    }
  }

  getHoldState() {
    const waiting = this.holdAvailable && this.wantsHold && !this.holdActive && this.shortcut;
    return {
      // Until the portal check ends, "not available" is not known yet.
      probed: Boolean(this.holdProbed),
      available: this.holdAvailable,
      active: this.holdActive,
      declined: Boolean(waiting && this.declined.has(shortcutIdFor(this.shortcut))),
      deferred: Boolean(waiting && this.holdDeferred),
    };
  }

  registerKeybinding(shortcut) {
    return this._bind(shortcut);
  }

  updateKeybinding(shortcut) {
    return this._bind(shortcut);
  }

  async unregisterKeybinding() {
    await this._releaseHold();
    return this.tap.unregisterKeybinding();
  }

  close() {
    this.holdActive = false;
    this.portal?.close().catch(() => {});
    this.portal = null;
    this.tap.close();
  }

  async _bind(shortcut) {
    this.shortcut = shortcut;
    if (this.wantsHold && this.holdDeferred) {
      this.logger.log("[GnomeWaylandKey] Hold waits for setup to explain GNOME's dialog");
      await this._releaseHold();
    } else if (this.wantsHold && this.declined.has(shortcutIdFor(shortcut))) {
      this.logger.log("[GnomeWaylandKey] The user declined the hold shortcut, so it stays on tap");
      await this._releaseHold();
    } else if (this.wantsHold) {
      const id = shortcutIdFor(shortcut);
      // GNOME's window for this key may still be open. Another bind would
      // stack a second window, so wait on the one already asking.
      if (this.holdBinding?.id !== id) {
        const promise = this._bindHold(shortcut).finally(() => {
          if (this.holdBinding?.promise === promise) this.holdBinding = null;
        });
        this.holdBinding = { id, promise };
      }
      const outcome = await this.holdBinding.promise;
      if (outcome === REGISTRATION.DECLINED) this.declined.add(shortcutIdFor(shortcut));
      if (outcome === REGISTRATION.BOUND) this.declined.delete(shortcutIdFor(shortcut));
      // SUPERSEDED: a newer bind owns the key, and a tap shortcut here would
      // toggle dictation beside it.
      if (outcome === REGISTRATION.BOUND || outcome === REGISTRATION.SUPERSEDED) return true;
      this.logger.log(
        `[GnomeWaylandKey] Hold is not available (${outcome}), so the key toggles dictation`
      );
    } else {
      await this._releaseHold();
    }
    return this.tap.isRegistered
      ? this.tap.updateKeybinding(shortcut)
      : this.tap.registerKeybinding(shortcut);
  }

  async _bindHold(shortcut) {
    if (!GnomeShortcutManager.isValidShortcut(shortcut)) return "invalid";
    if (!(await this.probeHold())) return "unavailable";

    const bind = () =>
      this.portal.registerKeybinding(
        toPortalTrigger(shortcut),
        (_event, phase) => this.onKey?.(phase),
        { shortcutId: shortcutIdFor(shortcut) }
      );

    // GNOME 50.1 gives the key to a custom shortcut that holds it when the
    // portal binds, and removing the custom shortcut later doesn't hand the
    // key over. An id GNOME already allowed binds without a window, so the
    // custom shortcut simply goes first.
    if (await this.isApproved(shortcutIdFor(shortcut))) {
      await this.tap.unregisterKeybinding();
      const outcome = await bind();
      this.holdActive = outcome === REGISTRATION.BOUND;
      return outcome;
    }

    // A new id shows GNOME's window, which waits as long as the user likes.
    // The key stays a Tap custom shortcut meanwhile. Once GNOME allows it,
    // the custom shortcut goes, GNOME gets time to let go of the key, and the
    // id is bound again, now without a window.
    if (this.tap.isRegistered) await this.tap.updateKeybinding(shortcut);
    else await this.tap.registerKeybinding(shortcut);
    let outcome = await bind();
    if (outcome === REGISTRATION.BOUND) {
      await this.tap.unregisterKeybinding();
      await new Promise((resolve) => setTimeout(resolve, this.releaseWaitMs));
      // A newer bind for another key took over while this one waited.
      if (this.shortcut !== shortcut) return REGISTRATION.SUPERSEDED;
      // A second bind that fails falls back to tap in _bind.
      outcome = await bind();
    }
    // SUPERSEDED: a newer bind owns the custom shortcut now, so leave it.
    this.holdActive = outcome === REGISTRATION.BOUND;
    return outcome;
  }

  async _releaseHold() {
    if (!this.portal) return;
    this.holdActive = false;
    await this.portal.unregisterKeybinding();
  }

  _getPortal() {
    this.portal ??= this.createPortal((reason) => this._handlePortalLost(reason));
    return this.portal;
  }

  // GNOME closed the session, for example when the user removed the shortcut
  // in Settings. Fall back to tap, so the key keeps working.
  _handlePortalLost(reason) {
    if (!this.holdActive) return;
    this.holdActive = false;
    this.logger.warn(`[GnomeWaylandKey] Hold shortcut lost (${reason}), back to tap`);
    if (this.shortcut) {
      this.tap.registerKeybinding(this.shortcut).catch(() => {});
    }
  }
}

module.exports = { GnomeWaylandDictationKey, toPortalTrigger, shortcutIdFor, createDeclinedStore };

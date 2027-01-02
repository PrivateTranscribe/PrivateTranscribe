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
 * GNOME 50.1. Every bind that removes the tap shortcut first waits this long.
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

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class GnomeWaylandDictationKey {
  /**
   * @param {object} [options]
   * @param {(phase: "down"|"up") => void} [options.onKey] the portal reported
   *   the key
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
    /** The key is bound through the portal right now, as this id. */
    this.holdActive = false;
    this.holdId = null;
    this.shortcut = null;
    /** False after unregisterKeybinding: no key is wanted until the next bind. */
    this.wanted = false;
    /** The id GNOME allowed last this run; it keeps one approved list per app. */
    this.allowed = new Set();
    /** Ids whose hold bind failed this run; they stay on tap until askAgain. */
    this.failed = new Set();
    /** GNOME's window, while it waits for the user: { id, settled }. */
    this.window = null;
    /**
     * Binds run one at a time, in order. Each bind bumps the token, so a bind
     * queued behind a newer one skips: the newer one applies the newest key.
     */
    this.token = 0;
    this.queue = Promise.resolve();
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
   * Forget a declined, failed or deferred hold shortcut and bind again, which
   * shows GNOME's dialog. Settings' "Ask GNOME again" and setup's hotkey step.
   */
  askAgain() {
    this.holdDeferred = false;
    if (!this.shortcut) return Promise.resolve(false);
    const id = shortcutIdFor(this.shortcut);
    this.declined.delete(id);
    this.failed.delete(id);
    // GNOME may have dropped it since: only its own record says it still has it.
    this.allowed.delete(id);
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
    const id = this.shortcut && shortcutIdFor(this.shortcut);
    const waiting = this.holdAvailable && this.wantsHold && !this.holdActive && id;
    return {
      // Until the portal check ends, "not available" is not known yet.
      probed: Boolean(this.holdProbed),
      available: this.holdAvailable,
      active: this.holdActive,
      declined: Boolean(waiting && this.declined.has(id)),
      deferred: Boolean(waiting && this.holdDeferred),
      failed: Boolean(waiting && this.failed.has(id) && !this.declined.has(id)),
      asking: Boolean(waiting && this.window?.id === id),
    };
  }

  registerKeybinding(shortcut) {
    return this._bind(shortcut);
  }

  updateKeybinding(shortcut) {
    return this._bind(shortcut);
  }

  unregisterKeybinding() {
    this.token += 1;
    this.wanted = false;
    return this._queued(async () => {
      await this._releaseHold({ always: true });
      return this.tap.unregisterKeybinding();
    });
  }

  close() {
    this.token += 1;
    this.wanted = false;
    this.holdActive = false;
    this.holdId = null;
    this.portal?.close().catch(() => {});
    this.portal = null;
    this.tap.close();
  }

  /**
   * Bind the key in the current mode. Resolves once it is bound, or, when this
   * bind opened GNOME's window, once the user has answered it.
   */
  async _bind(shortcut) {
    // Refused before anything changes, so the key that works now stays bound.
    if (!GnomeShortcutManager.isValidShortcut(shortcut)) {
      this.logger.warn(`[GnomeWaylandKey] GNOME can't bind "${shortcut}"`);
      return false;
    }
    this.shortcut = shortcut;
    this.wanted = true;
    const token = ++this.token;
    const result = await this._queued(() => this._apply(token));
    return result?.settled ?? result;
  }

  _queued(task) {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * Make the bindings match what is wanted now. Runs in the queue. Returns
   * { settled } when it opened GNOME's window, which waits outside the queue.
   */
  async _apply(token, { mayAsk = true } = {}) {
    if (token !== this.token) return true;
    if (!this.wanted) {
      await this._releaseHold();
      return true;
    }
    const shortcut = this.shortcut;
    const id = shortcutIdFor(shortcut);

    let reason = null;
    if (!this.wantsHold) reason = "tap mode";
    else if (this.holdDeferred) reason = "setup has not explained GNOME's dialog yet";
    else if (this.declined.has(id)) reason = "the user declined the hold shortcut";
    else if (this.failed.has(id)) reason = "the hold shortcut failed this run";
    else if (!(await this.probeHold().catch(() => false))) reason = "no shortcuts portal";
    if (reason) {
      if (this.wantsHold) this.logger.log(`[GnomeWaylandKey] Hold stays on tap: ${reason}`);
      await this._releaseHold();
      return this._tapOn(shortcut);
    }

    if (this.holdActive && this.holdId === id) return true;
    // Another key held the hold binding: it goes, so the state never shows
    // the old key active while the new one waits on GNOME.
    if (this.holdActive) await this._releaseHold();
    // GNOME's window for this key is open. The key taps meanwhile, and the
    // window's own bind finishes the handover once it is answered.
    if (this.window?.id === id) return this._tapOn(shortcut);

    if (this.allowed.has(id) || (await this.isApproved(id))) {
      return this._bindApproved(shortcut, id, token);
    }
    if (token !== this.token) return true;
    if (!mayAsk) {
      // GNOME was asked already and has not allowed the key.
      this.failed.add(id);
      return this._tapOn(shortcut);
    }
    // The key taps while the window waits. An unbind or a newer bind that
    // came meanwhile wins, before any window opens.
    await this._tapOn(shortcut);
    if (token !== this.token) return true;
    return { settled: this._ask(shortcut, id) };
  }

  /**
   * An id GNOME already allowed binds without a window. GNOME 50.1 gives the
   * key to a custom shortcut that holds it when the portal binds, and removing
   * it later doesn't hand the key over, so the custom shortcut goes first.
   */
  async _bindApproved(shortcut, id, token) {
    // Also an entry an earlier run left behind, such as after a crash: it
    // would keep the key, and Hold would act as Tap while Settings said Hold.
    let held = this.tap.isRegistered;
    if (!held) {
      try {
        held = this.tap.hasKeybinding?.() ?? false;
      } catch {
        held = true;
      }
    }
    if (!(await this.tap.unregisterKeybinding())) {
      // Settings offers Try again rather than waiting on GNOME.
      this.failed.add(id);
      this.logger.warn("[GnomeWaylandKey] The tap shortcut stayed, so the key stays on tap");
      return true;
    }
    // GNOME takes a moment to let go of a removed shortcut's key.
    if (held) await wait(this.releaseWaitMs);
    if (token !== this.token) return true;
    const outcome = await this._portalBind(shortcut, id);
    if (outcome === REGISTRATION.SUPERSEDED) {
      // An unregister or a newer bind took over: it applies the newest state.
      if (token !== this.token) return true;
      // The portal went away during the bind. The custom shortcut is gone too,
      // so without this no key would be left.
      this.failed.add(id);
      this.logger.warn("[GnomeWaylandKey] The portal stopped during the bind, back to tap");
      return this._tapOn(shortcut);
    }
    if (outcome === REGISTRATION.BOUND) {
      this.holdActive = true;
      this.holdId = id;
      this.declined.delete(id);
      this._allowOnly(id);
      return true;
    }
    if (outcome === REGISTRATION.DECLINED) this.declined.add(id);
    else this.failed.add(id);
    this.logger.log(
      `[GnomeWaylandKey] Hold is not available (${outcome}), so the key toggles dictation`
    );
    return this._tapOn(shortcut);
  }

  /**
   * A new id shows GNOME's window, which waits as long as the user likes. The
   * key stays a tap custom shortcut meanwhile. Once the window is answered, the
   * bindings are made to match whatever is wanted by then: an allowed key
   * goes through _bindApproved, which takes the custom shortcut away first.
   */
  _ask(shortcut, id) {
    const window = { id, settled: null };
    this.window = window;
    window.settled = (async () => {
      let outcome;
      try {
        outcome = await this._portalBind(shortcut, id);
      } finally {
        if (this.window === window) this.window = null;
      }
      if (outcome === REGISTRATION.DECLINED) this.declined.add(id);
      if (outcome === REGISTRATION.BOUND) {
        this._allowOnly(id);
        this.declined.delete(id);
      }
      if (outcome === REGISTRATION.FAILED) this.failed.add(id);
      this.logger.log(`[GnomeWaylandKey] GNOME's window for ${id} answered: ${outcome}`);
      // Never a second window from here: a key GNOME didn't allow stays on tap.
      return this._queued(() => this._apply(this.token, { mayAsk: false }));
    })();
    return window.settled;
  }

  // GNOME keeps one approved list per app, so allowing one key drops the one
  // allowed before: after A, B, back to A, binding A as allowed would open
  // GNOME's window inside the queue, with no timeout.
  _allowOnly(id) {
    this.allowed = new Set([id]);
  }

  _portalBind(shortcut, id) {
    return this.portal.registerKeybinding(
      toPortalTrigger(shortcut),
      (_event, phase) => this.onKey?.(phase),
      { shortcutId: id }
    );
  }

  _tapOn(shortcut) {
    return this.tap.isRegistered
      ? this.tap.updateKeybinding(shortcut)
      : this.tap.registerKeybinding(shortcut);
  }

  /** Drop the portal binding, and supersede a window still waiting. */
  async _releaseHold({ always = false } = {}) {
    const bound = this.holdActive || this.window !== null;
    this.holdActive = false;
    this.holdId = null;
    if (!this.portal || !(bound || always)) return;
    await this.portal.unregisterKeybinding();
  }

  _getPortal() {
    this.portal ??= this.createPortal((reason) => this._handlePortalLost(reason));
    return this.portal;
  }

  // GNOME closed the session, for example when the user removed the shortcut
  // in Settings, or the portal stopped. The portal client has already sent the
  // key-up for a key still down. Fall back to tap, so the key keeps working,
  // and ask GNOME again only when the user does: a removed shortcut is GNOME
  // telling the app no.
  _handlePortalLost(reason) {
    if (!this.holdActive) return;
    const id = this.holdId;
    this.holdActive = false;
    this.holdId = null;
    if (id) {
      this.failed.add(id);
      // Removed in GNOME's Settings, it is no longer allowed: binding it as
      // allowed would open GNOME's window inside the bind queue.
      this.allowed.delete(id);
    }
    this.logger.warn(`[GnomeWaylandKey] Hold shortcut lost (${reason}), back to tap`);
    const token = this.token;
    this._queued(async () => {
      if (token !== this.token || !this.wanted || !this.shortcut) return;
      await this._tapOn(this.shortcut);
    }).catch(() => {});
  }
}

module.exports = { GnomeWaylandDictationKey, toPortalTrigger, shortcutIdFor, createDeclinedStore };

// Client for the XDG GlobalShortcuts portal, which GNOME 48 and later offer on
// Wayland (#195). It reports a key going down and coming back up, so tap and
// hold both work, which a GNOME custom shortcut cannot do.
//
// Adapted from OpenWhispr's src/helpers/gnomeGlobalShortcutsPortal.js at
// commit 670edcd694dda32031ff0cc8749d41564d1d1f36 (MIT, Copyright (c) 2024
// OpenWhispr Team; notice in THIRD_PARTY_NOTICES.md). Changed here: our app
// id, the D-Bus library and logger passed in, the bound trigger kept, a lost
// session or bus reported so a held key never stays down, and the request
// plumbing shared with the paste client in linuxPortal.js.
const {
  APP_ID,
  PORTAL_PATH,
  PORTAL_SERVICE,
  SESSION_INTERFACE,
  USER_CANCELLED_RESPONSE,
  callWithTimeout,
  newToken,
  portalRequest,
  readDict,
  readVariant,
  registerAppId,
  requestPath,
  vardict,
} = require("./linuxPortal");

const GLOBAL_SHORTCUTS_INTERFACE = "org.freedesktop.portal.GlobalShortcuts";
// What GNOME 50.1 answers when the user presses Cancel in its shortcuts dialog.
const GNOME_DIALOG_CANCELLED_RESPONSE = 2;
const DBUS_CALL_TIMEOUT_MS = 5000;
// The bus owner of these names going away ends every session and leaves an
// open BindShortcuts request unanswered for good.
const WATCHED_NAMES = new Set([PORTAL_SERVICE, "org.freedesktop.impl.portal.desktop.gnome"]);
const SCREENSAVER_PATH = "/org/gnome/ScreenSaver";
const SCREENSAVER_INTERFACE = "org.gnome.ScreenSaver";
const SCREEN_LOCK_MATCH = `type='signal',sender='${SCREENSAVER_INTERFACE}',interface='${SCREENSAVER_INTERFACE}',member='ActiveChanged'`;
const nameOwnerMatch = (name) =>
  `type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',member='NameOwnerChanged',arg0='${name}'`;
// CreateSession answers at once. BindShortcuts can show GNOME's window, so
// it has no timeout: see _closeSession.
const PORTAL_REQUEST_TIMEOUT_MS = 120000;

const REGISTRATION = Object.freeze({
  BOUND: "bound",
  DECLINED: "declined",
  // An unregister, or a newer registration, took over before this one finished.
  SUPERSEDED: "superseded",
  FAILED: "failed",
});

function loadDbusNative() {
  return require("@homebridge/dbus-native");
}

function silentLogger() {
  return { log() {}, warn() {} };
}

class LinuxGlobalShortcutsPortal {
  /**
   * @param {object} [options]
   * @param {string} [options.shortcutId] id GNOME stores the approval under
   * @param {string} [options.description] what GNOME's dialog says the key does
   * @param {() => any} [options.loadDbus] returns @homebridge/dbus-native
   * @param {{log: Function, warn: Function}} [options.logger]
   * @param {() => void} [options.onLost] the session or bus went away
   */
  constructor({
    shortcutId = "dictation",
    description = "Start and stop dictation",
    loadDbus = loadDbusNative,
    logger = silentLogger(),
    onLost = null,
    callTimeoutMs = DBUS_CALL_TIMEOUT_MS,
    requestTimeoutMs = PORTAL_REQUEST_TIMEOUT_MS,
  } = {}) {
    this.bus = null;
    this.connecting = null;
    this.sessionHandle = null;
    this.callback = null;
    this.available = false;
    this.boundTrigger = null;
    this.activationListener = null;
    this.deactivationListener = null;
    /** Session handle -> a promise that settles once GNOME's window is answered. */
    this.openWindows = new Map();
    this.closedListener = null;
    /** Rejects the open window requests when the portal goes away. */
    this.lostWaiters = new Set();
    this.shortcutId = shortcutId;
    this.description = description;
    this.loadDbus = loadDbus;
    this.logger = logger;
    this.onLost = onLost;
    // Bumped by every unregister, so a registration still waiting on the portal
    // knows it was superseded and must not leave its session bound.
    this.generation = 0;
    this.callTimeoutMs = callTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
  }

  // One connection attempt at a time: a caller arriving mid-connect would
  // otherwise find the bus half open and report the portal unavailable.
  init() {
    this.connecting ??= this._connect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async _connect() {
    if (this.bus) return this.available;

    let dbusModule;
    try {
      dbusModule = this.loadDbus();
    } catch (err) {
      this.logger.log("[GlobalShortcutsPortal] Could not load dbus-native:", err.message);
      return false;
    }

    try {
      const bus = dbusModule.sessionBus();
      this.bus = bus;
      const connection = bus.connection;
      connection.on("error", (err) => {
        this.logger.log("[GlobalShortcutsPortal] D-Bus connection error:", err.message);
      });
      connection.on("end", () => {
        this._handleLost("the session bus closed");
        // The next init connects again.
        if (this.bus === bus) {
          this.bus = null;
          this.available = false;
        }
      });
      await this._invokeDbus({ member: "GetId" });
      await this._watchPortalOwner(bus);
      await this._watchScreenLock(bus);
      this.appIdRegistration = await registerAppId(this.bus, this.callTimeoutMs, this.logger);
      const version = await this._invoke({
        destination: PORTAL_SERVICE,
        path: PORTAL_PATH,
        interface: "org.freedesktop.DBus.Properties",
        member: "Get",
        signature: "ss",
        body: [GLOBAL_SHORTCUTS_INTERFACE, "version"],
      });
      this.available = Number(readVariant(version)) >= 1;
      if (!this.available) await this.close();
      return this.available;
    } catch (err) {
      this.logger.log("[GlobalShortcutsPortal] Global Shortcuts portal unavailable:", err.message);
      await this.close();
      return false;
    }
  }

  isAvailable() {
    return this.available;
  }

  /** The trigger GNOME bound, in its own words ("Ctrl+Space"), or null. */
  getBoundTrigger() {
    return this.boundTrigger;
  }

  /**
   * Bind the shortcut. The callback gets (undefined, "down") and
   * (undefined, "up"). The first bind shows GNOME's dialog.
   *
   * @param {string} preferredTrigger portal form, such as "CTRL+space"
   * @param {Function} callback
   * @param {{shortcutId?: string}} [options] the id GNOME stores the approval
   *   under. GNOME keeps the key it approved for an id, so a new key needs a new id.
   */
  async registerKeybinding(preferredTrigger, callback, { shortcutId } = {}) {
    const unregistering = this.unregisterKeybinding();
    const generation = this.generation;
    await unregistering;
    if (generation !== this.generation) return REGISTRATION.SUPERSEDED;
    if (!(await this.init())) return REGISTRATION.FAILED;
    if (generation !== this.generation) return REGISTRATION.SUPERSEDED;
    this.callback = callback;
    if (shortcutId) this.shortcutId = shortcutId;
    let askedUser = false;

    try {
      const sessionToken = this._newToken();
      const createRequestToken = this._newToken();
      const session = await this._request(
        "CreateSession",
        "a{sv}",
        [
          vardict([
            ["handle_token", "s", createRequestToken],
            ["session_handle_token", "s", sessionToken],
          ]),
        ],
        createRequestToken
      );
      const sessionHandle = readDict(session).get("session_handle");
      if (!sessionHandle) throw new Error("Portal did not return a session handle");
      if (generation !== this.generation) {
        await this._closeSession(sessionHandle);
        return REGISTRATION.SUPERSEDED;
      }
      this.sessionHandle = sessionHandle;

      await this._listenForShortcutEvents(generation);
      // The unregister that superseded this registration already closed its session.
      if (generation !== this.generation) return REGISTRATION.SUPERSEDED;
      const bindRequestToken = this._newToken();
      askedUser = true;
      const binding = this._request(
        "BindShortcuts",
        "oa(sa{sv})sa{sv}",
        [
          sessionHandle,
          [
            [
              this.shortcutId,
              vardict([
                ["description", "s", this.description],
                ["preferred_trigger", "s", preferredTrigger],
              ]),
            ],
          ],
          "",
          vardict([["handle_token", "s", bindRequestToken]]),
        ],
        bindRequestToken,
        { timeoutMs: null }
      );
      this.openWindows.set(
        sessionHandle,
        binding.then(
          () => undefined,
          () => undefined
        )
      );
      let result;
      try {
        result = await this._untilLost(binding);
      } finally {
        this.openWindows.delete(sessionHandle);
      }
      if (generation !== this.generation) return REGISTRATION.SUPERSEDED;
      const shortcuts = readDict(result).get("shortcuts") || [];
      const bound = shortcuts.find(([id]) => id === this.shortcutId);
      if (!bound) {
        throw new Error(`Portal did not bind the ${this.shortcutId} shortcut`);
      }
      this.boundTrigger = readDict(bound[1]).get("trigger_description") || null;

      this.logger.log(
        `[GlobalShortcutsPortal] ${this.shortcutId} shortcut bound to ${this.boundTrigger ?? "?"}`
      );
      return REGISTRATION.BOUND;
    } catch (err) {
      this.logger.log(
        `[GlobalShortcutsPortal] Failed to bind the ${this.shortcutId} shortcut:`,
        err.message
      );
      // GNOME 50.1 (portal 1.21.1) answers Cancel in its "Add Keyboard
      // Shortcuts" dialog with 2, "other", where the spec says 1. Only
      // BindShortcuts shows that dialog, so there 2 means declined too.
      const declined =
        err.portalResponse === USER_CANCELLED_RESPONSE ||
        (askedUser && err.portalResponse === GNOME_DIALOG_CANCELLED_RESPONSE);
      // A Cancel is the user's answer about this key, even when the app has
      // moved on since the window opened.
      if (declined) {
        if (generation === this.generation) await this.unregisterKeybinding();
        return REGISTRATION.DECLINED;
      }
      if (generation !== this.generation) return REGISTRATION.SUPERSEDED;
      await this.unregisterKeybinding();
      return REGISTRATION.FAILED;
    }
  }

  async unregisterKeybinding() {
    this.generation += 1;
    // A key still down gets its key-up, or its recording would run on.
    this._releaseHeldKey();
    this._removeShortcutListeners();
    this.callback = null;
    this.boundTrigger = null;
    if (!this.sessionHandle || !this.bus) return;

    const sessionHandle = this.sessionHandle;
    this.sessionHandle = null;
    await this._closeSession(sessionHandle);
  }

  async _closeSession(sessionHandle) {
    // GNOME's window can't be closed by the app: neither Session.Close nor
    // Request.Close dismisses it. Closing the session while it is open makes
    // xdg-desktop-portal-gnome 50.0 crash (SIGSEGV) once the user answers, so
    // the session closes after that. A connection that ends is safe.
    const window = this.openWindows.get(sessionHandle);
    if (window) {
      window.then(() => {
        if (this.bus) this._closeSession(sessionHandle);
      });
      return;
    }
    try {
      await this._invoke({
        destination: PORTAL_SERVICE,
        path: sessionHandle,
        interface: SESSION_INTERFACE,
        member: "Close",
      });
    } catch (err) {
      this.logger.log("[GlobalShortcutsPortal] Failed to close session:", err.message);
    }
  }

  async close() {
    await this.unregisterKeybinding();
    const bus = this.bus;
    this.bus = null;
    this.available = false;
    bus?.connection.end();
  }

  // GNOME ends the session on its own when the portal restarts or the user
  // revokes the shortcut, and no Deactivated follows for a key still down.
  _handleLost(reason) {
    // An open window's request is answered by nobody once the portal is gone.
    const waiters = [...this.lostWaiters];
    this.lostWaiters.clear();
    for (const reject of waiters) reject(new Error(`Shortcut lost: ${reason}`));
    if (!this.sessionHandle && !this.callback) return;
    this.logger.warn(`[GlobalShortcutsPortal] Shortcut lost: ${reason}`);
    this.generation += 1;
    this._releaseHeldKey();
    this._removeShortcutListeners();
    this.sessionHandle = null;
    this.callback = null;
    this.boundTrigger = null;
    this.onLost?.(reason);
  }

  /** Send the key-up GNOME will never send for a key that was down. */
  _releaseHeldKey() {
    if (!this.keyDown) return;
    this.keyDown = false;
    const callback = this.callback;
    try {
      callback?.(undefined, "up");
    } catch (err) {
      this.logger.warn("[GlobalShortcutsPortal] Key-up handler failed:", err.message);
    }
  }

  /** Settle with the request, or reject when the portal goes away first. */
  _untilLost(request) {
    let reject;
    const lost = new Promise((_resolve, rejectLost) => {
      reject = rejectLost;
      this.lostWaiters.add(rejectLost);
    });
    return Promise.race([request, lost]).finally(() => this.lostWaiters.delete(reject));
  }

  // GNOME sends no Deactivated for a key held while the screen locks, so the
  // key would stay down and swallow the next press. The held press is
  // reported as "locked", which discards it, as a lock does on Windows.
  async _watchScreenLock(bus) {
    const signal = bus.mangle(SCREENSAVER_PATH, SCREENSAVER_INTERFACE, "ActiveChanged");
    bus.signals.on(signal, ([active]) => {
      if (this.bus !== bus || !active || !this.keyDown) return;
      this.keyDown = false;
      this.logger.log("[GlobalShortcutsPortal] The screen locked while the key was held");
      this.callback?.(undefined, "locked");
    });
    try {
      await this._addMatch(SCREEN_LOCK_MATCH);
    } catch (err) {
      this.logger.log("[GlobalShortcutsPortal] Could not watch the screen lock:", err.message);
    }
  }

  // The portal frontend or GNOME's backend stopping ends every session without
  // a Closed signal, and an open window's request never answers.
  async _watchPortalOwner(bus) {
    const signal = bus.mangle("/org/freedesktop/DBus", "org.freedesktop.DBus", "NameOwnerChanged");
    bus.signals.on(signal, ([name, oldOwner]) => {
      if (this.bus !== bus || !WATCHED_NAMES.has(name) || !oldOwner) return;
      this._handleLost(`${name} stopped`);
    });
    try {
      await Promise.all([...WATCHED_NAMES].map((name) => this._addMatch(nameOwnerMatch(name))));
    } catch (err) {
      this.logger.log("[GlobalShortcutsPortal] Could not watch the portal:", err.message);
    }
  }

  async _listenForShortcutEvents(generation) {
    const bus = this.bus;
    const activationSignal = bus.mangle(PORTAL_PATH, GLOBAL_SHORTCUTS_INTERFACE, "Activated");
    const deactivationSignal = bus.mangle(PORTAL_PATH, GLOBAL_SHORTCUTS_INTERFACE, "Deactivated");
    const sessionHandle = this.sessionHandle;
    const closedSignal = bus.mangle(sessionHandle, SESSION_INTERFACE, "Closed");
    // GNOME 50 sends Activated again every key-repeat tick while the key is
    // held (about 35 for a 1.5 s hold on the test VM), then one Deactivated.
    // Only the first press is a key-down, or tap mode would toggle on each.
    this.keyDown = false;
    this.activationListener = ([handle, shortcutId]) => {
      if (handle === this.sessionHandle && shortcutId === this.shortcutId && !this.keyDown) {
        this.keyDown = true;
        this.callback?.(undefined, "down");
      }
    };
    this.deactivationListener = ([handle, shortcutId]) => {
      if (handle === this.sessionHandle && shortcutId === this.shortcutId) {
        this.keyDown = false;
        this.callback?.(undefined, "up");
      }
    };
    this.closedListener = () => {
      if (sessionHandle === this.sessionHandle) this._handleLost("the portal closed the session");
    };
    bus.signals.on(activationSignal, this.activationListener);
    bus.signals.on(deactivationSignal, this.deactivationListener);
    bus.signals.on(closedSignal, this.closedListener);
    this.closedSignal = closedSignal;
    this.closedMatch = this._sessionClosedMatch(sessionHandle);
    try {
      await Promise.all([
        this._addMatch(this._shortcutMatch("Activated")),
        this._addMatch(this._shortcutMatch("Deactivated")),
        this._addMatch(this.closedMatch),
      ]);
    } catch (err) {
      // Once superseded, these listeners are gone and any left belong to the newer registration.
      if (generation === this.generation) this._removeShortcutListeners();
      throw err;
    }
  }

  _removeShortcutListeners() {
    if (!this.bus) return;
    const bus = this.bus;
    if (this.activationListener) {
      bus.signals.removeListener(
        bus.mangle(PORTAL_PATH, GLOBAL_SHORTCUTS_INTERFACE, "Activated"),
        this.activationListener
      );
      this.activationListener = null;
      bus.removeMatch(this._shortcutMatch("Activated"), () => {});
    }
    if (this.deactivationListener) {
      bus.signals.removeListener(
        bus.mangle(PORTAL_PATH, GLOBAL_SHORTCUTS_INTERFACE, "Deactivated"),
        this.deactivationListener
      );
      this.deactivationListener = null;
      bus.removeMatch(this._shortcutMatch("Deactivated"), () => {});
    }
    if (this.closedListener) {
      bus.signals.removeListener(this.closedSignal, this.closedListener);
      this.closedListener = null;
      bus.removeMatch(this.closedMatch, () => {});
    }
  }

  _request(member, signature, body, token, { timeoutMs = this.requestTimeoutMs } = {}) {
    return portalRequest(this.bus, {
      iface: GLOBAL_SHORTCUTS_INTERFACE,
      member,
      signature,
      body,
      token,
      timeoutMs,
      callTimeoutMs: this.callTimeoutMs,
    });
  }

  _invoke(message) {
    return this._callWithTimeout(message.member, (callback) => this.bus.invoke(message, callback));
  }

  _invokeDbus(message) {
    return this._callWithTimeout(message.member, (callback) =>
      this.bus.invokeDbus(message, callback)
    );
  }

  _addMatch(match) {
    return this._callWithTimeout("AddMatch", (callback) => this.bus.addMatch(match, callback));
  }

  _callWithTimeout(member, invoke) {
    return callWithTimeout(member, this.callTimeoutMs, invoke);
  }

  _newToken() {
    return newToken();
  }

  _requestPath(token) {
    return requestPath(this.bus, token);
  }

  _shortcutMatch(member) {
    return `type='signal',sender='${PORTAL_SERVICE}',interface='${GLOBAL_SHORTCUTS_INTERFACE}',member='${member}'`;
  }

  _sessionClosedMatch(sessionHandle) {
    return `type='signal',sender='${PORTAL_SERVICE}',path='${sessionHandle}',interface='${SESSION_INTERFACE}',member='Closed'`;
  }
}

LinuxGlobalShortcutsPortal.REGISTRATION = REGISTRATION;
LinuxGlobalShortcutsPortal.APP_ID = APP_ID;

module.exports = LinuxGlobalShortcutsPortal;

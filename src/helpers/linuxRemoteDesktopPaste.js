// Paste on GNOME Wayland through the XDG RemoteDesktop portal (#196). GNOME
// lets no other program send key presses on Wayland, so this asks the portal
// for a keyboard once, keeps the permission with a restore token, and then
// sends Ctrl+V for each paste.
//
// The flow follows OpenWhispr's resources/linux-fast-paste.c at commit
// 670edcd694dda32031ff0cc8749d41564d1d1f36 (MIT, Copyright (c) 2024 OpenWhispr
// Team; notice in THIRD_PARTY_NOTICES.md), in JavaScript instead of a native
// helper.
// One session per paste: GNOME shows a "remote control" indicator for
// as long as a session stays open.
//
// Measured on Ubuntu 26.04 (GNOME Shell 50.1, xdg-desktop-portal 1.21.1,
// xdg-desktop-portal-gnome 50.0) in December 2026:
// - GNOME's "Remote Desktop" window opens with "Allow Remote Interaction"
//   switched off, and Share stays grey until it is on.
// - The restore token is GNOME's only memory of the answer. Without one it
//   asks again, and a token it no longer accepts also opens the window.
// - Closing the session while the window is open closes the window, with no
//   crash (unlike the GlobalShortcuts window, see linuxGlobalShortcutsPortal).
// - Cancel answers 2, like GNOME's other portal windows.
// - With a token a whole session takes about 25 ms. A portal not yet running
//   adds 200 to 330 ms, all before Start; Start itself answers in about 6 ms.
//   So a Start that hangs while SelectDevices answered at once is GNOME's
//   window: the token was not accepted.
// - An unsupported request is a D-Bus error, not a response code.
// So a paste never opens the window: without an accepted token it reports
// NEEDS_PERMISSION, and only requestPermission(), from a button the user
// pressed after reading what GNOME will ask, may open it.
// A paste presses nothing after PASTE_DEADLINE_MS from the call: a slow
// portal must not land Shift+Insert in whatever window has focus by then.
const {
  PORTAL_PATH,
  PORTAL_SERVICE,
  SESSION_INTERFACE,
  USER_CANCELLED_RESPONSE,
  callWithTimeout,
  newToken,
  portalRequest,
  readDict,
  registerAppId,
  vardict,
} = require("./linuxPortal");

const REMOTE_DESKTOP_INTERFACE = "org.freedesktop.portal.RemoteDesktop";
const DEVICE_KEYBOARD = 1;
// Keep the permission until the user revokes it in Settings.
const PERSIST_UNTIL_REVOKED = 2;
const KEYSYM = Object.freeze({
  Control_L: 0xffe3,
  Shift_L: 0xffe1,
  Insert: 0xff63,
  v: 0x0076,
});
// The order a paste chord is pressed in; released in reverse.
const CHORDS = Object.freeze({
  "ctrl+v": ["Control_L", "v"],
  "ctrl+shift+v": ["Control_L", "Shift_L", "v"],
  "shift+insert": ["Shift_L", "Insert"],
});
const DBUS_CALL_TIMEOUT_MS = 2500;
// With an accepted token each request answers within milliseconds (Start
// measured about 6 ms). No answer by then means GNOME opened its window: it
// did not accept the token. Shorter than the paste deadline, so a rejected
// token reports "allow it again" rather than "too slow".
const REQUEST_TIMEOUT_WITH_TOKEN_MS = 1000;
// How long the window may wait on the user when they asked for it.
const REQUEST_TIMEOUT_ASKING_MS = 5 * 60 * 1000;
const GNOME_DIALOG_CANCELLED_RESPONSE = 2;
// After this, counted from the paste call, nothing is pressed.
const PASTE_DEADLINE_MS = 1500;
// SelectDevices answered within this: the portal was responsive, so a Start
// that then hangs is GNOME's window, not a slow portal.
const RESPONSIVE_MS = 1000;
// Lets the compositor see a modifier before the key that needs it.
const KEY_GAP_MS = 20;

const OUTCOME = Object.freeze({
  PASTED: "pasted",
  /** No token GNOME accepts: the user has to allow pasting first. */
  NEEDS_PERMISSION: "needs-permission",
  /** The deadline passed before the keys could go: nothing was pressed. */
  LATE: "late",
  /** requestPermission() got the keyboard; nothing was pressed. */
  ALLOWED: "allowed",
  DECLINED: "declined",
  UNAVAILABLE: "unavailable",
  FAILED: "failed",
});

function loadDbusNative() {
  return require("@homebridge/dbus-native");
}

function silentLogger() {
  return { log() {}, warn() {} };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class LinuxRemoteDesktopPaste {
  /**
   * @param {object} options
   * @param {{read(): string | null, write(token: string | null): void}} options.tokenStore
   *   keeps the restore token; each Start hands back a new one
   * @param {() => any} [options.loadDbus] returns @homebridge/dbus-native
   * @param {{log: Function, warn: Function}} [options.logger]
   */
  constructor({
    tokenStore,
    loadDbus = loadDbusNative,
    logger = silentLogger(),
    callTimeoutMs = DBUS_CALL_TIMEOUT_MS,
    keyGapMs = KEY_GAP_MS,
    restoreTimeoutMs = REQUEST_TIMEOUT_WITH_TOKEN_MS,
    askTimeoutMs = REQUEST_TIMEOUT_ASKING_MS,
    deadlineMs = PASTE_DEADLINE_MS,
    responsiveMs = RESPONSIVE_MS,
  }) {
    this.deadlineMs = deadlineMs;
    this.responsiveMs = responsiveMs;
    this.restoreTimeoutMs = restoreTimeoutMs;
    this.askTimeoutMs = askTimeoutMs;
    this.tokenStore = tokenStore;
    this.loadDbus = loadDbus;
    this.logger = logger;
    this.callTimeoutMs = callTimeoutMs;
    this.keyGapMs = keyGapMs;
  }

  /** Whether the user has granted the keyboard before, so no dialog shows. */
  hasPermission() {
    return Boolean(this.tokenStore.read());
  }

  /**
   * Press `chord` in the focused window. The text must already be on the
   * clipboard. Never opens GNOME's window and never throws; the outcome says
   * what happened.
   *
   * @param {"ctrl+v" | "ctrl+shift+v" | "shift+insert"} [chord]
   */
  paste(chord = "ctrl+v") {
    const keys = CHORDS[chord];
    if (!keys) throw new Error(`Unknown paste chord "${chord}"`);
    if (!this.hasPermission()) return Promise.resolve(OUTCOME.NEEDS_PERMISSION);
    // The clock starts here, so time spent queued behind another session
    // counts. At the deadline the paste reports LATE and the session, still
    // running, presses nothing; it finishes only to keep GNOME's new token,
    // since the one it sent is spent.
    const gate = { state: "waiting" };
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(() => {
        // A chord already pressing stops before its next key-down.
        gate.expired = true;
        if (gate.state !== "waiting") return;
        gate.state = "late";
        this.logger.log("[RemoteDesktopPaste] Too slow: nothing will be pressed");
        resolve(OUTCOME.LATE);
      }, this.deadlineMs);
    });
    const session = this._serial(() => this._session({ keys, asking: false, gate }));
    return Promise.race([session, late]).finally(() => clearTimeout(timer));
  }

  /**
   * Ask GNOME for the keyboard, which opens its "Remote Desktop" window.
   * Call it only from a button the user pressed after reading what GNOME
   * will ask. Resolves ALLOWED, DECLINED, FAILED or UNAVAILABLE.
   */
  requestPermission() {
    return this._serial(() => this._session({ keys: null, asking: true }));
  }

  // A restore token is good for one session, so sessions never overlap.
  _serial(run) {
    const next = (this._queue || Promise.resolve()).then(run, run);
    this._queue = next.catch(() => {});
    return next;
  }

  async _session({ keys, asking, gate = null }) {
    let bus;
    try {
      bus = this.loadDbus().sessionBus();
      bus.connection.on("error", (err) => {
        this.logger.log("[RemoteDesktopPaste] D-Bus connection error:", err.message);
      });
    } catch (err) {
      this.logger.log("[RemoteDesktopPaste] No session bus:", err.message);
      return OUTCOME.UNAVAILABLE;
    }

    let sessionHandle = null;
    let startSent = null;
    const restoreToken = asking ? null : this.tokenStore.read();
    if (!asking && !restoreToken) return OUTCOME.NEEDS_PERMISSION;
    try {
      await callWithTimeout("GetId", this.callTimeoutMs, (callback) =>
        bus.invokeDbus({ member: "GetId" }, callback)
      );
      this.appIdRegistration = await registerAppId(bus, this.callTimeoutMs, this.logger);

      const requestTimeoutMs = asking ? this.askTimeoutMs : this.restoreTimeoutMs;
      const request = (member, signature, body, token) =>
        portalRequest(bus, {
          iface: REMOTE_DESKTOP_INTERFACE,
          member,
          signature,
          body,
          token,
          timeoutMs: requestTimeoutMs,
          callTimeoutMs: this.callTimeoutMs,
        });

      const createToken = newToken();
      const created = await request(
        "CreateSession",
        "a{sv}",
        [
          vardict([
            ["handle_token", "s", createToken],
            ["session_handle_token", "s", newToken()],
          ]),
        ],
        createToken
      );
      sessionHandle = readDict(created).get("session_handle");
      if (!sessionHandle) throw new Error("Portal did not return a session handle");

      const selectToken = newToken();
      const selectSent = Date.now();
      await request(
        "SelectDevices",
        "oa{sv}",
        [
          sessionHandle,
          vardict([
            ["handle_token", "s", selectToken],
            ["types", "u", DEVICE_KEYBOARD],
            ["persist_mode", "u", PERSIST_UNTIL_REVOKED],
            ...(restoreToken ? [["restore_token", "s", restoreToken]] : []),
          ]),
        ],
        selectToken
      );
      const selectMs = Date.now() - selectSent;

      const startToken = newToken();
      startSent = Date.now();
      let started;
      try {
        started = await request(
          "Start",
          "osa{sv}",
          [sessionHandle, "", vardict([["handle_token", "s", startToken]])],
          startToken
        );
      } catch (err) {
        if (!asking && err.timedOut) {
          // Closing the session below closes GNOME's window again.
          if (selectMs < this.responsiveMs) {
            // The portal answered at once, then Start hung: GNOME opened its
            // window instead of restoring, so the token is not accepted.
            this.logger.log("[RemoteDesktopPaste] GNOME did not accept the saved permission");
            this.tokenStore.write(null);
            return OUTCOME.NEEDS_PERMISSION;
          }
          // A slow portal all along says nothing about the token: keep it.
          this.logger.log("[RemoteDesktopPaste] The portal is slow; the permission is kept");
          return OUTCOME.FAILED;
        }
        throw err;
      }
      const results = readDict(started);
      const devices = results.get("devices");
      if (devices !== undefined && (Number(devices) & DEVICE_KEYBOARD) === 0) {
        // A grant without a keyboard can never paste, so it is not kept.
        this.tokenStore.write(null);
        throw new Error("The portal granted no keyboard");
      }
      // A token is good for one restore; keep the new one for the next paste.
      const nextToken = results.get("restore_token");
      if (nextToken) this.tokenStore.write(nextToken);

      if (!keys) return OUTCOME.ALLOWED;
      if (gate) {
        if (gate.state === "late") return OUTCOME.LATE;
        gate.state = "pressing";
      }
      const pressed = await this._pressChord(bus, sessionHandle, keys, gate);
      return pressed ? OUTCOME.PASTED : OUTCOME.LATE;
    } catch (err) {
      this.logger.log("[RemoteDesktopPaste] Session failed:", err.message);
      // GNOME's window is a question to the user, and its Cancel answers 2.
      // A paste opens it only for a token GNOME rejected, so a cancel that
      // came after a person could have read it drops that token, or every
      // later dictation would open the window again. A quick 1 or 2 on a
      // paste is the portal failing, and the permission stays.
      const cancelled =
        err.portalResponse === USER_CANCELLED_RESPONSE ||
        err.portalResponse === GNOME_DIALOG_CANCELLED_RESPONSE;
      const answeredByPerson =
        asking || (startSent !== null && Date.now() - startSent >= this.responsiveMs);
      if (cancelled && answeredByPerson) {
        this.tokenStore.write(null);
        return OUTCOME.DECLINED;
      }
      return OUTCOME.FAILED;
    } finally {
      if (sessionHandle) await this._closeSession(bus, sessionHandle);
      try {
        bus.connection.end();
      } catch {}
    }
  }

  /**
   * Press the chord, checking the paste deadline before each key goes down.
   * Returns false when the deadline stopped it; what went down comes up.
   */
  async _pressChord(bus, sessionHandle, keys, gate = null) {
    const down = [];
    try {
      for (const key of keys) {
        if (gate?.expired) {
          this.logger.log(
            "[RemoteDesktopPaste] Deadline passed mid-chord: nothing more is pressed"
          );
          return false;
        }
        down.push(key);
        await this._key(bus, sessionHandle, KEYSYM[key], 1);
        await pause(this.keyGapMs);
      }
    } finally {
      // Every key that went down comes up, even after a failed press: a held
      // Shift would change what the user types next.
      for (const key of down.reverse()) {
        try {
          await this._key(bus, sessionHandle, KEYSYM[key], 0);
        } catch (err) {
          this.logger.log("[RemoteDesktopPaste] Key not released:", err.message);
        }
      }
    }
    return true;
  }

  _key(bus, sessionHandle, keysym, pressed) {
    return callWithTimeout("NotifyKeyboardKeysym", this.callTimeoutMs, (callback) =>
      bus.invoke(
        {
          destination: PORTAL_SERVICE,
          path: PORTAL_PATH,
          interface: REMOTE_DESKTOP_INTERFACE,
          member: "NotifyKeyboardKeysym",
          signature: "oa{sv}iu",
          body: [sessionHandle, vardict(), keysym, pressed],
        },
        callback
      )
    );
  }

  async _closeSession(bus, sessionHandle) {
    try {
      await callWithTimeout("Close", this.callTimeoutMs, (callback) =>
        bus.invoke(
          {
            destination: PORTAL_SERVICE,
            path: sessionHandle,
            interface: SESSION_INTERFACE,
            member: "Close",
          },
          callback
        )
      );
    } catch (err) {
      this.logger.log("[RemoteDesktopPaste] Failed to close session:", err.message);
    }
  }
}

LinuxRemoteDesktopPaste.OUTCOME = OUTCOME;
LinuxRemoteDesktopPaste.KEYSYM = KEYSYM;

module.exports = LinuxRemoteDesktopPaste;

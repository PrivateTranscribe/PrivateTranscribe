// Paste on GNOME Wayland through the XDG RemoteDesktop portal (#196). GNOME
// lets no other program send key presses on Wayland, so this asks the portal
// for a keyboard once, keeps the permission with a restore token, and then
// sends Ctrl+V for each paste.
//
// The flow follows OpenWhispr's resources/linux-fast-paste.c at commit
// 670edcd694dda32031ff0cc8749d41564d1d1f36 (MIT, Copyright (c) 2024 OpenWhispr
// Team; notice in THIRD_PARTY_NOTICES.md), in JavaScript instead of a native
// helper. One session per paste: GNOME shows a "remote control" indicator for
// as long as a session stays open.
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
// With a token the portal answers at once. Without one GNOME shows its
// dialog, which waits on the user.
const REQUEST_TIMEOUT_WITH_TOKEN_MS = 2500;
const REQUEST_TIMEOUT_FIRST_TIME_MS = 60000;
// Lets the compositor see a modifier before the key that needs it.
const KEY_GAP_MS = 20;

const OUTCOME = Object.freeze({
  PASTED: "pasted",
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
  }) {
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
   * clipboard. Never throws; the outcome says what happened.
   *
   * @param {"ctrl+v" | "ctrl+shift+v" | "shift+insert"} [chord]
   */
  async paste(chord = "ctrl+v") {
    const keys = CHORDS[chord];
    if (!keys) throw new Error(`Unknown paste chord "${chord}"`);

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
    try {
      await callWithTimeout("GetId", this.callTimeoutMs, (callback) =>
        bus.invokeDbus({ member: "GetId" }, callback)
      );
      this.appIdRegistration = await registerAppId(bus, this.callTimeoutMs, this.logger);

      const restoreToken = this.tokenStore.read();
      const requestTimeoutMs = restoreToken
        ? REQUEST_TIMEOUT_WITH_TOKEN_MS
        : REQUEST_TIMEOUT_FIRST_TIME_MS;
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

      const startToken = newToken();
      const started = await request(
        "Start",
        "osa{sv}",
        [sessionHandle, "", vardict([["handle_token", "s", startToken]])],
        startToken
      );
      const results = readDict(started);
      // A token is good for one restore; keep the new one for the next paste.
      const nextToken = results.get("restore_token");
      if (nextToken) this.tokenStore.write(nextToken);
      const devices = results.get("devices");
      if (devices !== undefined && (Number(devices) & DEVICE_KEYBOARD) === 0) {
        throw new Error("The portal granted no keyboard");
      }

      await this._pressChord(bus, sessionHandle, keys);
      return OUTCOME.PASTED;
    } catch (err) {
      this.logger.log("[RemoteDesktopPaste] Paste failed:", err.message);
      if (err.portalResponse === USER_CANCELLED_RESPONSE) {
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

  async _pressChord(bus, sessionHandle, keys) {
    for (const key of keys) {
      await this._key(bus, sessionHandle, KEYSYM[key], 1);
      await pause(this.keyGapMs);
    }
    for (const key of [...keys].reverse()) {
      await this._key(bus, sessionHandle, KEYSYM[key], 0);
    }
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

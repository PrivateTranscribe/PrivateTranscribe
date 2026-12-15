/**
 * Tells a real press of a shortcut key from the repeats of a held one: the
 * dictation key, Read Aloud's key and its playback keys.
 *
 * Electron's globalShortcut on Linux sees key presses only. X11 repeats a held
 * key, and every repeat arrives as one more press, so a 1.5 second press in Tap
 * mode started and threw away four recordings (#194). The first repeat comes
 * one repeat delay after the press, the next ones a repeat interval apart
 * (30 to 50 ms). So a fire is a repeat when it comes within the repeat delay of
 * the last press that counted, or right on the heels of the fire before it.
 *
 * A real second press inside the repeat delay is lost too. At the default
 * delays that is a recording under about 0.6 to 0.8 seconds, too short to say
 * anything in. A press after that counts, however many were dropped before.
 */

const { execFile } = require("child_process");

/** Xorg's own default, used where the desktop sets none. GNOME uses 500. */
const DEFAULT_REPEAT_DELAY_MS = 660;
/** Repeats come on a timer, so allow for a late one. */
const MARGIN_MS = 120;
/** Fires closer together than this are a repeat stream; no hand taps that fast. */
const REPEAT_STREAM_MS = 150;

/** "auto repeat delay:  500    repeat rate:  33" in `xset q` -> 500. */
function parseXsetRepeatDelay(output) {
  const match = /auto repeat delay:\s*(\d+)/.exec(String(output || ""));
  if (!match) return null;
  const delay = Number(match[1]);
  return delay > 0 && delay < 5000 ? delay : null;
}

/**
 * Whether the app takes its keys from X11, where held keys repeat: a Linux X11
 * session, or a Wayland one with the app forced onto XWayland. A native
 * Wayland app gets its shortcut from the desktop portal instead, which does
 * not repeat, so no press there is ever dropped.
 */
function takesKeysFromX11({ platform = process.platform, env = process.env, ozonePlatform = "" }) {
  if (platform !== "linux") return false;
  if (ozonePlatform === "x11") return true;
  const wayland =
    String(env.XDG_SESSION_TYPE || "").toLowerCase() === "wayland" || Boolean(env.WAYLAND_DISPLAY);
  return !wayland;
}

/**
 * The X server's repeat delay now, or null if xset fails. On GNOME Wayland,
 * XWayland carries GNOME's own setting, so this is right there too.
 */
function readRepeatDelayMs() {
  return new Promise((resolve) => {
    execFile("xset", ["q"], { timeout: 2000 }, (error, stdout) => {
      resolve(error ? null : parseXsetRepeatDelay(stdout));
    });
  });
}

/**
 * A guard for one key that repeats while held, or null where presses don't
 * repeat. X11 repeats a held key as more presses, and GNOME runs a custom
 * shortcut's command again on every repeat tick (#214): during a 2 s hold on
 * Ubuntu 26.04, 52 calls, the first at the press, the next 500 ms later, then
 * one every 30 ms. Each key needs its own guard.
 */
function createRepeatGuard({ ozonePlatform = "", gnomeShortcuts = false, platform, env } = {}) {
  if (!gnomeShortcuts && !takesKeysFromX11({ platform, env, ozonePlatform })) return null;
  const guard = new KeyRepeatGuard({ readDelay: readRepeatDelayMs });
  guard.refreshRepeatDelay();
  return guard;
}

/** Wraps a key handler so a held key runs it once; with no guard, unchanged. */
function onePerHold(guard, handler) {
  if (!guard) return handler;
  return (...args) => {
    if (!guard.accept()) return undefined;
    return handler(...args);
  };
}

class KeyRepeatGuard {
  constructor({ repeatDelayMs = DEFAULT_REPEAT_DELAY_MS, now = Date.now, readDelay = null } = {}) {
    this.quietMs = repeatDelayMs + MARGIN_MS;
    this.now = now;
    this.readDelay = readDelay;
    this.lastAcceptedAt = null;
    this.lastFireAt = null;
  }

  setRepeatDelay(repeatDelayMs) {
    this.quietMs = repeatDelayMs + MARGIN_MS;
  }

  /** Reads the delay again; a failed read keeps the last known one. */
  refreshRepeatDelay() {
    if (!this.readDelay) return;
    void this.readDelay().then((ms) => {
      if (ms) this.setRepeatDelay(ms);
    });
  }

  /** Call on every fire. True for a real press, false for a repeat. */
  accept() {
    const at = this.now();
    const previousFire = this.lastFireAt;
    this.lastFireAt = at;
    const inRepeatStream = previousFire !== null && at - previousFire < REPEAT_STREAM_MS;
    const inRepeatDelay = this.lastAcceptedAt !== null && at - this.lastAcceptedAt <= this.quietMs;
    if (inRepeatStream || inRepeatDelay) return false;
    this.lastAcceptedAt = at;
    // The app runs for days and the delay is a desktop setting, so it may have
    // changed since the last press. This read is back well before the first
    // repeat, which comes a whole delay after the press.
    this.refreshRepeatDelay();
    return true;
  }
}

module.exports = KeyRepeatGuard;
module.exports.parseXsetRepeatDelay = parseXsetRepeatDelay;
module.exports.readRepeatDelayMs = readRepeatDelayMs;
module.exports.takesKeysFromX11 = takesKeysFromX11;
module.exports.createRepeatGuard = createRepeatGuard;
module.exports.onePerHold = onePerHold;
module.exports.DEFAULT_REPEAT_DELAY_MS = DEFAULT_REPEAT_DELAY_MS;
module.exports.MARGIN_MS = MARGIN_MS;
module.exports.REPEAT_STREAM_MS = REPEAT_STREAM_MS;

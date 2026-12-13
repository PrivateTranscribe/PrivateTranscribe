/**
 * Tells a real press of the dictation key from the repeats of a held one.
 *
 * Electron's globalShortcut on Linux sees key presses only. X11 repeats a held
 * key, and every repeat arrives as one more press, so a 1.5 second press in Tap
 * mode started and threw away four recordings (#194). A repeat follows the
 * press after the repeat delay and the next repeat much sooner, so a press
 * counts only after the key has been quiet for longer than the repeat delay.
 *
 * A second press within that time is lost too. At the default delays that is
 * a recording under about 0.6 to 0.8 seconds, too short to say anything in.
 */

const { execFile } = require("child_process");

/** Xorg's own default, used where the desktop sets none. GNOME uses 500. */
const DEFAULT_REPEAT_DELAY_MS = 660;
/** Repeats come on a timer, so allow for a late one. */
const MARGIN_MS = 120;

/** "auto repeat delay:  500    repeat rate:  33" in `xset q` -> 500. */
function parseXsetRepeatDelay(output) {
  const match = /auto repeat delay:\s*(\d+)/.exec(String(output || ""));
  if (!match) return null;
  const delay = Number(match[1]);
  return delay > 0 && delay < 5000 ? delay : null;
}

let repeatDelayRead = null;

/** The X server's repeat delay, read once per process; the default if xset fails. */
function readRepeatDelayMs() {
  if (!repeatDelayRead) {
    repeatDelayRead = new Promise((resolve) => {
      execFile("xset", ["q"], { timeout: 2000 }, (error, stdout) => {
        resolve((!error && parseXsetRepeatDelay(stdout)) || DEFAULT_REPEAT_DELAY_MS);
      });
    });
  }
  return repeatDelayRead;
}

class KeyRepeatGuard {
  constructor({ repeatDelayMs = DEFAULT_REPEAT_DELAY_MS, now = Date.now } = {}) {
    this.quietMs = repeatDelayMs + MARGIN_MS;
    this.now = now;
    this.lastFireAt = null;
  }

  setRepeatDelay(repeatDelayMs) {
    this.quietMs = repeatDelayMs + MARGIN_MS;
  }

  /** Call on every fire. True for a real press, false for a repeat. */
  accept() {
    const at = this.now();
    const last = this.lastFireAt;
    this.lastFireAt = at;
    return last === null || at - last > this.quietMs;
  }
}

module.exports = KeyRepeatGuard;
module.exports.parseXsetRepeatDelay = parseXsetRepeatDelay;
module.exports.readRepeatDelayMs = readRepeatDelayMs;
module.exports.DEFAULT_REPEAT_DELAY_MS = DEFAULT_REPEAT_DELAY_MS;
module.exports.MARGIN_MS = MARGIN_MS;

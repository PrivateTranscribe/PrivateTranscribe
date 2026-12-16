// Paste on an X11 session (#212, #213): xdotool sends Shift+Insert with the
// text in both selections, as the GNOME Wayland path does.
//
// Measured on Ubuntu 24.04 on Xorg in December 2026, 5 runs out of 5 each, in
// GNOME Text Editor, Firefox, GNOME Terminal at a bash prompt, and an Electron
// app. The routing this replaced asked `xdotool getwindowclassname` for a
// terminal, which xdotool 3.20160805 (Ubuntu 24.04) does not have, so every
// terminal got Ctrl+V and pasted nothing. Shift+Insert needs no window class.
// A multi-line paste into GNOME Terminal arrived as one bracketed paste:
// nothing ran before Enter.
//
// Ctrl+V wrote only the clipboard, and Chromium copied that write into the
// primary selection, which was never given back. Both go back now.
//
// xdotool exiting 0 means the keys were sent, not that the target pasted.

const { spawn } = require("child_process");
const { killProcess } = require("../utils/process");
const LinuxSelectionPaste = require("./linuxSelectionPaste");

const XDOTOOL_TIMEOUT_MS = 2000;
// The keys measured above. --clearmodifiers lifts any modifier the user still
// holds from the dictation key, which would otherwise turn Shift+Insert into
// another shortcut.
const PASTE_KEY_ARGS = ["key", "--clearmodifiers", "shift+Insert"];
// Focus returns to the target window after the app's own windows.
const FOCUS_SETTLE_MS = 50;

/** Whether this session is X11 itself, not Wayland with XWayland. */
function isX11Session(env = process.env) {
  const wayland =
    String(env.XDG_SESSION_TYPE || "").toLowerCase() === "wayland" || Boolean(env.WAYLAND_DISPLAY);
  return !wayland && Boolean(env.DISPLAY);
}

/** Runs xdotool, resolving its exit code and output; never rejects. */
function runXdotool(args, timeoutMs = XDOTOOL_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let proc;
    try {
      proc = spawn("xdotool", args);
    } catch (err) {
      resolve({ code: null, stdout, stderr: err.message });
      return;
    }
    const timer = setTimeout(() => {
      killProcess(proc, "SIGKILL");
      done({ code: null, stdout, stderr: `timed out after ${timeoutMs} ms` });
    }, timeoutMs);
    proc.stdout?.on("data", (data) => (stdout += data.toString()));
    proc.stderr?.on("data", (data) => (stderr += data.toString()));
    proc.on("error", (err) => done({ code: null, stdout, stderr: err.message }));
    proc.on("close", (code) => done({ code, stdout, stderr }));
  });
}

class X11Paste extends LinuxSelectionPaste {
  /**
   * @param {object} options
   * @param {object} options.clipboard Electron's clipboard
   * @param {number} options.restoreDelayMs wait before the selections go back
   * @param {(snapshot: object) => Promise<void>} options.restoreClipboard
   * @param {(args: string[]) => Promise<{code: number|null, stdout: string, stderr: string}>} [options.run]
   */
  constructor({
    clipboard,
    restoreDelayMs,
    restoreClipboard,
    logger,
    run = runXdotool,
    wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }) {
    super({ clipboard, restoreDelayMs, restoreClipboard, logger, logTag: "[X11Paste]" });
    this.run = run;
    this.wait = wait;
  }

  /**
   * The text is already on the clipboard; `snapshot` is what the clipboard
   * held before and `primaryBefore` what the primary selection held (see
   * readPrimary). Resolves the delivery result the renderer reads.
   */
  async paste(text, snapshot, primaryBefore = null) {
    ({ snapshot, primaryBefore } = this._takeHeld(snapshot, primaryBefore));
    await this._writePrimary(text);

    // The focused window now, so the keys reach it even if one of the app's
    // windows takes the focus meanwhile.
    const active = await this.run(["getactivewindow"]);
    const windowId = active.code === 0 ? active.stdout.trim() : "";
    const args = /^\d+$/.test(windowId)
      ? ["windowactivate", "--sync", windowId, ...PASTE_KEY_ARGS]
      : PASTE_KEY_ARGS;

    await this.wait(FOCUS_SETTLE_MS);
    const sent = await this.run(args);
    if (sent.code !== 0) {
      this.logger.warn(`${this.logTag} Paste keys not sent`, {
        code: sent.code,
        stderr: sent.stderr.trim(),
      });
      // The text stays in both selections for the user's own paste.
      return {
        delivered: false,
        dispatched: false,
        clipboardPreserved: true,
        fallback: "clipboard",
        fallbackReason: "xdotool-failed",
        method: "xdotool-shift-insert",
        enterSent: false,
      };
    }

    this.logger.log(`${this.logTag} Paste keys sent`, { windowId: windowId || null });
    this._arm({ text, snapshot, primaryBefore, timer: null });
    return {
      delivered: true,
      dispatched: true,
      method: "xdotool-shift-insert",
      enterSent: false,
    };
  }
}

X11Paste.isX11Session = isX11Session;
X11Paste.PASTE_KEY_ARGS = PASTE_KEY_ARGS;

module.exports = X11Paste;

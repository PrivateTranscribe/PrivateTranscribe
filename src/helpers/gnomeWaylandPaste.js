// Paste on GNOME under Wayland (#196), through GNOME's RemoteDesktop portal.
//
// GNOME lets no app send key presses on Wayland, and tells no app which
// window has focus, so the app cannot pick Ctrl+V or a terminal's
// Ctrl+Shift+V. Shift+Insert pastes everywhere measured on Ubuntu 26.04 in
// December 2026, as long as the text is in both selections:
// - Text Editor and Firefox paste the clipboard on Shift+Insert.
// - Ptyxis, the default terminal, pastes the primary selection on Shift+Insert,
//   and treats Ctrl+V as bash's quoted-insert.
// Both selections reach other apps only from an XWayland window: Electron's
// write from native Wayland never leaves the app (Chromium needs an input
// serial the app doesn't have after a global key). The launcher runs the app
// under XWayland on GNOME for that reason.
//
// Both selections go back to what they held once the target has read them,
// each only while it still holds the dictated text. A Firefox still loading
// can read late: at the 200 ms the other Linux paths wait, it pasted the old
// text in about one run in six, so this path waits longer.
// A paste that can't be sent leaves the text in both selections, and the app
// says why and to press Shift+Insert.

const fs = require("fs");
const path = require("path");
const LinuxRemoteDesktopPaste = require("./linuxRemoteDesktopPaste");

const { OUTCOME } = LinuxRemoteDesktopPaste;
const STATE_FILE = "gnome-remote-desktop.json";

/** Whether this session is GNOME on Wayland, whichever backend the app uses. */
function isGnomeWaylandSession(env = process.env) {
  const wayland =
    String(env.XDG_SESSION_TYPE || "").toLowerCase() === "wayland" || Boolean(env.WAYLAND_DISPLAY);
  const desktop = [env.XDG_CURRENT_DESKTOP, env.XDG_SESSION_DESKTOP, env.DESKTOP_SESSION]
    .filter(Boolean)
    .join(":")
    .toLowerCase();
  return wayland && desktop.includes("gnome");
}

/**
 * Keeps GNOME's restore token and whether the user cancelled GNOME's window,
 * in userData. The token lets the app paste without asking again; it works
 * only for this app.
 */
function createStateStore(file) {
  const read = () => {
    try {
      const state = JSON.parse(fs.readFileSync(file, "utf8"));
      return state && typeof state === "object" ? state : {};
    } catch {
      return {};
    }
  };
  const write = (state) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
    } catch {}
  };
  return {
    read,
    tokenStore: {
      read: () => (typeof read().restoreToken === "string" ? read().restoreToken : null),
      write: (token) => write({ ...read(), restoreToken: token || null }),
    },
    setDeclined: (declined) => write({ ...read(), declined: Boolean(declined) }),
  };
}

class GnomeWaylandPaste {
  /**
   * @param {object} options
   * @param {string} options.stateFile where the restore token is kept
   * @param {object} options.clipboard Electron's clipboard
   * @param {number} options.restoreDelayMs wait before the selections go back
   * @param {(snapshot: object) => Promise<void>} options.restoreClipboard
   * @param {() => boolean} options.isXWayland whether this app runs under
   *   XWayland, as the launcher starts it
   * @param {() => boolean} [options.hasXServer] whether GNOME runs an X
   *   server (XWayland) this session, which the launcher needs
   */
  constructor({
    stateFile,
    clipboard,
    restoreDelayMs,
    restoreClipboard,
    isXWayland,
    hasXServer = () => true,
    logger = { log() {}, warn() {} },
    createPaster = (tokenStore) => new LinuxRemoteDesktopPaste({ tokenStore, logger }),
  }) {
    this.isXWayland = isXWayland;
    this.hasXServer = hasXServer;
    this.state = createStateStore(stateFile);
    this.clipboard = clipboard;
    this.restoreDelayMs = restoreDelayMs;
    this.restoreClipboard = restoreClipboard;
    this.logger = logger;
    this.paster = createPaster(this.state.tokenStore);
    // The restore still waiting, if a paste was sent less than
    // restoreDelayMs ago.
    this._pending = null;
    // A restore beforePaste stopped, for the paste that follows to take over.
    this._held = null;
    // A restore under way: it reads and writes both selections.
    this._restoring = null;
  }

  /** What Settings and setup show: allowed, cancelled, or not asked yet. */
  getState() {
    const state = this.state.read();
    return {
      allowed: typeof state.restoreToken === "string" && state.restoreToken.length > 0,
      declined: state.declined === true,
    };
  }

  /**
   * Opens GNOME's Remote Desktop window. Only from a button the user pressed.
   * `outcome` is GNOME's answer; "allowed" with `allowed: false` means GNOME
   * said yes without a token to remember it by.
   */
  async requestPermission() {
    const outcome = await this.paster.requestPermission();
    if (outcome === OUTCOME.ALLOWED) this.state.setDeclined(false);
    if (outcome === OUTCOME.DECLINED) this.state.setDeclined(true);
    return { ...this.getState(), outcome };
  }

  /**
   * The primary selection as it is now, or null. Read it before writing the
   * clipboard: on X11 Chromium copies every clipboard write into the primary.
   */
  async readPrimary() {
    try {
      return await this.clipboard.selection.readText();
    } catch (err) {
      this.logger.log("[GnomeWaylandPaste] Primary selection not read:", err.message);
      return null;
    }
  }

  /**
   * The text is already on the clipboard; `snapshot` is what the clipboard
   * held before and `primaryBefore` what the primary selection held (see
   * readPrimary). Resolves the delivery result the renderer reads.
   */
  async paste(text, snapshot, primaryBefore = null) {
    // Started without the launcher (a dev run, the binary itself, or
    // --ozone-platform=wayland), the app's clipboard never reaches the target,
    // and Shift+Insert would paste what the target held before. No other app
    // can read that clipboard either, so the text is not "copied": History,
    // or the toast that shows the words, is all the user has.
    if (!this.isXWayland()) {
      this.logger.log("[GnomeWaylandPaste] Native Wayland window: nothing pressed");
      return {
        delivered: false,
        dispatched: false,
        clipboardPreserved: false,
        clipboardUnreachable: true,
        fallback: "history",
        // Without an X server the launcher cannot pick XWayland either.
        fallbackReason: this.hasXServer() ? "native-wayland" : "no-xwayland",
        method: "gnome-remote-desktop",
        enterSent: false,
      };
    }

    // A dictation inside the previous one's wait: beforePaste stopped that
    // restore, or it could fire before this target reads. What the user had
    // before the first dictation goes back instead of its text.
    this._stopPending();
    const held = this._held;
    this._held = null;
    if (held) {
      if (snapshot && snapshot.text === held.text) snapshot = held.snapshot;
      if (primaryBefore === held.text) primaryBefore = held.primaryBefore;
    }

    try {
      // Chromium's clipboard write already did this on X11; it costs nothing.
      await this.clipboard.selection.writeText(text);
    } catch (err) {
      this.logger.log("[GnomeWaylandPaste] Primary selection not written:", err.message);
    }

    const outcome = await this.paster.paste("shift+insert");
    if (outcome !== OUTCOME.PASTED) {
      // The text stays in both selections for the user's own Ctrl+V.
      return {
        delivered: false,
        dispatched: false,
        clipboardPreserved: true,
        fallback: "clipboard",
        fallbackReason:
          outcome === OUTCOME.NEEDS_PERMISSION ? "gnome-permission" : `gnome-${outcome}`,
        method: "gnome-remote-desktop",
        enterSent: false,
      };
    }

    // The target reads the selections after the keys arrive, so they go back
    // only after restoreDelayMs.
    this._arm({ text, snapshot, primaryBefore, timer: null });
    return {
      delivered: true,
      dispatched: true,
      method: "gnome-remote-desktop",
      enterSent: false,
    };
  }

  /**
   * Call before the clipboard is snapshotted for the next paste. A restore
   * still waiting is stopped and held for that paste, and one under way is
   * waited out, so the snapshot sees neither half-restored selections nor a
   * restore that lands after the new text is written. Back-to-back
   * dictations wait for no timer.
   */
  async beforePaste() {
    this._stopPending();
    if (this._restoring) await this._restoring;
  }

  /** The paste beforePaste prepared for never came: the held restore goes ahead. */
  resumeHeld() {
    const held = this._held;
    this._held = null;
    if (held) this._arm(held);
  }

  _stopPending() {
    const pending = this._pending;
    if (!pending) return;
    clearTimeout(pending.timer);
    this._pending = null;
    // A restore stopped earlier for the same text keeps its older snapshot.
    if (!this._held) this._held = pending;
  }

  _arm(record) {
    record.timer = setTimeout(() => {
      if (this._pending === record) this._pending = null;
      const run = this._restore(record).finally(() => {
        if (this._restoring === run) this._restoring = null;
      });
      this._restoring = run;
    }, this.restoreDelayMs);
    this._pending = record;
  }

  /**
   * Gives each selection back, but only while it still holds the dictated
   * text: something the user copied or selected since then stays.
   */
  async _restore(record) {
    const { text, snapshot, primaryBefore } = record;
    try {
      const clipboardNow = await this.clipboard.readText();
      const primaryNow = await this.clipboard.selection.readText();
      if (clipboardNow === text) {
        await this.restoreClipboard(snapshot);
        // On X11 that write replaced the primary selection too, so the primary
        // gets back what it held a moment ago: the user's own selection, or
        // what it held before the dictation.
        const primary = primaryNow === text ? primaryBefore : primaryNow;
        if (primary !== null) await this.clipboard.selection.writeText(primary);
      } else if (primaryNow === text && primaryBefore !== null) {
        await this.clipboard.selection.writeText(primaryBefore);
      }
    } catch (err) {
      this.logger.log("[GnomeWaylandPaste] Selections not restored:", err.message);
    }
  }
}

GnomeWaylandPaste.STATE_FILE = STATE_FILE;
GnomeWaylandPaste.isGnomeWaylandSession = isGnomeWaylandSession;

module.exports = GnomeWaylandPaste;

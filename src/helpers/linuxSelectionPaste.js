// The Linux pastes that send Shift+Insert with the text in both selections:
// GNOME Wayland through GNOME's portal (gnomeWaylandPaste.js) and X11 through
// xdotool (x11Paste.js). Shift+Insert pastes the clipboard in most apps and
// the primary selection in many terminals, so both selections hold the text.
//
// Both selections go back to what they held once the target has read them,
// each only while it still holds the dictated text. A copy of that text the user
// asked for stays on the clipboard (keepCopy). On X11 Chromium copies
// every clipboard write into the primary selection too, so the primary is
// read before the clipboard is written (readPrimary).

class LinuxSelectionPaste {
  /**
   * @param {object} options
   * @param {object} options.clipboard Electron's clipboard
   * @param {number} options.restoreDelayMs wait before the selections go back
   * @param {(snapshot: object) => Promise<void>} options.restoreClipboard
   * @param {string} options.logTag prefix for log lines
   */
  constructor({ clipboard, restoreDelayMs, restoreClipboard, logger, logTag }) {
    this.clipboard = clipboard;
    this.restoreDelayMs = restoreDelayMs;
    this.restoreClipboard = restoreClipboard;
    this.logger = logger || { log() {}, warn() {} };
    this.logTag = logTag;
    // The restore still waiting, if a paste was sent less than
    // restoreDelayMs ago.
    this._pending = null;
    // A restore beforePaste stopped, for the paste that follows to take over.
    this._held = null;
    // A restore under way: it reads and writes both selections.
    this._restoring = null;
  }

  /**
   * The primary selection as it is now, or null. Read it before writing the
   * clipboard: on X11 Chromium copies every clipboard write into the primary.
   */
  async readPrimary() {
    try {
      return await this.clipboard.selection.readText();
    } catch (err) {
      this.logger.log(`${this.logTag} Primary selection not read:`, err.message);
      return null;
    }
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

  /**
   * The user asked for `text` on the clipboard, such as with "Copy to clipboard"
   * on. A restore still waiting for that text then gives back the primary only
   * (#225). Resolves true when the clipboard already holds the text: writing it
   * again could reach the target while it is still reading.
   */
  async keepCopy(text) {
    if (this._restoring) await this._restoring;
    const pending = this._pending;
    if (!pending || pending.text !== text) return false;
    pending.keepClipboard = true;
    try {
      return (await this.clipboard.readText()) === text;
    } catch {
      return false;
    }
  }

  /**
   * A dictation inside the previous one's wait: beforePaste stopped that
   * restore, or it could fire before this target reads. What the user had
   * before the first dictation goes back instead of its text.
   */
  _takeHeld(snapshot, primaryBefore) {
    this._stopPending();
    const held = this._held;
    this._held = null;
    if (held) {
      if (snapshot && snapshot.text === held.text && !held.keepClipboard) snapshot = held.snapshot;
      if (primaryBefore === held.text) primaryBefore = held.primaryBefore;
    }
    return { snapshot, primaryBefore };
  }

  /** Puts the text in the primary selection too. */
  async _writePrimary(text) {
    try {
      // Chromium's clipboard write already did this on X11; it costs nothing.
      await this.clipboard.selection.writeText(text);
    } catch (err) {
      this.logger.log(`${this.logTag} Primary selection not written:`, err.message);
    }
  }

  _stopPending() {
    const pending = this._pending;
    if (!pending) return;
    clearTimeout(pending.timer);
    this._pending = null;
    // A restore stopped earlier for the same text keeps its older snapshot.
    if (!this._held) this._held = pending;
  }

  /** The target reads the selections after the keys arrive, so they go back after restoreDelayMs. */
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
   *
   * When the primary couldn't be read before the paste (primaryBefore null),
   * it keeps the dictated text on purpose: what it held is unknown, and an
   * empty write would still take the selection from the app that owned it.
   */
  async _restore(record) {
    const { text, snapshot, primaryBefore } = record;
    try {
      const clipboardNow = await this.clipboard.readText();
      const primaryNow = await this.clipboard.selection.readText();
      if (clipboardNow === text && !record.keepClipboard) {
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
      this.logger.log(`${this.logTag} Selections not restored:`, err.message);
    }
  }
}

module.exports = LinuxSelectionPaste;

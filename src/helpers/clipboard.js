const { clipboard, ClipboardItem, app } = require("electron");
const { spawn, spawnSync } = require("child_process");
const { performance } = require("perf_hooks");
const { killProcess } = require("../utils/process");
const debugLogger = require("./debugLogger");
const { snapshotClipboard, restoreClipboard } = require("./clipboardSnapshot");
const GnomeWaylandPaste = require("./gnomeWaylandPaste");
const X11Paste = require("./x11Paste");
const { WindowsPasteDiagnostics, STAGES } = require("./windowsPasteDiagnostics");
const path = require("path");
const {
  assertWindowsFastPasteSucceeded,
  parseWindowsFastPasteOutput,
  PASTE_EVIDENCE_ABSENT,
  PASTE_EVIDENCE_NONE,
  resolveWindowsFastPasteExecutable,
} = require("./windowsPasteTarget");

// Cache TTL constants - these mirror CACHE_CONFIG.AVAILABILITY_CHECK_TTL in src/config/constants.ts
const CACHE_TTL_MS = 30000;

const getLinuxDesktopEnv = () =>
  [process.env.XDG_CURRENT_DESKTOP, process.env.XDG_SESSION_DESKTOP, process.env.DESKTOP_SESSION]
    .filter(Boolean)
    .join(":")
    .toLowerCase();

const isGnomeDesktop = (desktopEnv) => desktopEnv.includes("gnome");

const getLinuxSessionInfo = () => {
  const isWayland =
    (process.env.XDG_SESSION_TYPE || "").toLowerCase() === "wayland" ||
    !!process.env.WAYLAND_DISPLAY;
  const xwaylandAvailable = isWayland && !!process.env.DISPLAY;
  const desktopEnv = getLinuxDesktopEnv();
  const isGnome = isWayland && isGnomeDesktop(desktopEnv);

  return { isWayland, xwaylandAvailable, desktopEnv, isGnome };
};

// Platform-specific paste delays (ms before simulating keystroke)
// Each platform has different timing requirements based on their paste mechanism
const PASTE_DELAYS = {
  darwin: 50, // macOS: AppleScript keystroke is async, needs time for clipboard to settle
  // Windows native helper: none. The clipboard write has finished when its
  // promise resolves, and the helper takes tens of ms to start before it
  // sends Ctrl+V, so a wait here only delayed every paste.
  win32_fastpaste: 0,
  linux: 50, // Linux: Allow time for focus to return to target window on X11
};

// Ctrl+V never lands sooner than this after the clipboard write resolved.
// Clipboard history, clipboard managers and remote-desktop or VM clipboard sync
// open the clipboard right after a write, and a target that cannot open it
// pastes nothing or the previous text. The helper's own start usually covers
// it, so the helper is passed only what is left, and waits that remainder
// plus, at most 100 ms, for no other window to hold the clipboard open.
const WINDOWS_CLIPBOARD_FLOOR_MS = 30;

// Platform-specific clipboard restoration delays (ms after paste completes)
// Ensures paste is fully processed before restoring original clipboard content
const RESTORE_DELAYS = {
  darwin: 100, // macOS: AppleScript needs time to complete keystroke
  win32_fastpaste: 80, // Windows native helper: allow time for paste processing
  win32_terminal: 250, // Terminal hosts process bracketed paste asynchronously
  linux: 200, // Linux: X11 event queue processing takes longer
  // GNOME Wayland portal paste. On Ubuntu 26.04 a Firefox still loading got
  // the restored old text in about one run in six at 200 ms; its text landed up
  // to 180 ms after the key press over 32 runs, and 1,000 ms got every paste
  // right. The restore skips any selection the user changed meanwhile, so a
  // long wait is safe.
  linux_gnome_wayland: 1000,
  // X11's Shift+Insert paste waits as long, with the same skip-if-changed.
  linux_x11: 1000,
};

// Legacy constant for backward compatibility (used by macOS)
const PASTE_DELAY_MS = PASTE_DELAYS.darwin;

/** Durations between paste stage marks, in ms; null where a stage did not run. */
function summarizePasteMarks(marks) {
  const span = (from, to) =>
    Number.isFinite(marks[from]) && Number.isFinite(marks[to])
      ? Math.round(marks[to] - marks[from])
      : null;
  return {
    snapshotMs: span("started", "snapshotted"),
    clipboardWriteMs: span("snapshotted", "written"),
    waitBeforeHelperMs: span("written", "helperStarted"),
    helperToCtrlVMs: span("helperStarted", "ctrlVSent"),
    helperExitMs: span("helperStarted", "helperExited"),
    restoreWaitMs: span("helperExited", "done"),
    // Inside the helper, from its own stage lines: process start, the target
    // window's class and process name, the text it compares against (stdin,
    // or the clipboard on an old helper), and the read of the target field
    // before Ctrl+V.
    helperStartMs: span("helperStarted", "helper:started"),
    helperWindowMs: span("helper:started", "helper:clipboard"),
    helperTextMs: span("helper:clipboard", "helper:accessibility"),
    helperFieldReadMs: span("helper:accessibility", "helper:gate"),
    // The floor after the clipboard write, then the wait for no other window
    // to hold the clipboard open.
    helperGateMs: span("helper:gate", "helper:input"),
    ctrlVAtMs: span("started", "ctrlVSent"),
    totalMs: span("started", "done"),
  };
}

class ClipboardManager {
  constructor() {
    this.accessibilityCache = { value: null, expiresAt: 0 };
    this.commandAvailabilityCache = new Map();
    this.fastPastePath = null;
    this.fastPasteChecked = false;
    this._linuxRestoreTimer = null;
    this.pasteDiagnostics = new WindowsPasteDiagnostics(() =>
      path.join(app.getPath("userData"), "logs")
    );
  }

  // Get path to the native fast paste helper (Windows only)
  getFastPastePath() {
    if (this.fastPasteChecked) {
      return this.fastPastePath;
    }

    this.fastPasteChecked = true;

    if (process.platform !== "win32") {
      return null;
    }

    this.fastPastePath = resolveWindowsFastPasteExecutable();
    if (this.fastPastePath) {
      this.safeLog(`✅ Found fast paste helper at: ${this.fastPastePath}`);
    }
    return this.fastPastePath;
  }

  getWindowsPasteStatus() {
    if (process.platform !== "win32") {
      return { available: false, reason: "Not Windows" };
    }
    const fastPastePath = this.getFastPastePath();
    return {
      available: !!fastPastePath,
      path: fastPastePath,
    };
  }

  // Safe logging method - only log in development
  safeLog(...args) {
    if (process.env.NODE_ENV === "development") {
      try {
        console.log(...args);
      } catch (error) {
        // Silently ignore EPIPE errors in logging
        if (error.code !== "EPIPE") {
          process.stderr.write(`Log error: ${error.message}\n`);
        }
      }
    }
  }

  // Check if a command exists on the system (cached).
  // Uses `which` as a separate process argument - never via shell string interpolation -
  // to eliminate any risk of command injection through the cmd value.
  commandExists(cmd) {
    const now = Date.now();
    const cached = this.commandAvailabilityCache.get(cmd);
    if (cached && now < cached.expiresAt) {
      return cached.exists;
    }

    // Allowlist: command names must be simple identifiers (letters, digits, hyphens, underscores).
    // Reject anything that looks like a path or contains shell metacharacters.
    if (!/^[a-zA-Z0-9_-]+$/.test(cmd)) {
      this.commandAvailabilityCache.set(cmd, { exists: false, expiresAt: now + CACHE_TTL_MS });
      return false;
    }

    try {
      // Pass cmd as a distinct argument to `which` - no shell involved.
      const res = spawnSync("which", [cmd], {
        stdio: "ignore",
        timeout: 1000,
        maxBuffer: 1024 * 1024,
      });
      const exists = !res.error && res.status === 0;
      this.commandAvailabilityCache.set(cmd, { exists, expiresAt: now + CACHE_TTL_MS });
      return exists;
    } catch {
      this.commandAvailabilityCache.set(cmd, { exists: false, expiresAt: now + CACHE_TTL_MS });
      return false;
    }
  }

  _snapshotClipboard() {
    return snapshotClipboard(clipboard);
  }

  /** The GNOME Wayland paste, or null on any other desktop. */
  getGnomeWaylandPaste() {
    if (process.platform !== "linux" || !GnomeWaylandPaste.isGnomeWaylandSession(process.env)) {
      return null;
    }
    if (!this.gnomeWaylandPaste) {
      this.gnomeWaylandPaste = new GnomeWaylandPaste({
        stateFile: path.join(app.getPath("userData"), GnomeWaylandPaste.STATE_FILE),
        clipboard,
        restoreDelayMs: RESTORE_DELAYS.linux_gnome_wayland,
        restoreClipboard: (snapshot) => this._restoreClipboard(snapshot),
        // The launcher passes --ozone-platform=x11 (scripts/lib/linux-launcher.js).
        isXWayland: () =>
          app.commandLine.getSwitchValue("ozone-platform") === "x11" ||
          app.commandLine.getSwitchValue("ozone-platform-hint") === "x11",
        // The launcher picks XWayland only when GNOME runs it (DISPLAY set).
        hasXServer: () => Boolean(process.env.DISPLAY),
        logger: debugLogger,
      });
    }
    return this.gnomeWaylandPaste;
  }

  /** The X11 paste, or null off an X11 session or without xdotool. */
  getX11Paste() {
    if (process.platform !== "linux" || !X11Paste.isX11Session(process.env)) return null;
    // Without xdotool the old routing names the tool to install.
    if (!this.commandExists("xdotool")) return null;
    if (!this.x11Paste) {
      this.x11Paste = new X11Paste({
        clipboard,
        restoreDelayMs: RESTORE_DELAYS.linux_x11,
        restoreClipboard: (snapshot) => this._restoreClipboard(snapshot),
        logger: debugLogger,
      });
    }
    return this.x11Paste;
  }

  _restoreClipboard(snapshot) {
    return restoreClipboard(clipboard, ClipboardItem, snapshot);
  }

  _restoreClipboardAfter(snapshot, delayMs) {
    return new Promise((resolve) => {
      setTimeout(async () => {
        await this._restoreClipboard(snapshot);
        this.safeLog("🔄 Clipboard restored");
        resolve();
      }, delayMs);
    });
  }

  /**
   * @param {string} text
   * @param {{ sendEnter?: boolean }} [options] `sendEnter` presses Enter after
   *   the paste (Agent Mode's spoken "send"). Windows only; the other platforms
   *   paste as before and report `enterSent: false`.
   */
  async pasteText(text, options = {}) {
    const startTime = Date.now();
    const platform = process.platform;
    const sendEnter = options?.sendEnter === true;
    let method = "unknown";
    let deliveryResult = null;
    // Stage boundaries for the dictation timing log, on performance.now().
    const marks = { started: performance.now() };
    const gnomePaste = platform === "linux" ? this.getGnomeWaylandPaste() : null;
    const x11Paste = platform === "linux" && !gnomePaste ? this.getX11Paste() : null;
    // The pastes that put the text in both selections and restore both later.
    const selectionPaste = gnomePaste || x11Paste;
    let selectionPasteCalled = false;

    try {
      // The previous paste's restore must not run between the snapshot and
      // this paste, or the old text would land after the new one.
      if (selectionPaste) await selectionPaste.beforePaste();

      // Save original clipboard content first
      const originalClipboard = await this._snapshotClipboard();
      marks.snapshotted = performance.now();
      this.safeLog(`💾 Saved original clipboard content`, {
        textLength: originalClipboard.text.length,
        formats: Object.keys(originalClipboard.formats),
      });

      // On X11 Chromium copies every clipboard write into the primary
      // selection too, so the primary is read before the write.
      const primaryBefore = selectionPaste ? await selectionPaste.readPrimary() : null;

      // Copy text to clipboard first - this always works
      await clipboard.writeText(text);
      marks.written = performance.now();
      this.safeLog(`📋 Text copied to clipboard (${text.length} chars)`);

      if (platform === "darwin") {
        method = "applescript";
        // Check accessibility permissions first
        this.safeLog("🔍 Checking accessibility permissions for paste operation...");
        const hasPermissions = await this.checkAccessibilityPermissions();

        if (!hasPermissions) {
          this.safeLog("⚠️ No accessibility permissions - text copied to clipboard only");
          const errorMsg =
            "Accessibility permissions required for automatic pasting. Text has been copied to clipboard - please paste manually with Cmd+V.";
          throw new Error(errorMsg);
        }

        this.safeLog("✅ Permissions granted, attempting to paste...");
        await this.pasteMacOS(originalClipboard);
        deliveryResult = { delivered: true, method, enterSent: false };
      } else if (platform === "win32") {
        method = "windows-fast-paste";
        deliveryResult = await this.pasteWindows(originalClipboard, { sendEnter, marks, text });
        // The Windows fallback deliberately leaves the text written above in
        // place. Tell the renderer so it does not reopen/rewrite the clipboard
        // while the target may still be consuming the dispatched Ctrl+V.
        if (deliveryResult?.fallback === "clipboard") {
          deliveryResult.clipboardPreserved = true;
        }
      } else if (gnomePaste) {
        // xdotool reports success on GNOME Wayland while nothing arrives, so
        // GNOME's own portal is the only way in.
        method = "gnome-remote-desktop";
        selectionPasteCalled = true;
        deliveryResult = await gnomePaste.paste(text, originalClipboard, primaryBefore);
      } else if (x11Paste) {
        method = "xdotool-shift-insert";
        selectionPasteCalled = true;
        deliveryResult = await x11Paste.paste(text, originalClipboard, primaryBefore);
      } else {
        method = "linux-tools";
        await this.pasteLinux(originalClipboard);
        deliveryResult = { delivered: true, method, enterSent: false };
      }

      marks.done = performance.now();
      if (deliveryResult) {
        deliveryResult.timings = summarizePasteMarks(marks);
        // Durations only, never the text.
        debugLogger.debug("Paste stages", deliveryResult.timings, "paste");
      }

      // Log successful paste operation timing
      this.safeLog("✅ Paste operation complete", {
        platform,
        method,
        elapsedMs: Date.now() - startTime,
        textLength: text.length,
        sendEnter,
        enterSent: deliveryResult?.enterSent === true,
      });
      return deliveryResult || { delivered: true, method, enterSent: false };
    } catch (error) {
      // The paste beforePaste prepared for never came.
      if (selectionPaste && !selectionPasteCalled) selectionPaste.resumeHeld();
      this.safeLog("❌ Paste operation failed", {
        platform,
        method,
        elapsedMs: Date.now() - startTime,
        error: error.message,
      });
      throw error;
    }
  }

  async pasteMacOS(originalClipboard) {
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        const pasteProcess = spawn("osascript", [
          "-e",
          'tell application "System Events" to keystroke "v" using command down',
        ]);

        let errorOutput = "";
        let hasTimedOut = false;

        pasteProcess.stderr.on("data", (data) => {
          errorOutput += data.toString();
        });

        pasteProcess.on("close", (code) => {
          if (hasTimedOut) return;

          // Clear timeout first
          clearTimeout(timeoutId);

          // Clean up the process reference
          pasteProcess.removeAllListeners();

          if (code === 0) {
            this.safeLog("✅ Text pasted successfully via Cmd+V simulation");
            setTimeout(() => {
              this._restoreClipboard(originalClipboard);
              this.safeLog("🔄 Original clipboard content restored");
            }, 100);
            resolve();
          } else {
            const errorMsg = `Paste failed (code ${code}). Text is copied to clipboard - please paste manually with Cmd+V.`;
            reject(new Error(errorMsg));
          }
        });

        pasteProcess.on("error", (error) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);
          pasteProcess.removeAllListeners();
          const errorMsg = `Paste command failed: ${error.message}. Text is copied to clipboard - please paste manually with Cmd+V.`;
          reject(new Error(errorMsg));
        });

        const timeoutId = setTimeout(() => {
          hasTimedOut = true;
          killProcess(pasteProcess, "SIGKILL");
          pasteProcess.removeAllListeners();
          const errorMsg =
            "Paste operation timed out. Text is copied to clipboard - please paste manually with Cmd+V.";
          reject(new Error(errorMsg));
        }, 3000);
      }, PASTE_DELAY_MS);
    });
  }

  async pasteWindows(originalClipboard, options = {}) {
    // The native helper detects the target window and sends the matching paste
    // chord in one step. It replaced an inline PowerShell probe, which tripped
    // antivirus heuristics because PowerShell submits evaluated script blocks to
    // AMSI for inspection.
    const fastPastePath = this.getFastPastePath();

    if (!fastPastePath) {
      this.pasteDiagnostics.record({ outcome: "missing-helper", dispatched: false });
      this.safeLog("Windows paste helper not found; keeping text on the clipboard");
      return {
        delivered: false,
        // Nothing was sent, so the text is definitely not in the target field.
        evidence: PASTE_EVIDENCE_ABSENT,
        dispatched: false,
        enterSent: false,
        fallback: "clipboard",
        method: "windows-fast-paste",
      };
    }

    try {
      return await this.pasteWithFastPaste(fastPastePath, originalClipboard, options);
    } catch (error) {
      const notConfirmed = error?.code === "WINDOWS_PASTE_NOT_CONFIRMED";
      this.safeLog(
        notConfirmed
          ? "Windows paste was dispatched but not confirmed; keeping text on the clipboard"
          : "Windows paste helper failed; keeping text on the clipboard",
        notConfirmed ? { dispatched: error.dispatched === true } : { error: error.message }
      );
      return {
        delivered: false,
        // A helper that could not read the target reports "none", and the app
        // must then stay quiet rather than claim a paste failure it cannot see.
        evidence: notConfirmed ? error.evidence : PASTE_EVIDENCE_ABSENT,
        dispatched: notConfirmed && error.dispatched === true,
        // An unobservable target (evidence "none") still gets its Enter, so a
        // terminal that could not be read reports what the helper actually did.
        enterSent: notConfirmed && error.enterSent === true,
        fallback: "clipboard",
        method: "windows-fast-paste",
      };
    }
  }

  async pasteWithFastPaste(fastPastePath, originalClipboard, options = {}) {
    return new Promise((resolve, reject) => {
      const pasteDelay = PASTE_DELAYS.win32_fastpaste;
      // The helper compares the target against the text it is given on stdin
      // rather than reading the clipboard back, which saves it a clipboard
      // open and a Windows Forms load before Ctrl+V. The clipboard still holds
      // the same text, written above, because Ctrl+V pastes from it.
      const textForHelper = typeof options?.text === "string" ? options.text : null;
      const helperArgs = [
        ...(textForHelper !== null ? ["--text-stdin"] : []),
        ...(options?.sendEnter === true ? ["--send-enter"] : []),
      ];
      const floorLeftMs = () => {
        const written = options?.marks?.written;
        if (!Number.isFinite(written)) return WINDOWS_CLIPBOARD_FLOOR_MS;
        const left = WINDOWS_CLIPBOARD_FLOOR_MS - (performance.now() - written);
        return Math.max(0, Math.min(WINDOWS_CLIPBOARD_FLOOR_MS, Math.ceil(left)));
      };

      setTimeout(() => {
        let hasTimedOut = false;
        let stdout = "";
        let stderr = "";
        const startTime = Date.now();
        let stage = "unknown";
        let recorded = false;
        const record = (outcome, details = {}) => {
          if (recorded) return;
          recorded = true;
          this.pasteDiagnostics.record({
            ...details,
            outcome,
            stage,
            elapsedMs: Date.now() - startTime,
            dispatched:
              details.dispatched === true || stage === "dispatched" || stage === "observed"
                ? true
                : details.dispatched === false
                  ? false
                  : null,
          });
        };
        // A helper that hangs or crashes after it sent the paste chord has
        // still pasted, so it reports an unconfirmed dispatch instead of
        // telling the user to paste again.
        const helperFailure = (message) => {
          const error = new Error(message);
          if (stage === "dispatched" || stage === "observed") {
            error.code = "WINDOWS_PASTE_NOT_CONFIRMED";
            error.dispatched = true;
            error.evidence = PASTE_EVIDENCE_NONE;
            error.enterSent = false;
          }
          return error;
        };

        this.safeLog(`⚡ Fast paste starting (delay: ${pasteDelay}ms)`, { helperArgs });

        let pasteProcess;
        const marks = options?.marks || {};
        marks.helperStarted = performance.now();
        try {
          pasteProcess = this._spawnFastPaste(fastPastePath, [
            ...helperArgs,
            "--min-delay-ms",
            String(floorLeftMs()),
          ]);
        } catch (error) {
          record("start-error");
          reject(new Error(`Fast paste helper could not start: ${error.message}`));
          return;
        }

        if (pasteProcess.stdin) {
          // A helper that exits before reading (no foreground window) closes
          // the pipe; an unhandled EPIPE here would take down the main process.
          pasteProcess.stdin.on("error", () => {});
          try {
            pasteProcess.stdin.end(
              textForHelper !== null ? Buffer.from(textForHelper, "utf8") : undefined
            );
          } catch (_) {
            // Same: the helper is already gone, and its exit is handled below.
          }
        }

        pasteProcess.stdout?.on("data", (data) => {
          if (stdout.length < 4096) stdout += data.toString();
        });

        let stageBuffer = "";
        pasteProcess.stderr?.on("data", (data) => {
          if (stderr.length < 4096) stderr += data.toString();
          stageBuffer = (stageBuffer + data.toString()).slice(-4096);
          const lines = stageBuffer.split(/\r?\n/);
          stageBuffer = lines.pop();
          for (const line of lines) {
            const candidate = line.replace(/^PT_PASTE_STAGE /, "");
            if (line.startsWith("PT_PASTE_STAGE ") && STAGES.has(candidate)) {
              stage = candidate;
              const stageMark = `helper:${candidate}`;
              if (!marks[stageMark]) marks[stageMark] = performance.now();
            }
            if ((stage === "dispatched" || stage === "observed") && !marks.ctrlVSent)
              marks.ctrlVSent = performance.now();
          }
        });

        pasteProcess.on("close", (code) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);
          marks.helperExited = performance.now();

          const elapsed = Date.now() - startTime;

          if (code !== 0) {
            record("exit-error", { exitCode: code });
            reject(
              helperFailure(
                `Fast paste helper exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`
              )
            );
            return;
          }

          let result;
          try {
            result = assertWindowsFastPasteSucceeded(stdout);
          } catch (error) {
            record("unconfirmed", { ...parseWindowsFastPasteOutput(stdout), exitCode: code });
            reject(error);
            return;
          }
          record("confirmed", { ...result, evidence: "inserted", exitCode: code });
          const restoreDelay = result.isTerminal
            ? RESTORE_DELAYS.win32_terminal
            : RESTORE_DELAYS.win32_fastpaste;

          this.safeLog(`✅ Fast paste success`, {
            elapsedMs: elapsed,
            isTerminal: result.isTerminal,
            windowClass: result.windowClass || "unknown",
            processName: result.processName || "unknown",
            restoreDelayMs: restoreDelay,
            enterSent: result.enterSent,
          });

          this._restoreClipboardAfter(originalClipboard, restoreDelay).then(() =>
            resolve({
              delivered: true,
              method: "windows-fast-paste",
              enterSent: result.enterSent === true,
            })
          );
        });

        pasteProcess.on("error", (error) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);
          record("start-error");
          reject(new Error(`Fast paste helper failed: ${error.message}`));
        });

        const timeoutId = setTimeout(() => {
          hasTimedOut = true;
          record("timeout");
          killProcess(pasteProcess, "SIGKILL");
          pasteProcess.removeAllListeners();
          reject(helperFailure("Fast paste helper timed out"));
        }, 2500);
      }, pasteDelay);
    });
  }

  _spawnFastPaste(fastPastePath, args = []) {
    return spawn(fastPastePath, args, { windowsHide: true });
  }

  async pasteLinux(originalClipboard) {
    const { isWayland, xwaylandAvailable, isGnome } = getLinuxSessionInfo();
    const xdotoolExists = this.commandExists("xdotool");
    const wtypeExists = this.commandExists("wtype");
    const ydotoolExists = this.commandExists("ydotool");

    debugLogger.debug(
      "Linux paste environment",
      {
        isWayland,
        xwaylandAvailable,
        isGnome,
        xdotoolExists,
        wtypeExists,
        ydotoolExists,
        display: process.env.DISPLAY,
        waylandDisplay: process.env.WAYLAND_DISPLAY,
        xdgSessionType: process.env.XDG_SESSION_TYPE,
        xdgCurrentDesktop: process.env.XDG_CURRENT_DESKTOP,
      },
      "clipboard"
    );

    // Get the active window ID before any focus changes
    // This is critical for X11 where our window might briefly take focus
    const getXdotoolActiveWindow = () => {
      if (!xdotoolExists || (isWayland && !xwaylandAvailable)) {
        return null;
      }
      try {
        const result = spawnSync("xdotool", ["getactivewindow"], {
          timeout: 2000,
          maxBuffer: 1024 * 1024,
        });
        if (result.status !== 0) {
          return null;
        }
        return result.stdout.toString().trim() || null;
      } catch {
        return null;
      }
    };

    const getXdotoolWindowClass = (windowId) => {
      if (!xdotoolExists || (isWayland && !xwaylandAvailable)) {
        return null;
      }
      try {
        const args = windowId
          ? ["getwindowclassname", windowId]
          : ["getactivewindow", "getwindowclassname"];
        const result = spawnSync("xdotool", args, {
          timeout: 2000,
          maxBuffer: 1024 * 1024,
        });
        if (result.status !== 0) {
          return null;
        }
        const className = result.stdout.toString().toLowerCase().trim();
        return className || null;
      } catch {
        return null;
      }
    };

    // Capture the target window ID before we potentially lose focus
    const targetWindowId = getXdotoolActiveWindow();
    const xdotoolWindowClass = getXdotoolWindowClass(targetWindowId);

    // Detect if the focused window is a terminal emulator
    // Terminals use Ctrl+Shift+V for paste (since Ctrl+V/C are used for process control)
    const isTerminal = () => {
      // Common terminal emulator class names
      const terminalClasses = [
        "konsole",
        "gnome-terminal",
        "terminal",
        "kitty",
        "alacritty",
        "terminator",
        "xterm",
        "urxvt",
        "rxvt",
        "tilix",
        "terminology",
        "wezterm",
        "foot",
        "st",
        "yakuake",
      ];

      if (xdotoolWindowClass) {
        const isTerminalWindow = terminalClasses.some((term) => xdotoolWindowClass.includes(term));
        if (isTerminalWindow) {
          this.safeLog(`🖥️ Terminal detected via xdotool: ${xdotoolWindowClass}`);
        }
        return isTerminalWindow;
      }

      try {
        // Try kdotool for KDE Wayland (if available)
        if (this.commandExists("kdotool")) {
          // First get the active window ID
          const windowIdResult = spawnSync("kdotool", ["getactivewindow"], {
            timeout: 2000,
            maxBuffer: 1024 * 1024,
          });
          if (windowIdResult.status === 0) {
            const windowId = windowIdResult.stdout.toString().trim();
            // Then get the window class name
            const classResult = spawnSync("kdotool", ["getwindowclassname", windowId], {
              timeout: 2000,
              maxBuffer: 1024 * 1024,
            });
            if (classResult.status === 0) {
              const className = classResult.stdout.toString().toLowerCase().trim();
              const isTerminalWindow = terminalClasses.some((term) => className.includes(term));
              if (isTerminalWindow) {
                this.safeLog(`🖥️ Terminal detected via kdotool: ${className}`);
              }
              return isTerminalWindow;
            }
          }
        }
      } catch (error) {
        // Silent fallback - if detection fails, assume non-terminal
      }
      return false;
    };

    const inTerminal = isTerminal();
    const pasteKeys = inTerminal ? "ctrl+shift+v" : "ctrl+v";

    const canUseWtype = isWayland && !isGnome;
    const canUseYdotool = isWayland;
    const canUseXdotool = isWayland ? xwaylandAvailable && xdotoolExists : xdotoolExists;

    // Define paste tools in preference order based on display server
    // For X11, use windowactivate to ensure correct window receives the keystroke
    // This is critical because PrivateTranscribe's window may briefly take focus during transcription
    const xdotoolArgs = targetWindowId
      ? ["windowactivate", "--sync", targetWindowId, "key", pasteKeys]
      : ["key", pasteKeys];

    if (targetWindowId) {
      this.safeLog(
        `🎯 Targeting window ID ${targetWindowId} for paste (class: ${xdotoolWindowClass})`
      );
    }

    // ydotool uses key codes: 29=LeftCtrl, 42=LeftShift, 47=V
    // Format: keycode:1 (press), keycode:0 (release)
    const ydotoolArgs = inTerminal
      ? ["key", "29:1", "42:1", "47:1", "47:0", "42:0", "29:0"] // Ctrl+Shift+V
      : ["key", "29:1", "47:1", "47:0", "29:0"]; // Ctrl+V

    const candidates = [
      ...(canUseWtype
        ? [
            inTerminal
              ? {
                  cmd: "wtype",
                  args: ["-M", "ctrl", "-M", "shift", "-k", "v", "-m", "shift", "-m", "ctrl"],
                }
              : { cmd: "wtype", args: ["-M", "ctrl", "-k", "v", "-m", "ctrl"] },
          ]
        : []),
      ...(canUseXdotool ? [{ cmd: "xdotool", args: xdotoolArgs }] : []),
      ...(canUseYdotool ? [{ cmd: "ydotool", args: ydotoolArgs }] : []),
    ];

    // Filter to only available tools (this.commandExists is already cached)
    const available = candidates.filter((c) => this.commandExists(c.cmd));

    debugLogger.debug(
      "Available paste tools",
      {
        candidateTools: candidates.map((c) => c.cmd),
        availableTools: available.map((c) => c.cmd),
        targetWindowId,
        xdotoolWindowClass,
        inTerminal,
        pasteKeys,
      },
      "clipboard"
    );

    // Attempt paste with a specific tool
    const pasteWith = (tool) =>
      new Promise((resolve, reject) => {
        // Add small delay on X11 to allow focus to settle
        const delay = isWayland ? 0 : PASTE_DELAYS.linux;

        setTimeout(() => {
          debugLogger.debug(
            "Attempting paste",
            {
              cmd: tool.cmd,
              args: tool.args,
              delay,
              isWayland,
            },
            "clipboard"
          );

          const proc = spawn(tool.cmd, tool.args);
          let stderr = "";
          let stdout = "";

          proc.stderr?.on("data", (data) => {
            stderr += data.toString();
          });

          proc.stdout?.on("data", (data) => {
            stdout += data.toString();
          });

          let timedOut = false;
          const timeoutId = setTimeout(() => {
            timedOut = true;
            killProcess(proc, "SIGKILL");
            debugLogger.warn(
              "Paste tool timed out",
              {
                cmd: tool.cmd,
                timeoutMs: 2000,
              },
              "clipboard"
            );
          }, 2000); // Increased timeout to 2s for windowactivate --sync

          proc.on("close", (code) => {
            if (timedOut) return reject(new Error(`Paste with ${tool.cmd} timed out`));
            clearTimeout(timeoutId);

            if (code === 0) {
              debugLogger.debug("Paste keys sent", { cmd: tool.cmd }, "clipboard");
              // Restore original clipboard after successful paste
              // Delay allows time for X11 to process paste event before clipboard is overwritten
              this._linuxRestoreTimer = setTimeout(
                () => this._restoreClipboard(originalClipboard),
                RESTORE_DELAYS.linux
              );
              resolve();
            } else {
              debugLogger.error(
                "Paste command failed",
                {
                  cmd: tool.cmd,
                  args: tool.args,
                  exitCode: code,
                  stderr: stderr.trim(),
                  stdout: stdout.trim(),
                },
                "clipboard"
              );
              reject(
                new Error(
                  `${tool.cmd} exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`
                )
              );
            }
          });

          proc.on("error", (error) => {
            if (timedOut) return;
            clearTimeout(timeoutId);
            debugLogger.error(
              "Paste command spawn error",
              {
                cmd: tool.cmd,
                error: error.message,
                code: error.code,
              },
              "clipboard"
            );
            reject(error);
          });
        }, delay);
      });

    // Try each available tool in order
    const failedAttempts = [];
    for (const tool of available) {
      try {
        await pasteWith(tool);
        // Exit 0 means the keys went out, not that the target pasted.
        this.safeLog(`✅ Paste keys sent using ${tool.cmd}`);
        debugLogger.info("Paste keys sent", { tool: tool.cmd }, "clipboard");
        return; // Success!
      } catch (error) {
        const failureInfo = {
          tool: tool.cmd,
          args: tool.args,
          error: error?.message || String(error),
        };
        failedAttempts.push(failureInfo);
        this.safeLog(`⚠️ Paste with ${tool.cmd} failed:`, error?.message || error);
        debugLogger.warn("Paste tool failed, trying next", failureInfo, "clipboard");
        // Continue to next tool
      }
    }

    debugLogger.error("All paste tools failed", { failedAttempts }, "clipboard");

    // No `xdotool type` fallback: it typed each newline as Enter, so a
    // multi-line dictation ran line by line at a shell prompt. X11 with
    // xdotool takes the Shift+Insert paste (x11Paste.js) and never gets here.

    // All tools failed - create specific error for renderer to handle
    const failureSummary =
      failedAttempts.length > 0
        ? `\n\nAttempted tools: ${failedAttempts.map((f) => `${f.tool} (${f.error})`).join(", ")}`
        : "";

    let errorMsg;
    if (isWayland) {
      if (isGnome) {
        if (!xwaylandAvailable) {
          errorMsg =
            "Clipboard copied, but GNOME Wayland blocks automatic pasting. Please paste manually with Ctrl+V.";
        } else if (!xdotoolExists) {
          errorMsg =
            "Clipboard copied, but automatic pasting on GNOME Wayland requires xdotool for XWayland apps. Please install xdotool or paste manually with Ctrl+V.";
        } else if (!xdotoolWindowClass) {
          errorMsg =
            "Clipboard copied, but the active app isn't running under XWayland. Please paste manually with Ctrl+V.";
        } else {
          errorMsg =
            "Clipboard copied, but paste simulation failed via XWayland. Please paste manually with Ctrl+V.";
        }
      } else if (!wtypeExists && !xdotoolExists) {
        if (!xwaylandAvailable) {
          errorMsg =
            "Clipboard copied, but automatic pasting on Wayland requires wtype or xdotool. Please install one or paste manually with Ctrl+V.";
        } else {
          errorMsg =
            "Clipboard copied, but automatic pasting on Wayland requires xdotool (recommended for Electron/XWayland apps) or wtype. Please install one or paste manually with Ctrl+V.";
        }
      } else {
        const xdotoolNote =
          xwaylandAvailable && !xdotoolExists
            ? " Consider installing xdotool, which works well with Electron apps running under XWayland."
            : "";
        errorMsg =
          "Clipboard copied, but paste simulation failed on Wayland. Your compositor may not support the virtual keyboard protocol." +
          xdotoolNote +
          " Alternatively, paste manually with Ctrl+V.";
      }
    } else {
      errorMsg =
        "Clipboard copied, but paste simulation failed on X11. Please install xdotool or paste manually with Ctrl+V.";
    }

    const err = new Error(errorMsg + failureSummary);
    err.code = "PASTE_SIMULATION_FAILED";
    err.failedAttempts = failedAttempts;
    debugLogger.error(
      "Throwing paste simulation failed error",
      {
        errorMsg,
        failedAttempts,
        isWayland,
        isGnome,
      },
      "clipboard"
    );
    throw err;
  }

  async checkAccessibilityPermissions() {
    if (process.platform !== "darwin") return true;

    const now = Date.now();
    if (now < this.accessibilityCache.expiresAt && this.accessibilityCache.value !== null) {
      return this.accessibilityCache.value;
    }

    return new Promise((resolve) => {
      // Check accessibility permissions

      const testProcess = spawn("osascript", [
        "-e",
        'tell application "System Events" to get name of first process',
      ]);

      let testOutput = "";
      let testError = "";

      testProcess.stdout.on("data", (data) => {
        testOutput += data.toString();
      });

      testProcess.stderr.on("data", (data) => {
        testError += data.toString();
      });

      testProcess.on("close", (code) => {
        const allowed = code === 0;
        this.accessibilityCache = {
          value: allowed,
          expiresAt: Date.now() + CACHE_TTL_MS,
        };
        if (!allowed) {
          this.showAccessibilityDialog(testError);
        }
        resolve(allowed);
      });

      testProcess.on("error", (error) => {
        this.accessibilityCache = {
          value: false,
          expiresAt: Date.now() + CACHE_TTL_MS,
        };
        resolve(false);
      });
    });
  }

  showAccessibilityDialog(testError) {
    const isStuckPermission =
      testError.includes("not allowed assistive access") ||
      testError.includes("(-1719)") ||
      testError.includes("(-25006)");

    let dialogMessage;
    if (isStuckPermission) {
      dialogMessage = `🔒 PrivateTranscribe needs Accessibility permissions, but it looks like you may have OLD PERMISSIONS from a previous version.

❗ COMMON ISSUE: If you've rebuilt/reinstalled PrivateTranscribe, the old permissions may be "stuck" and preventing new ones.

🔧 To fix this:
1. Open System Settings → Privacy & Security → Accessibility
2. Look for ANY old "PrivateTranscribe" entries and REMOVE them (click the - button)
3. Also remove any entries that say "Electron" or have unclear names
4. Click the + button and manually add the NEW PrivateTranscribe app
5. Make sure the checkbox is enabled
6. Restart PrivateTranscribe

⚠️ This is especially common during development when rebuilding the app.

📝 Without this permission, text will only copy to clipboard (no automatic pasting).

Would you like to open System Settings now?`;
    } else {
      dialogMessage = `🔒 PrivateTranscribe needs Accessibility permissions to paste text into other applications.

📋 Current status: Clipboard copy works, but pasting (Cmd+V simulation) fails.

🔧 To fix this:
1. Open System Settings (or System Preferences on older macOS)
2. Go to Privacy & Security → Accessibility
3. Click the lock icon and enter your password
4. Add PrivateTranscribe to the list and check the box
5. Restart PrivateTranscribe

⚠️ Without this permission, dictated text will only be copied to clipboard but won't paste automatically.

💡 In production builds, this permission is required for full functionality.

Would you like to open System Settings now?`;
    }

    const permissionDialog = spawn("osascript", [
      "-e",
      `display dialog "${dialogMessage}" buttons {"Cancel", "Open System Settings"} default button "Open System Settings"`,
    ]);

    permissionDialog.on("close", (dialogCode) => {
      if (dialogCode === 0) {
        this.openSystemSettings();
      }
    });

    permissionDialog.on("error", (error) => {
      // Permission dialog error - user will need to manually grant permissions
    });
  }

  openSystemSettings() {
    const settingsCommands = [
      ["open", ["x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"]],
      ["open", ["-b", "com.apple.systempreferences"]],
      ["open", ["/System/Library/PreferencePanes/Security.prefPane"]],
    ];

    let commandIndex = 0;
    const tryNextCommand = () => {
      if (commandIndex < settingsCommands.length) {
        const [cmd, args] = settingsCommands[commandIndex];
        const settingsProcess = spawn(cmd, args);

        settingsProcess.on("error", (error) => {
          commandIndex++;
          tryNextCommand();
        });

        settingsProcess.on("close", (settingsCode) => {
          if (settingsCode !== 0) {
            commandIndex++;
            tryNextCommand();
          }
        });
      } else {
        // All settings commands failed, try fallback
        spawn("open", ["-a", "System Preferences"]).on("error", () => {
          spawn("open", ["-a", "System Settings"]).on("error", () => {
            // Could not open settings app
          });
        });
      }
    };

    tryNextCommand();
  }

  async readClipboard() {
    return clipboard.readText();
  }

  /** A copy the user asked for, so a Linux paste's waiting restore must not undo it (#225). */
  async writeClipboard(text) {
    clearTimeout(this._linuxRestoreTimer);
    const selectionPaste = this.gnomeWaylandPaste || this.x11Paste;
    if (await selectionPaste?.keepCopy(text)) return { success: true };
    await clipboard.writeText(text);
    return { success: true };
  }

  /**
   * Check availability of paste tools on the current platform.
   * Returns platform-specific information about paste capability.
   */
  checkPasteTools() {
    const platform = process.platform;

    // macOS uses AppleScript - always available, but needs accessibility permission
    if (platform === "darwin") {
      return {
        platform: "darwin",
        available: true,
        method: "applescript",
        requiresPermission: true,
        tools: [],
      };
    }

    // Windows uses PowerShell SendKeys - always available
    if (platform === "win32") {
      return {
        platform: "win32",
        available: true,
        method: "powershell",
        requiresPermission: false,
        tools: [],
      };
    }

    // GNOME Wayland pastes through GNOME's portal, after the user allows it.
    const gnomePaste = this.getGnomeWaylandPaste();
    if (gnomePaste) {
      return {
        platform: "linux",
        available: true,
        method: "gnome-remote-desktop",
        requiresPermission: true,
        gnomePaste: gnomePaste.getState(),
        isWayland: true,
        tools: [],
      };
    }

    // Linux - check for available paste tools
    const { isWayland, xwaylandAvailable, isGnome } = getLinuxSessionInfo();

    // Check which tools are available
    const tools = [];
    const canUseWtype = isWayland && !isGnome;
    const canUseYdotool = isWayland;
    const canUseXdotool = !isWayland || xwaylandAvailable;

    if (canUseWtype && this.commandExists("wtype")) {
      tools.push("wtype");
    }
    if (canUseXdotool && this.commandExists("xdotool")) {
      tools.push("xdotool");
    }
    if (canUseYdotool && this.commandExists("ydotool")) {
      tools.push("ydotool");
    }

    const available = tools.length > 0;
    let recommendedInstall;
    if (!available) {
      if (!isWayland) {
        recommendedInstall = "xdotool";
      } else if (isGnome) {
        recommendedInstall = xwaylandAvailable ? "xdotool" : undefined;
      } else {
        recommendedInstall = xwaylandAvailable ? "xdotool" : "wtype or xdotool";
      }
    }

    return {
      platform: "linux",
      available,
      method: available ? tools[0] : null,
      requiresPermission: false,
      isWayland,
      xwaylandAvailable,
      tools,
      recommendedInstall,
    };
  }
}

module.exports = ClipboardManager;

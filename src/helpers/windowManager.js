const path = require("path");
const fs = require("fs");
const { app, screen, powerMonitor, BrowserWindow, dialog } = require("electron");
const HotkeyManager = require("./hotkeyManager");
const { createRepeatGuard } = require("./keyRepeatGuard");
const { usesGnomeShortcuts } = require("./gnomeShortcutRegistry");
const { isGnomeXWaylandSession } = require("./linuxDisplay");
const { normalizeActivationMode, shouldUseWindowsNativeListener } = HotkeyManager;
const DragManager = require("./dragManager");
const MenuManager = require("./menuManager");
const DevServerManager = require("./devServerManager");
const debugLogger = require("./debugLogger");
const microphoneAccess = require("./microphoneAccess");
const { applyNavigationGuard } = require("./navigationGuard");
const { keepControlPanelOnScreen } = require("./controlPanelFit");
const { callMicWindowOptions } = require("./callMic");
const { attachRendererCrashRecovery } = require("./rendererCrashRecovery");
const { normalizeControlPanelDestination } = require("./controlPanelNavigation");
const {
  isScreenPointInOverlayRegions,
  normalizeOverlayInteractiveRegions,
} = require("./overlayHitTest");
const { DEV_SERVER_PORT, DEV_SERVER_URL } = DevServerManager;
const isEnvFlagEnabled = (name) => {
  const value = process.env[name];
  if (value === undefined || value === null) return false;
  return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
};

const {
  MAIN_WINDOW_CONFIG,
  CONTROL_PANEL_CONFIG,
  CONTAINER_W,
  CONTAINER_H,
  BUTTON_OFFSET_X,
  BUTTON_OFFSET_Y,
  BUTTON_HALF,
  WindowPositionUtil,
  shouldPersistOverlayMove,
} = require("./windowConfig");

const BUTTON_HIT_TEST_PADDING = 4;
// How long after a display is added, removed or re-measured that a `moved`
// event on the overlay is taken to be the OS shuffling windows, not the user.
// Covers the 2 s metrics debounce plus the 5 s the re-clamp itself ignores.
const DISPLAY_CHANGE_MOVE_IGNORE_MS = 7000;
const BUTTON_HOVER_POLL_MS = 50;
// Shortest gap between two overlay-interactivity re-arms. A wake fires resume,
// unlock-screen and display-metrics changes in a cluster; each re-arm cycles a
// global low-level mouse hook, so the cluster is collapsed into one.
const INTERACTIVITY_REFRESH_COOLDOWN_MS = 3000;
// How long to wait for the renderer to report its first real paint before
// showing the window regardless. Generous enough for a cold start on a slow
// disk, short enough that a broken renderer is never an invisible app.
const CONTROL_PANEL_PAINT_TIMEOUT_MS = 5000;
// A Linux minimised start minimises once the panel has drawn on screen, or after this.
const LINUX_MINIMISE_FALLBACK_MS = 3000;

class WindowManager {
  constructor() {
    this.mainWindow = null;
    this.controlPanelWindow = null;
    this.tray = null;
    this.hotkeyManager = new HotkeyManager();
    this.dragManager = new DragManager();
    this.isQuitting = false;
    this.isMainWindowInteractive = false;
    this.loadErrorShown = false;
    this.windowsPushToTalkAvailable = false;
    this._windowsKeyManagerRef = null;
    this.activationModeCache = "tap";
    this.isMainWindowOverlaySuspended = false;
    this._canRestoreRecordingOverlay = false;
    this.mainWindowRendererReady = false;
    this._overlayStateChangeCallback = null;
    // Overlay visibility mode — the single source of truth for whether the
    // dictation overlay should be on screen. Owned by the main process.
    //   "shown"   — normal, overlay visible
    //   "snoozed" — temporarily hidden (window kept alive), auto-restores at
    //               overlaySnoozeUntil; never persisted across restarts
    //   "off"     — persistently disabled; the window is destroyed to avoid
    //               DWM composition lag, dictation still works via hotkey
    this.overlayMode = "shown";
    this.overlaySnoozeUntil = null;
    this._overlaySnoozeTimer = null;
    this._overlayModeFile = null;
    this.overlaySnapToTaskbar = false;

    // Overlay stability: debounced re-apply always-on-top after blur/focus races.
    // Applies on Windows and Linux (incl. Unity desktop); macOS is exempt - the
    // "floating" panel level is managed reliably by the compositor there.
    this.mainWindowOnTopRepairTimer = null;

    // Position persistence
    this._positionFile = null;
    this._positionSaveTimer = null;
    this._pendingPosition = null;
    this._displayMetricsTimer = null;
    this._interactivityRefreshTimer = null;
    this._powerResumeHandler = null;
    this._powerUnlockHandler = null;
    this._displayMetricsChangedHandler = null;
    this._displayAddedHandler = null;
    this._displayRemovedHandler = null;
    this._overlayRecoveryTimers = new Set();
    this._lastKnownButtonPosition = null;
    this._ignoreOverlayMoveSaveUntil = 0;
    this._hoverInteractivityTimer = null;
    this._hoverProbeWanted = false;
    this._overlayMouseCaptured = null;
    this._lastInteractivityRefreshAt = 0;
    this._deferredInteractivityRefreshTimer = null;
    this._overlayInteractiveRegions = new Map();
    this._overlayDrawnRegions = [];
    this._overlayShapeKey = null;

    this._registerExitHandlers();
    this._loadPersistedOverlayMode();

    app.on("before-quit", () => {
      this.isQuitting = true;
      this._flushPendingOverlayPosition("before-quit");
    });
  }

  _flushPendingOverlayPosition(reason) {
    // Cancel any scheduled debounce so it can't fire after we flush (and null _pendingPosition).
    if (this._positionSaveTimer) {
      clearTimeout(this._positionSaveTimer);
      this._positionSaveTimer = null;
    }

    if (!this._pendingPosition) return;

    try {
      fs.writeFileSync(this._getPositionFile(), JSON.stringify(this._pendingPosition), "utf8");
      debugLogger.info("[Window] Flushed overlay position:", {
        reason,
        position: this._pendingPosition,
      });
    } catch (err) {
      debugLogger.warn("[Window] Failed to flush overlay position:", {
        reason,
        error: err?.message || String(err),
      });
    }

    this._pendingPosition = null;
  }

  _registerExitHandlers() {
    // In dev, the app is often stopped via Ctrl+C, which triggers SIGINT/SIGTERM.
    // Ensure we flush the last known overlay position before exiting.
    const handle = (signal) => {
      try {
        this._flushPendingOverlayPosition(signal);
      } finally {
        // Ensure Electron gets a chance to shutdown cleanly.
        try {
          app.quit();
        } catch {
          // ignore
        }
      }
    };

    process.once("SIGINT", () => handle("SIGINT"));
    process.once("SIGTERM", () => handle("SIGTERM"));
  }

  setWindowsPushToTalkAvailable(available) {
    this.windowsPushToTalkAvailable = available;
  }

  setActivationMode(mode) {
    this.activationModeCache = normalizeActivationMode(mode);
  }

  setOverlayStateChangeCallback(callback) {
    this._overlayStateChangeCallback = typeof callback === "function" ? callback : null;
  }

  _notifyOverlayStateChanged() {
    // Broadcast the current overlay state to every renderer so UI that
    // reflects it (Settings toggle, overlay menu) never drifts out of sync
    // with the main-process source of truth.
    const state = this.getOverlayState();
    for (const win of [this.mainWindow, this.controlPanelWindow]) {
      if (win && !win.isDestroyed()) {
        try {
          win.webContents.send("overlay-state-changed", state);
        } catch {
          // Window may be mid-teardown; the next state change re-broadcasts.
        }
      }
    }

    if (!this._overlayStateChangeCallback) {
      return;
    }

    try {
      this._overlayStateChangeCallback(this.mainWindow);
    } catch (error) {
      debugLogger.debug("[Window] Overlay state callback failed:", error?.message || String(error));
    }
  }

  _notifyOverlayRendererResumed(reason) {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return;
    }

    try {
      this.mainWindow.webContents.send("main-window-shown");
    } catch (error) {
      debugLogger.debug("[Window] Failed to notify overlay renderer resume:", {
        reason,
        error: error?.message || String(error),
      });
    }
  }

  // Distinct from "main-window-shown": fired only for real power resume /
  // screen unlock, so renderers can invalidate audio resources (warm mic
  // stream, audio graph) that Windows silently kills during sleep, without
  // also invalidating them on every ordinary window show.
  _notifySystemResumed(reason) {
    for (const win of [this.mainWindow, this.controlPanelWindow]) {
      if (!win || win.isDestroyed()) {
        continue;
      }
      try {
        win.webContents.send("system-resumed", { reason });
      } catch (error) {
        debugLogger.debug("[Window] Failed to notify renderer of system resume:", {
          reason,
          error: error?.message || String(error),
        });
      }
    }
  }

  _getPositionFile() {
    if (!this._positionFile) {
      this._positionFile = path.join(app.getPath("userData"), "overlay-position.json");
      debugLogger.info("[Window] Overlay position file:", this._positionFile);
    }
    return this._positionFile;
  }

  _loadSavedPosition() {
    // Returns {x, y} as button screen center position, or null.
    try {
      const raw = fs.readFileSync(this._getPositionFile(), "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.x === "number" && typeof parsed.y === "number") {
        if (parsed.v === 2) {
          // v2 format: x,y is the button's screen center position
          debugLogger.info("[Window] Loaded saved overlay position (v2):", parsed);
          return parsed;
        } else {
          // v1 format: x,y is the old 160×160 window top-left.
          // Button center was at (x+80, y+80) in the old BASE window.
          const migrated = { x: parsed.x + 80, y: parsed.y + 80, v: 2 };
          debugLogger.info("[Window] Migrated saved overlay position v1→v2:", {
            from: parsed,
            to: migrated,
          });
          return migrated;
        }
      }

      debugLogger.warn("[Window] Overlay position file invalid, resetting:", parsed);
      try {
        fs.unlinkSync(this._getPositionFile());
      } catch {
        // ignore
      }
    } catch (err) {
      debugLogger.info("[Window] No saved overlay position (yet):", err?.message || err);
      // No saved position or parse error - use default
    }
    return null;
  }

  _scheduleSavePosition(x, y) {
    // x,y is the button's screen center position (v2 format).
    if (Number.isFinite(x) && Number.isFinite(y)) {
      this._lastKnownButtonPosition = { x, y };
    }
    this._pendingPosition = { x, y, v: 2 };

    if (this._positionSaveTimer) {
      clearTimeout(this._positionSaveTimer);
    }
    this._positionSaveTimer = setTimeout(() => {
      this._positionSaveTimer = null;
      const pos = this._pendingPosition;
      this._pendingPosition = null;

      // If we already flushed (or never had a valid position), don't write junk like `null`.
      if (!pos || typeof pos.x !== "number" || typeof pos.y !== "number") {
        return;
      }

      try {
        fs.writeFileSync(this._getPositionFile(), JSON.stringify(pos), "utf8");
      } catch (err) {
        debugLogger.debug("[Window] Failed to save overlay position:", err.message);
      }
    }, 500);
  }

  _constrainOverlayPosition(x, y, width, height, display) {
    const workArea = display.workArea || display.bounds;
    if (this.overlaySnapToTaskbar) {
      return WindowPositionUtil.getTaskbarSnappedPosition(x, y, width, height, display);
    }
    return WindowPositionUtil.clampPosition(x, y, width, height, workArea);
  }

  _sendOverlayDragReset(reason) {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;

    try {
      this.mainWindow.webContents.send("window-drag-reset", { reason });
    } catch (error) {
      debugLogger.debug(
        "[Window] Failed to send overlay drag reset:",
        error?.message || String(error)
      );
    }
  }

  _resetOverlayDragState(reason) {
    this.dragManager.resetDragState();
    this._sendOverlayDragReset(reason);
  }

  _clearOverlayRecoveryTimers() {
    for (const timer of this._overlayRecoveryTimers) {
      clearTimeout(timer);
    }
    this._overlayRecoveryTimers.clear();
  }

  _scheduleOverlayRecovery(reason, delays = [2500, 6000]) {
    this._clearOverlayRecoveryTimers();

    // The staged retries exist because Windows reports the wrong monitor and
    // work area for a while after a wake, so the position has to be re-clamped
    // until the display settles. Interactivity is a different matter: re-arming
    // it means toggling setIgnoreMouseEvents, which on Windows churns a global
    // low-level mouse hook. Doing that once per stage put the app through two or
    // three hook cycles per wake for no benefit — the last stage is the one that
    // runs against the settled display, so only that stage re-arms.
    const lastDelay = delays[delays.length - 1];

    for (const delay of delays) {
      const timer = setTimeout(() => {
        this._overlayRecoveryTimers.delete(timer);
        this._reclampOverlayPosition(`${reason}:${delay}`, {
          preferLastKnownButtonPosition: true,
          persistPosition: false,
        });
        if (delay === lastDelay) {
          this._refreshMainWindowInteractivity(`${reason}:${delay}`);
        }
      }, delay);
      this._overlayRecoveryTimers.add(timer);
    }
  }

  _reclampOverlayPosition(reason, options = {}) {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    const { preferLastKnownButtonPosition = false, persistPosition = true } = options;
    const bounds = this.mainWindow.getBounds();
    const { width, height } = bounds;
    const currentButtonPosition = {
      x: bounds.x + BUTTON_OFFSET_X,
      y: bounds.y + BUTTON_OFFSET_Y,
    };
    const targetButtonPosition =
      preferLastKnownButtonPosition && this._lastKnownButtonPosition
        ? this._lastKnownButtonPosition
        : currentButtonPosition;
    const targetBounds = {
      x: targetButtonPosition.x - BUTTON_OFFSET_X,
      y: targetButtonPosition.y - BUTTON_OFFSET_Y,
    };
    // Use button screen position for display detection (more accurate than window center).
    const display = screen.getDisplayNearestPoint({
      x: targetButtonPosition.x,
      y: targetButtonPosition.y,
    });
    const clamped = this._constrainOverlayPosition(
      targetBounds.x,
      targetBounds.y,
      CONTAINER_W,
      CONTAINER_H,
      display
    );
    // Also correct the size: repeated repositioning on fractional-DPI displays
    // can leave the fixed container a few pixels off, which shifts the
    // bottom-anchored mic button on screen.
    const sizeDrifted = width !== CONTAINER_W || height !== CONTAINER_H;
    if (clamped.x !== bounds.x || clamped.y !== bounds.y || sizeDrifted) {
      debugLogger.info("[Window] Re-clamping overlay after", reason, {
        from: { x: bounds.x, y: bounds.y, width, height },
        to: clamped,
        targetButtonPosition,
        workArea: display.workArea || display.bounds,
        snapToTaskbar: this.overlaySnapToTaskbar,
        persistPosition,
        sizeDrifted,
      });
      if (!persistPosition) {
        this._ignoreOverlayMoveSaveUntil = Date.now() + 5000;
      }
      this.mainWindow.setBounds({
        x: clamped.x,
        y: clamped.y,
        width: CONTAINER_W,
        height: CONTAINER_H,
      });
      if (persistPosition) {
        this._scheduleSavePosition(clamped.x + BUTTON_OFFSET_X, clamped.y + BUTTON_OFFSET_Y);
      }
    } else {
      debugLogger.debug("[Window] Overlay already within bounds after", reason);
    }
    // Always re-enforce z-order after any reclamping — the window may have lost its
    // always-on-top level during sleep/wake or display-metrics changes, which causes
    // it to appear behind the taskbar even if the position is correct.
    this.enforceMainWindowOnTop();
  }

  async createMainWindow(options = {}) {
    const initialShowDelayMs = Math.max(0, Number(options.initialShowDelayMs) || 0);
    const display = screen.getPrimaryDisplay();

    // BrowserWindow starts mouse-interactive. Reset state cached for any previous
    // overlay instance so setMainWindowInteractivity(false) always applies
    // setIgnoreMouseEvents to the newly created transparent window.
    this._overlayMouseCaptured = null;
    this._overlayInteractiveRegions.clear();
    this._overlayDrawnRegions = [];
    this._overlayShapeKey = null;

    const saved = this._loadSavedPosition();
    let position;
    if (saved) {
      // saved.x, saved.y is the button's screen center position (v2 format).
      // Clamp against the display that *contains* the saved button position, not always
      // the primary. Without this, an overlay saved on a secondary monitor gets snapped
      // to the primary display bounds on the next launch, causing it to jump across monitors.
      const btnX = saved.x;
      const btnY = saved.y;
      this._lastKnownButtonPosition = { x: btnX, y: btnY };
      const winX = btnX - BUTTON_OFFSET_X;
      const winY = btnY - BUTTON_OFFSET_Y;
      const savedDisplay = screen.getDisplayNearestPoint({ x: btnX, y: btnY });
      const clamped = this._constrainOverlayPosition(
        winX,
        winY,
        CONTAINER_W,
        CONTAINER_H,
        savedDisplay
      );
      position = { ...clamped, width: CONTAINER_W, height: CONTAINER_H };
    } else {
      const defaultPosition = WindowPositionUtil.getMainWindowPosition(display);
      const constrained = this._constrainOverlayPosition(
        defaultPosition.x,
        defaultPosition.y,
        CONTAINER_W,
        CONTAINER_H,
        display
      );
      position = { ...constrained, width: CONTAINER_W, height: CONTAINER_H };
      this._lastKnownButtonPosition = {
        x: constrained.x + BUTTON_OFFSET_X,
        y: constrained.y + BUTTON_OFFSET_Y,
      };
    }

    this.mainWindow = new BrowserWindow({
      ...MAIN_WINDOW_CONFIG,
      ...position,
      ...(this._usesOverlayShape() && {
        // Read by preload.js, so the page measures itself here and nowhere else.
        webPreferences: {
          ...MAIN_WINDOW_CONFIG.webPreferences,
          additionalArguments: ["--overlay-is-shaped"],
        },
      }),
    });

    // Clicking the overlay gives it focus when we press the call's mute key.
    // Electron's default menu would treat Ctrl+M as Minimize and Ctrl+W as Close.
    if (process.platform === "win32") this.mainWindow.removeMenu();

    this._guardWindowNavigation(this.mainWindow, "dictation overlay");

    // Main window (dictation overlay) should never appear in dock/taskbar
    // On macOS, users access the app via the menu bar tray icon
    // On Windows/Linux, the control panel stays in the taskbar when minimized.
    // This call does nothing on Linux; overlayWindowTraits does the job there.
    this.mainWindow.setSkipTaskbar(true);

    this.setMainWindowInteractivity(false);
    this.registerMainWindowEvents({ initialShowDelayMs });

    // Register load event handlers BEFORE loading to catch all events
    this.mainWindow.webContents.on(
      "did-fail-load",
      async (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) {
          return;
        }
        if (
          process.env.NODE_ENV === "development" &&
          validatedURL &&
          validatedURL.includes(`localhost:${DEV_SERVER_PORT}`)
        ) {
          // Retry connection to dev server
          setTimeout(async () => {
            const isReady = await DevServerManager.waitForDevServer();
            if (isReady) {
              this.mainWindow.reload();
            }
          }, 2000);
        } else {
          this.showLoadFailureDialog("Dictation panel", errorCode, errorDescription, validatedURL);
        }
      }
    );

    this.mainWindow.webContents.on("did-finish-load", () => {
      this.mainWindow.setTitle(MAIN_WINDOW_CONFIG.title);
      this.enforceMainWindowOnTop();
    });

    // A crashed overlay page left dictation dead until the app restarted:
    // the window stayed, but nothing in it answered the hotkey.
    const overlayWindow = this.mainWindow;
    attachRendererCrashRecovery(overlayWindow, {
      label: "Dictation overlay",
      reload: async () => {
        if (this.mainWindow !== overlayWindow || overlayWindow.isDestroyed()) return;
        await this.loadMainWindow();
      },
    });

    // Now load the window content
    await this.loadMainWindow();
    await this.waitForMainWindowRendererReady();
    this.dragManager.setTargetWindow(this.mainWindow);
    this.dragManager.setTaskbarSnapEnabled(this.overlaySnapToTaskbar);
    this.dragManager.setPositionChangeCallback((winX, winY) => {
      this._scheduleSavePosition(winX + BUTTON_OFFSET_X, winY + BUTTON_OFFSET_Y);
    });
    MenuManager.setupMainMenu();

    // Re-clamp the overlay after sleep/wake against the last user-chosen button
    // anchor. Windows can briefly report the wrong monitor/workArea on wake; do
    // not persist those temporary clamps or the overlay drifts after the display settles.
    this._powerResumeHandler = () => {
      // Reset any stuck drag state: if sleep interrupted an active drag the
      // isDragging flag stays true, causing startWindowDrag() to return early and
      // leaving the overlay unmovable after wake.
      this._resetOverlayDragState("resume");
      this._notifyOverlayRendererResumed("resume");
      this._notifySystemResumed("resume");
      this._scheduleOverlayRecovery("resume");
    };
    powerMonitor.on("resume", this._powerResumeHandler);

    this._powerUnlockHandler = () => {
      this._resetOverlayDragState("unlock-screen");
      this._notifyOverlayRendererResumed("unlock-screen");
      this._notifySystemResumed("unlock-screen");
      this._scheduleOverlayRecovery("unlock-screen", [500, 2500, 6000]);
    };
    powerMonitor.on("unlock-screen", this._powerUnlockHandler);

    // Re-clamp whenever the display resolution, scale, or work area changes.
    // Debounce: this event fires many times during sleep/wake and screen on/off while
    // the work area is in flux (taskbar not yet registered, DPI not yet settled).
    // Firing immediately can save a wrong clamped position, which persists across reboots.
    // Wait 2 s after the last event so we act on the final stable work area.
    this._displayMetricsChangedHandler = () => {
      // Open the quiet window now, not after the debounce: the OS has already
      // moved the overlay off a dropped monitor by the time this fires, and
      // that move must not be saved as the user's choice.
      this._ignoreOverlayMoveSaveUntil = Math.max(
        this._ignoreOverlayMoveSaveUntil,
        Date.now() + DISPLAY_CHANGE_MOVE_IGNORE_MS
      );
      if (this._displayMetricsTimer) clearTimeout(this._displayMetricsTimer);
      this._displayMetricsTimer = setTimeout(() => {
        this._displayMetricsTimer = null;
        this._resetOverlayDragState("display-metrics-changed");
        this._reclampOverlayPosition("display-metrics-changed", {
          preferLastKnownButtonPosition: true,
          persistPosition: false,
        });
        this._refreshMainWindowInteractivity("display-metrics-changed");
      }, 2000);
    };
    screen.on("display-metrics-changed", this._displayMetricsChangedHandler);

    this._displayAddedHandler = () => {
      this._displayMetricsChangedHandler();
    };
    this._displayRemovedHandler = () => {
      this._displayMetricsChangedHandler();
    };
    screen.on("display-added", this._displayAddedHandler);
    screen.on("display-removed", this._displayRemovedHandler);
  }

  setMainWindowInteractivity(shouldCapture) {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return;
    }

    if (this._usesOverlayShape()) {
      this._applyOverlayShape();
      return;
    }

    this.isMainWindowInteractive = shouldCapture;
    this._startHoverInteractivityProbe();
    if (shouldCapture) {
      this._setMainWindowMouseCapture(true);
    } else {
      this._refreshHoverInteractivity("set-interactivity");
    }
  }

  _setMainWindowMouseCapture(shouldCapture) {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return;
    }

    if (this._overlayMouseCaptured === shouldCapture) {
      return;
    }

    if (shouldCapture) {
      this.mainWindow.setIgnoreMouseEvents(false);
    } else {
      this.mainWindow.setIgnoreMouseEvents(true, { forward: true });
    }
    this._overlayMouseCaptured = shouldCapture;
  }

  /**
   * On GNOME Wayland the overlay is clickable by its shape, not by the pointer.
   *
   * The hover probe asks where the pointer is. XWayland only knows while the
   * pointer is over an X11 window, so over a Wayland app the button never
   * became clickable (#240).
   */
  _usesOverlayShape() {
    return isGnomeXWaylandSession();
  }

  /**
   * Cut the window to what it draws, so clicks anywhere else reach the app behind.
   *
   * The shape decides both what is drawn and what is clickable. The window must
   * therefore take the mouse all the time: ignoring it leaves one clickable
   * pixel on Linux, and the button would be dead again.
   */
  _applyOverlayShape({ force = false } = {}) {
    const hitBox = BUTTON_HALF + BUTTON_HIT_TEST_PADDING;
    const button = {
      x: BUTTON_OFFSET_X - hitBox,
      y: BUTTON_OFFSET_Y - hitBox,
      width: hitBox * 2,
      height: hitBox * 2,
    };
    // Until the page has measured itself, the button alone.
    const shape = this._overlayDrawnRegions.length > 0 ? this._overlayDrawnRegions : [button];

    const key = JSON.stringify(shape);
    if (!force && key === this._overlayShapeKey) {
      return;
    }
    this._setMainWindowMouseCapture(true);
    this.mainWindow.setShape(shape);
    this._overlayShapeKey = key;
  }

  /** What the overlay draws right now (src/utils/overlayDrawing.ts), in whole pixels. */
  setOverlayDrawnRegions(regions) {
    if (!this.mainWindow || this.mainWindow.isDestroyed() || !this._usesOverlayShape()) {
      return { success: false };
    }

    this._overlayDrawnRegions = normalizeOverlayInteractiveRegions(
      regions,
      this.mainWindow.getContentBounds()
    );
    this._applyOverlayShape();
    return { success: true };
  }

  _isCursorOverOverlayButton() {
    if (!this.mainWindow || this.mainWindow.isDestroyed() || !this.mainWindow.isVisible()) {
      return false;
    }

    const cursor = screen.getCursorScreenPoint();
    const bounds = this.mainWindow.getBounds();
    const dx = cursor.x - (bounds.x + BUTTON_OFFSET_X);
    const dy = cursor.y - (bounds.y + BUTTON_OFFSET_Y);
    const radius = BUTTON_HALF + BUTTON_HIT_TEST_PADDING;
    return dx * dx + dy * dy <= radius * radius;
  }

  setMainWindowInteractiveRegions(source, regions) {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return { success: false };
    }

    const sourceKey = typeof source === "string" ? source.slice(0, 64) : "unknown";
    const normalizedRegions = normalizeOverlayInteractiveRegions(
      regions,
      this.mainWindow.getContentBounds()
    );

    if (normalizedRegions.length > 0) {
      this._overlayInteractiveRegions.set(sourceKey, normalizedRegions);
    } else {
      this._overlayInteractiveRegions.delete(sourceKey);
    }

    // The shape comes from what is drawn, and everything clickable is.
    if (this._usesOverlayShape()) {
      return { success: true };
    }

    this._startHoverInteractivityProbe();
    this._refreshHoverInteractivity("interactive-regions");

    return { success: true };
  }

  _isCursorOverOverlayInteractiveRegion() {
    if (!this.mainWindow || this.mainWindow.isDestroyed() || !this.mainWindow.isVisible()) {
      return false;
    }

    return isScreenPointInOverlayRegions(
      screen.getCursorScreenPoint(),
      this.mainWindow.getContentBounds(),
      this._overlayInteractiveRegions.values()
    );
  }

  _refreshHoverInteractivity(reason) {
    try {
      // Poll real interactive regions instead of trusting renderer hover state.
      // The transparent/glow area remains click-through in the 400x500 window,
      // including when a toast is visible or mouse-leave was missed.
      const shouldCapture =
        this.dragManager.isDragActive() ||
        this._isCursorOverOverlayButton() ||
        this._isCursorOverOverlayInteractiveRegion();
      this.isMainWindowInteractive = shouldCapture;
      this._setMainWindowMouseCapture(shouldCapture);
    } catch (error) {
      debugLogger.debug("[Window] Failed to refresh overlay hover interactivity:", {
        reason,
        error: error?.message || String(error),
      });
      this._setMainWindowMouseCapture(false);
    }
  }

  /**
   * Start the probe that makes the mic button clickable under the pointer.
   *
   * It runs only while the overlay is on screen. A hidden or snoozed overlay
   * has nothing to hover, and the probe used to keep reading the cursor 20
   * times a second all day anyway (#160). Asked for while hidden, it is only
   * remembered, and the window's show event starts it.
   */
  _startHoverInteractivityProbe() {
    this._hoverProbeWanted = true;
    if (this._hoverInteractivityTimer) {
      return;
    }
    if (!this.mainWindow || this.mainWindow.isDestroyed() || !this.mainWindow.isVisible()) {
      return;
    }

    this._hoverInteractivityTimer = setInterval(() => {
      this._refreshHoverInteractivity("hover-probe");
    }, BUTTON_HOVER_POLL_MS);
  }

  /** Stop the probe while the overlay is off screen; show starts it again. */
  _pauseHoverInteractivityProbe() {
    if (this._hoverInteractivityTimer) {
      clearInterval(this._hoverInteractivityTimer);
      this._hoverInteractivityTimer = null;
    }
  }

  _resumeHoverInteractivityProbe() {
    if (!this._hoverProbeWanted) {
      return;
    }
    this._startHoverInteractivityProbe();
    this._refreshHoverInteractivity("show");
  }

  _stopHoverInteractivityProbe() {
    this._hoverProbeWanted = false;
    this._pauseHoverInteractivityProbe();
  }

  _refreshMainWindowInteractivity(reason) {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return;
    }

    // A shaped overlay has no probe or forwarding to re-arm. The shape is kept in
    // screen pixels, so a new display scale needs it set again.
    if (this._usesOverlayShape()) {
      this._applyOverlayShape({ force: true });
      return;
    }

    // Nothing to re-arm for an overlay that is not on screen. The refresh only
    // exists so hover can make the mic button grabbable again, and a hidden or
    // suppressed overlay has no hover — so touching a global mouse hook here
    // would be pure churn. It is re-armed when the overlay comes back.
    if (this.isOverlaySuppressed() || !this.mainWindow.isVisible()) {
      debugLogger.debug("[Window] Skipped overlay interactivity refresh, overlay not on screen", {
        reason,
      });
      return;
    }

    // Re-arming is two setIgnoreMouseEvents transitions, and on Windows that is
    // a global low-level mouse hook going down and back up — every mouse event
    // on the desktop passes through it. A single wake fires powerMonitor resume,
    // unlock-screen, a debounced display-metrics change, and three renderer-side
    // events (visibilitychange, pageshow, focus), so the app used to cycle that
    // hook six or more times for one wake. One re-arm settles the state just as
    // well.
    //
    // A request inside the cooldown is deferred rather than dropped: the later
    // requests in a wake cluster are the ones that run against a settled
    // display, and silently discarding them would trade hook churn for the stale
    // hover this refresh exists to fix.
    const sinceLast = Date.now() - this._lastInteractivityRefreshAt;
    if (sinceLast < INTERACTIVITY_REFRESH_COOLDOWN_MS) {
      if (!this._deferredInteractivityRefreshTimer) {
        this._deferredInteractivityRefreshTimer = setTimeout(() => {
          this._deferredInteractivityRefreshTimer = null;
          this._refreshMainWindowInteractivity(`${reason}:deferred`);
        }, INTERACTIVITY_REFRESH_COOLDOWN_MS - sinceLast);
      }
      debugLogger.debug("[Window] Coalesced overlay interactivity refresh", {
        reason,
        sinceLastMs: sinceLast,
      });
      return;
    }
    this._lastInteractivityRefreshAt = Date.now();

    if (this._interactivityRefreshTimer) {
      clearTimeout(this._interactivityRefreshTimer);
      this._interactivityRefreshTimer = null;
    }

    const shouldCapture = this.isMainWindowInteractive;

    try {
      // After display sleep/wake, Electron's forwarded mouse-event hook can get
      // stale while the transparent overlay remains visible. Toggling capture
      // re-arms the native ignore/forward state so hover can make the mic button
      // interactive again for dragging.
      this.setMainWindowInteractivity(true);
      this._interactivityRefreshTimer = setTimeout(() => {
        this._interactivityRefreshTimer = null;
        this.setMainWindowInteractivity(shouldCapture);
      }, 150);
      debugLogger.debug("[Window] Refreshed overlay interactivity", { reason, shouldCapture });
    } catch (error) {
      debugLogger.warn("[Window] Failed to refresh overlay interactivity", {
        reason,
        error: error?.message || String(error),
      });
    }
  }

  refreshMainWindowInteractivity(reason = "manual") {
    this._refreshMainWindowInteractivity(reason);
  }

  suspendMainWindowOverlay() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return;
    }

    // Windows compositor sensitivity: when the overlay is hidden, fully drop
    // always-on-top so transparent window layering cannot interfere with
    // windowed games (e.g. Minecraft/Tekkit camera stutter reports).
    if (process.platform === "win32") {
      this.mainWindow.setAlwaysOnTop(false);
      this.isMainWindowOverlaySuspended = true;
    }
  }

  resumeMainWindowOverlay() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return;
    }

    if (process.platform === "win32" && this.isMainWindowOverlaySuspended) {
      this.isMainWindowOverlaySuspended = false;
      this.enforceMainWindowOnTop();
    }
  }

  resizeMainWindow(_sizeKey) {
    // No-op: the overlay uses a fixed CONTAINER_W × CONTAINER_H transparent window.
    // Menu, toast, and recording state expand/collapse inside with CSS — Electron never
    // calls setBounds for these transitions, eliminating the button-jump on resize.
    return { success: true };
  }

  /**
   * Restrict a window to app-owned content and send external links to the
   * system browser. Applied to every window that loads the preload bridge.
   * @param {BrowserWindow} window
   * @param {string} label - window name, used for debug logging only
   */
  _guardWindowNavigation(window, label) {
    applyNavigationGuard(window.webContents, {
      devServerUrl: process.env.NODE_ENV === "development" ? DEV_SERVER_URL : null,
      // The index.html loadWindowContent() loads; there is none in development.
      appEntryPath: DevServerManager.getAppFilePath()?.path ?? null,
      onBlocked: (url) => {
        debugLogger.log(`Blocked in-app navigation from ${label}`, { url });
      },
    });
  }

  /**
   * Load content into a BrowserWindow, handling both dev server and production file loading.
   * @param {BrowserWindow} window - The window to load content into
   * @param {boolean} isControlPanel - Whether this is the control panel
   */
  async loadWindowContent(window, isControlPanel = false) {
    if (process.env.NODE_ENV === "development") {
      const appUrl = DevServerManager.getAppUrl(isControlPanel);
      await DevServerManager.waitForDevServer();
      await window.loadURL(appUrl);
    } else {
      // Production: use loadFile() for better compatibility with Electron 36+
      const fileInfo = DevServerManager.getAppFilePath(isControlPanel);
      if (!fileInfo) {
        throw new Error("Failed to get app file path");
      }

      const fs = require("fs");
      if (!fs.existsSync(fileInfo.path)) {
        throw new Error(`HTML file not found: ${fileInfo.path}`);
      }

      await window.loadFile(fileInfo.path, { query: fileInfo.query });
    }
  }

  /** The hidden window that opens the microphone for a call. See callMic.js. */
  createCallMicWindow() {
    const window = new BrowserWindow(callMicWindowOptions());
    this._guardWindowNavigation(window, "call microphone");
    return window;
  }

  async loadCallMicPage(window, page) {
    if (process.env.NODE_ENV === "development") {
      await DevServerManager.waitForDevServer();
      await window.loadURL(new URL(page, DEV_SERVER_URL).href);
    } else {
      await window.loadFile(path.join(path.dirname(DevServerManager.getAppFilePath().path), page));
    }
  }

  async loadMainWindow() {
    this._canRestoreRecordingOverlay = false;
    this.mainWindowRendererReady = false;
    await this.loadWindowContent(this.mainWindow, false);
  }

  markMainWindowRendererReady() {
    this.mainWindowRendererReady = true;
    // Startup recovery path: this must stay immediate. Electron's ready-to-show
    // event can leave the transparent overlay hidden on some Windows setups, so
    // renderer-ready is the last reliable signal that the window can be shown.
    // Do not route this through the cosmetic startup delay.
    if (
      this.mainWindow &&
      !this.mainWindow.isDestroyed() &&
      !this.mainWindow.isVisible() &&
      !this.isOverlaySuppressed()
    ) {
      this.resumeMainWindowOverlay();
      this.enforceMainWindowOnTop();
      if (typeof this.mainWindow.showInactive === "function") {
        this.mainWindow.showInactive();
      } else {
        this.mainWindow.show();
      }
    }
  }

  async waitForMainWindowRendererReady(timeoutMs = 1500) {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return false;
    }

    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      if (!this.mainWindow || this.mainWindow.isDestroyed()) {
        return false;
      }
      if (this.mainWindowRendererReady) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    return false;
  }

  /**
   * A dictation key pressed before the user has allowed the microphone opens
   * setup instead of a recording. The session permission handler would refuse
   * the capture anyway; this keeps the overlay from appearing with an error
   * the user cannot act on, and puts them where the Allow button is.
   */
  async _microphoneAllowedOrOpenSetup() {
    const panel = this.controlPanelWindow;
    const host =
      panel && !panel.isDestroyed()
        ? panel.webContents
        : this.mainWindow && !this.mainWindow.isDestroyed()
          ? this.mainWindow.webContents
          : null;
    if (await microphoneAccess.resolve(host)) return true;
    debugLogger.info("Dictation key ignored: the microphone is not allowed yet, opening setup");
    await this.openControlPanel();
    return false;
  }

  createHotkeyCallback() {
    let lastToggleTime = 0;
    const DEBOUNCE_MS = 150;
    // Linux sees only key presses. X11 repeats a held key (#194), and GNOME
    // runs its custom shortcut again on every repeat tick (#214), so both
    // Electron's shortcut and GNOME's { source: "gnome" } go through the guard.
    const ozonePlatform = app?.commandLine?.getSwitchValue?.("ozone-platform") ?? "";
    const repeatGuard = createRepeatGuard({ ozonePlatform, gnomeShortcuts: usesGnomeShortcuts() });

    return async () => {
      if (repeatGuard && !repeatGuard.accept()) {
        return;
      }

      if (this.hotkeyManager.isInListeningMode()) {
        return;
      }

      // Windows push mode: always defer to windowsKeyManager and never fall back to toggle
      // while activation mode is "push", even if listener is restarting.
      // Also check if windowsKeyManager is actively running - this is a synchronous
      // signal that prevents race conditions during startup before cache is populated.
      if (process.platform === "win32") {
        if (this.activationModeCache !== "tap") {
          return;
        }

        // If windowsKeyManager is actively listening, we're in push mode
        // even if the cache hasn't been updated yet (startup race)
        if (this._windowsKeyManagerRef?.isReady) {
          return;
        }

        const activationMode = await this.getActivationMode();
        if (activationMode !== "tap") {
          return;
        }
      }

      const now = Date.now();
      if (now - lastToggleTime < DEBOUNCE_MS) {
        return;
      }
      lastToggleTime = now;

      if (!(await this._microphoneAllowedOrOpenSetup())) return;

      // While the overlay is snoozed or off, keep it invisible and send the
      // dictation IPC to the hidden renderer. It handles audio recording
      // without any visible overlay, eliminating DWM lag in windowed games —
      // and a snoozed overlay must not pop back up just because the user dictated.
      if (this.isOverlaySuppressed()) {
        if (!this.mainWindow || this.mainWindow.isDestroyed()) {
          await this.createMainWindow();
        }
        if (this.mainWindow && !this.mainWindow.isDestroyed()) {
          this.mainWindow.webContents.send("toggle-dictation");
        }
        return;
      }

      const dictationWindow = await this.showDictationPanel();
      if (!dictationWindow || dictationWindow.isDestroyed()) {
        return;
      }
      dictationWindow.moveTop(); // Force z-order refresh on Windows
      dictationWindow.webContents.send("toggle-dictation");
    };
  }

  async sendToggleDictation() {
    if (this.hotkeyManager.isInListeningMode()) {
      return;
    }
    if (!(await this._microphoneAllowedOrOpenSetup())) return;

    if (this.isOverlaySuppressed()) {
      if (!this.mainWindow || this.mainWindow.isDestroyed()) {
        await this.createMainWindow();
      }
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send("toggle-dictation");
      }
      return;
    }

    const dictationWindow = await this.showDictationPanel();
    if (!dictationWindow || dictationWindow.isDestroyed()) {
      return;
    }
    dictationWindow.moveTop();
    dictationWindow.webContents.send("toggle-dictation");
  }

  /**
   * @param {number} [holdToken] identifies the held hotkey that asks, so only
   *   that hold's sendCancelDictation can discard the recording it began.
   */
  async sendStartDictation(holdToken) {
    if (this.hotkeyManager.isInListeningMode()) {
      return;
    }
    if (!(await this._microphoneAllowedOrOpenSetup())) return;

    // While the overlay is snoozed or off, create the window hidden (not shown)
    // and send dictation IPC to it. The hidden renderer handles audio recording
    // without any visible overlay, eliminating DWM lag in windowed games.
    if (this.isOverlaySuppressed()) {
      if (!this.mainWindow || this.mainWindow.isDestroyed()) {
        await this.createMainWindow();
      }
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send("start-dictation", holdToken);
      }
      return;
    }

    const dictationWindow = await this.showDictationPanel();
    if (dictationWindow && !dictationWindow.isDestroyed()) {
      dictationWindow.webContents.send("start-dictation", holdToken);
    }
  }

  sendStopDictation() {
    if (this.hotkeyManager.isInListeningMode()) {
      return;
    }

    // While the overlay is snoozed or off, send stop to the hidden main window
    if (this.isOverlaySuppressed()) {
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send("stop-dictation");
      }
      return;
    }

    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("stop-dictation");
    }
  }

  /**
   * Ends a recording without transcribing it, for a hold that turned out to be
   * part of another shortcut. The renderer discards the recording only when
   * the start-dictation carrying the same holdToken began it. Goes where
   * sendStopDictation goes.
   */
  sendCancelDictation(holdToken) {
    if (this.hotkeyManager.isInListeningMode()) {
      return;
    }

    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("cancel-dictation", holdToken);
    }
  }

  /**
   * Ends whatever dictation is recording without transcribing or pasting it,
   * whoever started it. For a locked PC, where a paste would land on the lock
   * screen. Sent even in hotkey capture mode: a lock ends a recording anyway.
   */
  sendDiscardDictation() {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("discard-dictation");
    }
  }

  /**
   * Agent Mode's own start/stop pair. Deliberately not a flag on
   * sendStartDictation: that one is called from several places that must keep
   * meaning plain dictation.
   */
  async sendStartAgentDictation() {
    if (this.hotkeyManager.isInListeningMode()) {
      return;
    }
    if (!(await this._microphoneAllowedOrOpenSetup())) return;

    if (this.isOverlaySuppressed()) {
      if (!this.mainWindow || this.mainWindow.isDestroyed()) {
        await this.createMainWindow();
      }
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send("start-agent-dictation");
      }
      return;
    }

    const dictationWindow = await this.showDictationPanel();
    if (dictationWindow && !dictationWindow.isDestroyed()) {
      dictationWindow.webContents.send("start-agent-dictation");
    }
  }

  sendStopAgentDictation() {
    if (this.hotkeyManager.isInListeningMode()) {
      return;
    }

    if (this.isOverlaySuppressed()) {
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send("stop-agent-dictation");
      }
      return;
    }

    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("stop-agent-dictation");
    }
  }

  async sendHybridDictationKeyDown() {
    if (this.hotkeyManager.isInListeningMode()) {
      return;
    }

    if (this.isOverlaySuppressed()) {
      if (!this.mainWindow || this.mainWindow.isDestroyed()) {
        await this.createMainWindow();
      }
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send("hybrid-dictation-key-down");
      }
      return;
    }

    const dictationWindow = await this.showDictationPanel();
    if (dictationWindow && !dictationWindow.isDestroyed()) {
      dictationWindow.webContents.send("hybrid-dictation-key-down");
    }
  }

  sendHybridDictationKeyUp() {
    if (this.hotkeyManager.isInListeningMode()) {
      return;
    }

    if (this.isOverlaySuppressed()) {
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send("hybrid-dictation-key-up");
      }
      return;
    }

    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("hybrid-dictation-key-up");
    }
  }

  async getActivationMode() {
    const hostWindow = this.getHotkeyHostWindow();
    if (!hostWindow) {
      return this.activationModeCache;
    }
    try {
      const mode = await hostWindow.webContents.executeJavaScript(
        `localStorage.getItem("activationMode") || "tap"`
      );
      this.setActivationMode(mode);
      return this.activationModeCache;
    } catch {
      return this.activationModeCache;
    }
  }

  setHotkeyListeningMode(enabled) {
    this.hotkeyManager.setListeningMode(enabled);
  }

  getHotkeyHostWindow() {
    if (this.controlPanelWindow && !this.controlPanelWindow.isDestroyed()) {
      return this.controlPanelWindow;
    }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      return this.mainWindow;
    }
    return null;
  }

  async initializeHotkey(hostWindow = this.getHotkeyHostWindow()) {
    if (!hostWindow || hostWindow.isDestroyed()) {
      debugLogger.warn("[Hotkey] No live window available for hotkey initialization");
      return;
    }
    await this.hotkeyManager.initializeHotkey(hostWindow, this.createHotkeyCallback());
  }

  async updateHotkey(hotkey) {
    return await this.hotkeyManager.updateHotkey(hotkey, this.createHotkeyCallback());
  }

  async setSessionHotkeyEnabled(enabled) {
    const result = await this.hotkeyManager.setSessionHotkeyEnabled(enabled);
    if (!result.success || process.platform !== "win32" || !this._windowsKeyManagerRef) {
      return result;
    }

    this.hotkeyManager.setWindowsNativeListenerActive(false);
    this._windowsKeyManagerRef.stop();
    if (enabled) {
      const hotkey = this.hotkeyManager.getCurrentHotkey();
      const activationMode = await this.getActivationMode();
      if (shouldUseWindowsNativeListener(hotkey, activationMode)) {
        this._windowsKeyManagerRef.start(hotkey);
        this.hotkeyManager.setWindowsNativeListenerActive(this._windowsKeyManagerRef.isListening());
      }
    }

    return result;
  }

  isUsingGnomeHotkeys() {
    return this.hotkeyManager.isUsingGnome();
  }

  async startWindowDrag() {
    return await this.dragManager.startWindowDrag();
  }

  async stopWindowDrag() {
    const result = await this.dragManager.stopWindowDrag();

    // Flush immediately - don't wait for the debounce - so the position is persisted even if
    // the app is force-quit/crashes shortly after the user releases the drag.
    this._flushPendingOverlayPosition("stopWindowDrag");

    return result;
  }

  async createControlPanelWindow(options = {}) {
    // On Windows, start minimized to taskbar so there's a persistent taskbar
    // entry even when the user hasn't opened the control panel yet.
    // (The overlay is skipTaskbar:true to avoid game compositor issues, so
    // this is the only taskbar presence on Windows.)
    this._controlPanelStartHidden = options.startHidden === true;
    this._controlPanelStartMinimized =
      !this._controlPanelStartHidden && (options.startMinimized ?? process.platform === "win32");
    if (this.controlPanelWindow && !this.controlPanelWindow.isDestroyed()) {
      if (this.controlPanelWindow.isMinimized()) {
        this.controlPanelWindow.restore();
      }
      if (!this.controlPanelWindow.isVisible()) {
        this.controlPanelWindow.show();
      }
      this.controlPanelWindow.focus();
      return;
    }

    this.controlPanelWindow = new BrowserWindow(CONTROL_PANEL_CONFIG);
    keepControlPanelOnScreen(this.controlPanelWindow, screen, {
      width: CONTROL_PANEL_CONFIG.minWidth,
      height: CONTROL_PANEL_CONFIG.minHeight,
    });

    this._guardWindowNavigation(this.controlPanelWindow, "control panel");

    // Reveal the window on the renderer's own "I have drawn a real screen"
    // signal rather than on `ready-to-show`, which fires at the first composited
    // frame — an empty <div id="root"> while the bundle is still parsing. Better
    // a slightly later window than a blank one.
    let visibilityTimer = null;
    const clearVisibilityTimer = () => {
      if (visibilityTimer) {
        clearTimeout(visibilityTimer);
        visibilityTimer = null;
      }
    };

    let controlPanelRevealed = false;
    const revealControlPanel = () => {
      if (controlPanelRevealed) return;
      if (!this.controlPanelWindow || this.controlPanelWindow.isDestroyed()) return;
      controlPanelRevealed = true;
      clearVisibilityTimer();

      // Show dock icon on macOS when control panel opens
      if (process.platform === "darwin" && app.dock) {
        app.dock.show();
      }
      if (this._controlPanelStartHidden) {
        debugLogger.debug(
          "[Window] Control panel painted but startup mode is tray-only, keeping hidden"
        );
      } else if (this._controlPanelStartMinimized && process.platform === "linux") {
        // GNOME and other Linux window managers ignore minimize() on a window that was
        // never mapped and later open it as a normal window (#184). Show it without
        // focus first, and minimise it once it has drawn on screen: a window minimised
        // before its first frame sometimes came back from the dock black for good on
        // GNOME Wayland. Two animation frames mean a frame was presented, since GNOME
        // Wayland runs them only for a visible window. Retry the minimise until the
        // window reports it, since one sent too early is dropped.
        const win = this.controlPanelWindow;
        const retryDelaysMs = [100, 300, 600, 1000];
        let minimiseStarted = false;
        const minimiseOnScreen = () => {
          if (win.isDestroyed() || win.isMinimized()) return;
          win.minimize();
          const next = retryDelaysMs.shift();
          if (next !== undefined) setTimeout(minimiseOnScreen, next);
        };
        const startMinimising = () => {
          if (minimiseStarted) return;
          minimiseStarted = true;
          minimiseOnScreen();
        };
        win.once("show", () => {
          win.webContents
            .executeJavaScript(
              "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))",
              true
            )
            .then(startMinimising, startMinimising);
          setTimeout(startMinimising, LINUX_MINIMISE_FALLBACK_MS);
        });
        win.showInactive();
      } else if (this._controlPanelStartMinimized) {
        // Show minimized to taskbar — gives Windows a taskbar entry without
        // stealing focus on startup (the overlay is now skipTaskbar:true so
        // this is the only persistent taskbar presence).
        this.controlPanelWindow.minimize();
        // showInactive() restores a minimized window on Windows. minimize()
        // already gives it a taskbar entry; leave it in that state.
      } else {
        this.controlPanelWindow.show();
        this.controlPanelWindow.focus();
      }
    };

    // Scoped to this window's own renderer, so a paint report from the overlay
    // can never release the control panel early. The diagnostic flag drops the
    // report so a test can prove the fallback below still shows the window.
    if (!isEnvFlagEnabled("PRIVATETRANSCRIBE_DIAG_DROP_CONTROL_PANEL_PAINT_REPORT")) {
      this.controlPanelWindow.webContents.ipc.once("renderer-painted", revealControlPanel);
    }

    // Escape hatch for a renderer that never reports — a crash caught by the
    // error boundary, say. Short, because the window now opens on its own
    // background colour, so a forced show is a clean dark window rather than the
    // white flash this whole path exists to remove.
    if (!this._controlPanelStartHidden) {
      visibilityTimer = setTimeout(() => {
        if (!this.controlPanelWindow || this.controlPanelWindow.isDestroyed()) {
          return;
        }
        if (!this.controlPanelWindow.isVisible()) {
          debugLogger.warn("[Window] Control panel never reported a paint; showing anyway");
          revealControlPanel();
        }
      }, CONTROL_PANEL_PAINT_TIMEOUT_MS);
    }

    this.controlPanelWindow.on("close", (event) => {
      if (!this.isQuitting) {
        event.preventDefault();
        this.hideControlPanelToTray();
      }
    });

    this.controlPanelWindow.on("closed", () => {
      clearVisibilityTimer();
      this.controlPanelWindow = null;
    });

    // The renderer cannot tell: its document reports "visible" while the
    // window is minimised or hidden to the tray. A notice waits for this.
    const notifyControlPanelShown = () => {
      if (!this.isControlPanelShown()) return;
      this.controlPanelWindow.webContents.send("control-panel-shown");
    };
    this.controlPanelWindow.on("show", notifyControlPanelShown);
    this.controlPanelWindow.on("restore", notifyControlPanelShown);
    this.controlPanelWindow.on("focus", notifyControlPanelShown);

    // Set up menu for control panel to ensure text input works
    MenuManager.setupControlPanelMenu(this.controlPanelWindow);

    // The page finishing its load is not a paint: the fallback above stays armed
    // until the renderer reports one. Cancelling it here left a renderer that
    // never reports (GNOME Wayland, a crash before the first screen) with no
    // window at all (#182).
    this.controlPanelWindow.webContents.on("did-finish-load", () => {
      this.controlPanelWindow.setTitle("PrivateTranscribe");
    });

    this.controlPanelWindow.webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) {
          return;
        }
        clearVisibilityTimer();
        console.error("Failed to load control panel:", errorCode, errorDescription, validatedURL);
        if (process.env.NODE_ENV !== "development") {
          this.showLoadFailureDialog("Control panel", errorCode, errorDescription, validatedURL);
        }
        if (!this.controlPanelWindow.isVisible()) {
          this.controlPanelWindow.show();
          this.controlPanelWindow.focus();
        }
      }
    );

    await this.loadControlPanel();
    await this.initializeHotkey(this.controlPanelWindow);
  }

  /** Whether the Control Panel is on screen: shown, and not minimised. */
  isControlPanelShown() {
    const win = this.controlPanelWindow;
    return Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized());
  }

  /**
   * Open the control panel for an explicit user action and optionally navigate
   * its already-mounted renderer to a requested page/settings tab.
   */
  async openControlPanel(destination) {
    const normalizedDestination = normalizeControlPanelDestination(destination);

    // Explicit open actions must never inherit the Windows startup-minimized default.
    await this.createControlPanelWindow({ startHidden: false, startMinimized: false });

    const controlPanel = this.controlPanelWindow;
    if (!normalizedDestination || !controlPanel || controlPanel.isDestroyed()) {
      return;
    }

    const sendNavigation = () => {
      if (!controlPanel.isDestroyed() && !controlPanel.webContents.isDestroyed()) {
        controlPanel.webContents.send("control-panel-navigate", normalizedDestination);
      }
    };

    if (controlPanel.webContents.isLoading()) {
      controlPanel.webContents.once("did-finish-load", sendNavigation);
    } else {
      sendNavigation();
    }
  }

  async loadControlPanel() {
    await this.loadWindowContent(this.controlPanelWindow, true);
  }

  async showDictationPanel(options = {}) {
    const { focus = false } = options;
    if (isEnvFlagEnabled("PRIVATETRANSCRIBE_DIAG_DISABLE_OVERLAY_WINDOW")) {
      debugLogger.warn("[Diagnostics] Dictation overlay requested but disabled by env flag");
      return null;
    }

    // Never show the overlay while it is snoozed or off — callers that want
    // to bring it back must go through setOverlayMode("shown"). This is the
    // guard that prevents stray show paths from resurrecting a hidden overlay.
    if (this.isOverlaySuppressed()) {
      debugLogger.debug("[Overlay] showDictationPanel suppressed, mode:", this.overlayMode);
      return null;
    }

    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      await this.createMainWindow();
    }

    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      if (!this.isDictationPanelVisible()) {
        this.resumeMainWindowOverlay();
        if (typeof this.mainWindow.showInactive === "function") {
          this.mainWindow.showInactive();
        } else {
          this.mainWindow.show();
        }
      }
      if (focus && this.mainWindow.isFocusable?.() !== false) {
        this.mainWindow.focus();
      }
      this.enforceMainWindowOnTop();
      if (typeof this.mainWindow.moveTop === "function") {
        this.mainWindow.moveTop();
      }
      this._notifyOverlayStateChanged();
      return this.mainWindow;
    }

    return null;
  }

  /** Lets main.js say whether a hidden window can be found again in the tray. */
  setTrayAvailabilityCheck(check) {
    this._canHideToTray = typeof check === "function" ? check : null;
  }

  hideControlPanelToTray() {
    if (!this.controlPanelWindow || this.controlPanelWindow.isDestroyed()) {
      return;
    }

    // A Linux desktop may have no tray host, and then a hidden window has no
    // way back but starting the app again (#183). Keep it in the dock instead.
    if (process.platform === "linux" && !this._canHideToTray?.()) {
      debugLogger.info("[Window] No tray host; minimising the control panel instead of hiding it");
      this.controlPanelWindow.minimize();
      return;
    }

    this.controlPanelWindow.hide();

    // Hide dock icon on macOS when control panel is hidden
    if (process.platform === "darwin" && app.dock) {
      app.dock.hide();
    }
  }

  hideDictationPanel() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return;
    }

    // Overlay mode "off" means "no visual overlay window exists", not just
    // "temporarily hidden". Destroying is intentional here to eliminate DWM
    // composition lag in windowed games (Windows issue with transparent
    // always-on-top BrowserWindow). Snooze and normal hiding keep the window alive.
    if (this.overlayMode === "off") {
      this.mainWindow.close();
      // mainWindow will be nulled in the 'closed' event handler
      return;
    }

    this.suspendMainWindowOverlay();
    this.mainWindow.hide();
  }

  _getOverlayModeFile() {
    if (!this._overlayModeFile) {
      this._overlayModeFile = path.join(app.getPath("userData"), "overlay-state.json");
    }
    return this._overlayModeFile;
  }

  _loadPersistedOverlayMode() {
    // Only "shown" and "off" are persisted; a snooze never survives a restart.
    try {
      const raw = fs.readFileSync(this._getOverlayModeFile(), "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && (parsed.mode === "shown" || parsed.mode === "off")) {
        this.overlayMode = parsed.mode;
        debugLogger.info("[Overlay] Loaded persisted overlay mode:", parsed.mode);
      }
    } catch {
      // No persisted state yet — default "shown".
    }
  }

  _persistOverlayMode(mode) {
    try {
      fs.writeFileSync(this._getOverlayModeFile(), JSON.stringify({ mode, v: 1 }), "utf8");
    } catch (err) {
      debugLogger.warn("[Overlay] Failed to persist overlay mode:", err?.message || String(err));
    }
  }

  hasPersistedOverlayMode() {
    try {
      return fs.existsSync(this._getOverlayModeFile());
    } catch {
      return false;
    }
  }

  getOverlayState() {
    return {
      mode: this.overlayMode,
      snoozeUntil: this.overlayMode === "snoozed" ? this.overlaySnoozeUntil : null,
    };
  }

  _clearOverlaySnoozeTimer() {
    if (this._overlaySnoozeTimer) {
      clearTimeout(this._overlaySnoozeTimer);
      this._overlaySnoozeTimer = null;
    }
  }

  /**
   * Transition the overlay to a new mode. This is the ONLY place overlay
   * visibility policy changes — tray, Settings toggle, and the overlay's own
   * menu all route here so state can never fork.
   */
  setOverlayMode(mode, options = {}) {
    if (mode !== "shown" && mode !== "snoozed" && mode !== "off") {
      debugLogger.warn("[Overlay] Ignoring invalid overlay mode:", mode);
      return this.getOverlayState();
    }

    const prevMode = this.overlayMode;
    this._clearOverlaySnoozeTimer();
    this.overlayMode = mode;

    if (mode === "snoozed") {
      const requestedUntil = Number(options.snoozeUntil);
      const untilMs = Number.isFinite(requestedUntil)
        ? requestedUntil
        : Date.now() + 60 * 60 * 1000;
      const delay = Math.max(1000, untilMs - Date.now());
      this.overlaySnoozeUntil = untilMs;
      this._overlaySnoozeTimer = setTimeout(() => {
        this._overlaySnoozeTimer = null;
        if (this.overlayMode === "snoozed") {
          debugLogger.info("[Overlay] Snooze elapsed — restoring overlay");
          this.setOverlayMode("shown");
        }
      }, delay);
    } else {
      this.overlaySnoozeUntil = null;
      this._persistOverlayMode(mode);
    }

    if (prevMode !== mode) {
      debugLogger.info("[Overlay] Overlay mode changed:", { from: prevMode, to: mode });
      if (mode === "off") {
        // Destroy the window to eliminate DWM composition lag.
        this.hideDictationPanel();
      } else if (mode === "snoozed") {
        // Keep the window alive so the snooze can restore instantly.
        this.hideDictationPanel();
      } else {
        this.showDictationPanel();
      }
    }

    this._notifyOverlayStateChanged();
    return this.getOverlayState();
  }

  snoozeOverlay(durationMs) {
    const duration = Number(durationMs);
    if (!Number.isFinite(duration) || duration <= 0) {
      debugLogger.warn("[Overlay] Ignoring invalid snooze duration:", durationMs);
      return this.getOverlayState();
    }
    return this.setOverlayMode("snoozed", { snoozeUntil: Date.now() + duration });
  }

  /**
   * One-time migration from the legacy renderer-owned localStorage flag.
   * Applies only when the main process has never persisted a mode itself,
   * so it can never override a choice made through the new controls.
   */
  migrateLegacyOverlayDisabled(disabled) {
    if (this.hasPersistedOverlayMode()) {
      return false;
    }
    debugLogger.info("[Overlay] Migrating legacy overlayDisabled flag:", disabled);
    this.setOverlayMode(disabled ? "off" : "shown");
    return true;
  }

  isOverlayDisabled() {
    return this.overlayMode === "off";
  }

  /** True when the overlay must not be shown automatically (snoozed or off). */
  isOverlaySuppressed() {
    return this.overlayMode !== "shown";
  }

  setOverlaySnapToTaskbar(enabled) {
    const next = enabled === true;
    const changed = this.overlaySnapToTaskbar !== next;
    this.overlaySnapToTaskbar = next;
    this.dragManager.setTaskbarSnapEnabled(next);

    if (changed) {
      debugLogger.info("[Overlay] Taskbar snap state changed:", next);
      if (next) {
        this._reclampOverlayPosition("taskbar-snap-enabled");
      } else {
        this._reclampOverlayPosition("taskbar-snap-disabled");
      }
      this.enforceMainWindowOnTop();
    }
  }

  isOverlaySnapToTaskbarEnabled() {
    return this.overlaySnapToTaskbar;
  }

  setOverlayRecording(active) {
    // A native hide can arrive before the mic opens or while it is live.
    // Allow one repair per recording so we never fight a window manager in a loop.
    this._canRestoreRecordingOverlay = process.platform === "win32" && active;
    if (active) this._restoreRecordingOverlay("mic-start");
  }

  _restoreRecordingOverlay(reason) {
    if (
      !this._canRestoreRecordingOverlay ||
      this.isQuitting ||
      this.isOverlaySuppressed() ||
      !this.mainWindow ||
      this.mainWindow.isDestroyed() ||
      this.isDictationPanelVisible()
    ) {
      return;
    }

    this._canRestoreRecordingOverlay = false;
    debugLogger.info("[Overlay] Restoring hidden recording window", { reason });
    void this.showDictationPanel().catch((error) => {
      debugLogger.warn("[Overlay] Could not restore recording window", error.message);
    });
  }

  isDictationPanelVisible() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return false;
    }

    if (this.mainWindow.isMinimized && this.mainWindow.isMinimized()) {
      return false;
    }

    return this.mainWindow.isVisible();
  }

  registerMainWindowEvents(options = {}) {
    if (!this.mainWindow) {
      return;
    }
    const initialShowDelayMs = Math.max(0, Number(options.initialShowDelayMs) || 0);

    // Safety timeout: force show the window if ready-to-show doesn't fire within 10 seconds
    const showTimeout = setTimeout(() => {
      if (this.mainWindow && !this.mainWindow.isDestroyed() && !this.mainWindow.isVisible()) {
        this.mainWindow.show();
      }
    }, 10000);

    this.mainWindow.once("ready-to-show", () => {
      clearTimeout(showTimeout);
      this.enforceMainWindowOnTop();
      // While the overlay is snoozed or off, keep the window hidden to avoid
      // DWM lag. Dictation still works in the background via the hidden renderer.
      if (this.isOverlaySuppressed()) {
        debugLogger.debug("[Overlay] Window ready but overlay suppressed, keeping hidden");
        return;
      }
      const showOverlay = () => {
        if (!this.mainWindow || this.mainWindow.isDestroyed() || this.mainWindow.isVisible()) {
          return;
        }
        if (this.isOverlaySuppressed()) {
          return;
        }
        if (typeof this.mainWindow.showInactive === "function") {
          this.mainWindow.showInactive();
        } else {
          this.mainWindow.show();
        }
      };

      if (initialShowDelayMs > 0) {
        setTimeout(showOverlay, initialShowDelayMs);
      } else {
        showOverlay();
      }
    });

    this.mainWindow.on("show", () => {
      this._resumeHoverInteractivityProbe();
      this.enforceMainWindowOnTop();
      this._notifyOverlayStateChanged();
      // Notify renderer so it can restart the mic-level AudioContext if it was
      // suspended while the window was hidden (voice bars stuck bug).
      this._notifyOverlayRendererResumed("show");
    });

    this.mainWindow.on("focus", () => {
      debugLogger.debug("[Window] main focus");
      this.enforceMainWindowOnTop();
    });

    this.mainWindow.on("blur", () => {
      // Windows and Linux (including Unity desktop with Compiz/Mutter) can lose
      // always-on-top when focus shifts to another window.  Re-apply after a short
      // delay to avoid blur/focus event races.
      // macOS is exempt: the "floating" panel level is maintained by the compositor.
      if (process.platform === "linux") {
        const desktop = process.env.XDG_CURRENT_DESKTOP || "unknown";
        const session = process.env.XDG_SESSION_TYPE || "unknown";
        debugLogger.debug(`[Window] main blur (linux desktop=${desktop} session=${session})`);
      } else {
        debugLogger.debug("[Window] main blur");
      }

      if (process.platform === "darwin") return;

      if (this.mainWindowOnTopRepairTimer) {
        clearTimeout(this.mainWindowOnTopRepairTimer);
      }

      const repairDelayMs = this.overlaySnapToTaskbar ? 1000 : 100;
      this.mainWindowOnTopRepairTimer = setTimeout(() => {
        this.mainWindowOnTopRepairTimer = null;
        this.enforceMainWindowOnTop();
      }, repairDelayMs);
    });

    this.mainWindow.on("minimize", () => {
      debugLogger.debug("[Window] main minimize");
      setImmediate(() => this._restoreRecordingOverlay("minimize"));
    });

    this.mainWindow.on("restore", () => {
      debugLogger.debug("[Window] main restore");
      this.resumeMainWindowOverlay();
      this.enforceMainWindowOnTop();
    });

    this.mainWindow.on("hide", () => {
      debugLogger.debug("[Window] main hide");
      this._pauseHoverInteractivityProbe();
      this._notifyOverlayStateChanged();
      setImmediate(() => this._restoreRecordingOverlay("hide"));
    });

    this.mainWindow.on("moved", () => {
      if (!this.mainWindow || this.mainWindow.isDestroyed()) {
        return;
      }
      const [x, y] = this.mainWindow.getPosition();
      const button = { x: x + BUTTON_OFFSET_X, y: y + BUTTON_OFFSET_Y };
      const previous = this._lastKnownButtonPosition;
      const verdict = shouldPersistOverlayMove({
        isDragging: Boolean(this.dragManager?.isDragging),
        ignoreUntil: this._ignoreOverlayMoveSaveUntil,
        previousDisplayId: previous ? screen.getDisplayNearestPoint(previous).id : null,
        nextDisplayId: screen.getDisplayNearestPoint(button).id,
      });
      if (!verdict.persist) {
        // Keep the user's spot so the display-change re-clamp can put the
        // overlay back on it once the monitor returns.
        debugLogger.info("[Window] Ignoring overlay move:", verdict.reason, {
          from: previous,
          to: button,
        });
        return;
      }
      this._scheduleSavePosition(button.x, button.y);
    });

    this.mainWindow.on("closed", () => {
      if (this.mainWindowOnTopRepairTimer) {
        clearTimeout(this.mainWindowOnTopRepairTimer);
        this.mainWindowOnTopRepairTimer = null;
      }
      if (this._displayMetricsTimer) {
        clearTimeout(this._displayMetricsTimer);
        this._displayMetricsTimer = null;
      }
      if (this._interactivityRefreshTimer) {
        clearTimeout(this._interactivityRefreshTimer);
        this._interactivityRefreshTimer = null;
      }
      if (this._deferredInteractivityRefreshTimer) {
        clearTimeout(this._deferredInteractivityRefreshTimer);
        this._deferredInteractivityRefreshTimer = null;
      }
      this._stopHoverInteractivityProbe();
      this._clearOverlayRecoveryTimers();
      if (this._powerResumeHandler) {
        powerMonitor.removeListener("resume", this._powerResumeHandler);
        this._powerResumeHandler = null;
      }
      if (this._powerUnlockHandler) {
        powerMonitor.removeListener("unlock-screen", this._powerUnlockHandler);
        this._powerUnlockHandler = null;
      }
      if (this._displayMetricsChangedHandler) {
        screen.removeListener("display-metrics-changed", this._displayMetricsChangedHandler);
        this._displayMetricsChangedHandler = null;
      }
      if (this._displayAddedHandler) {
        screen.removeListener("display-added", this._displayAddedHandler);
        this._displayAddedHandler = null;
      }
      if (this._displayRemovedHandler) {
        screen.removeListener("display-removed", this._displayRemovedHandler);
        this._displayRemovedHandler = null;
      }
      if (this._positionSaveTimer) {
        clearTimeout(this._positionSaveTimer);
        this._positionSaveTimer = null;

        // If we were mid-debounce when the app is closed, flush the last seen position immediately.
        this._flushPendingOverlayPosition("closed");
      }
      this.dragManager.cleanup();
      this.mainWindow = null;
      this._canRestoreRecordingOverlay = false;
      this.mainWindowRendererReady = false;
      this.isMainWindowInteractive = false;
      this.isMainWindowOverlaySuspended = false;
      this._notifyOverlayStateChanged();
    });
  }

  enforceMainWindowOnTop() {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      if (process.platform === "win32" && this.isMainWindowOverlaySuspended) {
        return;
      }
      WindowPositionUtil.setupAlwaysOnTop(this.mainWindow, {
        aboveTaskbar: this.overlaySnapToTaskbar,
      });
    }
  }

  showLoadFailureDialog(windowName, errorCode, errorDescription, validatedURL) {
    if (this.loadErrorShown) {
      return;
    }
    if (this.isQuitting) {
      // A load aborted by shutdown is expected, not a failure worth a dialog.
      return;
    }
    this.loadErrorShown = true;
    const detailLines = [
      `Window: ${windowName}`,
      `Error ${errorCode}: ${errorDescription}`,
      validatedURL ? `URL: ${validatedURL}` : null,
      "Try reinstalling the app or launching with --log-level=debug.",
    ].filter(Boolean);
    dialog.showMessageBox({
      type: "error",
      title: "PrivateTranscribe failed to load",
      message: "PrivateTranscribe could not load its UI.",
      detail: detailLines.join("\n"),
    });
  }
}

module.exports = WindowManager;

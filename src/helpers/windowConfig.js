const fs = require("fs");
const path = require("path");

// Fixed transparent container — the overlay window is always this size.
// All UI (button, menu, toast) expands/collapses inside with CSS.
// Electron never calls setBounds for state changes, only for user drag repositioning.
const CONTAINER_W = 400;
const CONTAINER_H = 500;

// Button (44×44px) is positioned at bottom:58px, left:50% (transform translateX(-50%))
// within the container. These offsets describe the button's center from the container's
// top-left corner and are used to convert between window position and button screen position.
const BUTTON_OFFSET_X = CONTAINER_W / 2; // 200 — horizontal center of container
const BUTTON_OFFSET_Y = CONTAINER_H - 58 - 22; // 420 — 58px from bottom + half button height
const BUTTON_HALF = 22; // half of the 44px overlay button
const TASKBAR_SNAP_GAP = 4; // visible gap between the overlay button and taskbar/work-area edge
const TASKBAR_SNAP_OFFSET = BUTTON_HALF + TASKBAR_SNAP_GAP; // button-center distance from that edge

/**
 * The window icon on Linux. A desktop that knows the installed app takes the icon
 * from its launcher. The AppImage installs none, so its window carries this one;
 * GNOME 50's dock ignores it and shows a gear.
 */
function getLinuxWindowIcon() {
  return [
    process.resourcesPath && path.join(process.resourcesPath, "linux-window-icon.png"),
    path.join(__dirname, "..", "..", "resources", "linux", "icons", "256x256.png"),
  ].find((file) => file && fs.existsSync(file));
}

// Helper to get icon path for Windows and Linux
function getWindowIcon(platform = process.platform) {
  if (platform === "linux") {
    return getLinuxWindowIcon();
  }
  if (platform !== "win32") {
    return undefined;
  }

  // In production, the icon is in resources/src/assets/
  // In development, it's in src/assets/
  const isDev = process.env.NODE_ENV === "development";

  if (isDev) {
    return path.join(__dirname, "..", "assets", "icon.ico");
  } else {
    // In production, resources are accessed via process.resourcesPath
    if (!process.resourcesPath) {
      return undefined;
    }
    return path.join(process.resourcesPath, "src", "assets", "icon.ico");
  }
}

/**
 * What the overlay is to the desktop. macOS: a panel keeps its floating
 * behaviour. Windows: it must be focusable to take clicks and drags.
 *
 * Linux: Electron's skipTaskbar does nothing there, and GNOME counted the
 * invisible overlay as the app's open window, so a dock click after a start
 * hidden at login focused it and opened nothing (#218). Two things are needed:
 * - A toolbar stays out of the dock and Alt-Tab.
 * - Ubuntu Dock still focuses the first window GNOME lists for the app, of any
 *   type. An X11 window that is not focusable is one the window manager does
 *   not manage, and GNOME lists no such window. It still takes clicks and
 *   drags, and never takes the keyboard from the app dictated into.
 */
function overlayWindowTraits(platform) {
  if (platform === "darwin") return { type: "panel", focusable: true };
  if (platform === "linux") return { type: "toolbar", focusable: false };
  return { type: "normal", focusable: true };
}

// Main dictation window configuration
const MAIN_WINDOW_CONFIG = {
  width: CONTAINER_W,
  height: CONTAINER_H,
  title: "PrivateTranscribe", // GNOME names the overlay by this, such as in "... is ready"
  icon: getWindowIcon(),
  webPreferences: {
    preload: path.join(__dirname, "..", "..", "preload.js"),
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    // The overlay is never the focused window during a dictation, and Chromium
    // treats an unfocused or occluded window as hidden: requestAnimationFrame
    // stops and setTimeout drops to about once a second. The level meter is
    // driven by requestAnimationFrame, so throttling freezes the bars mid
    // dictation while the recording itself carries on in the main process.
    backgroundThrottling: false,
  },
  frame: false,
  alwaysOnTop: true,
  resizable: false,
  transparent: true,
  // Fully transparent rather than Electron's opaque default, so the frames
  // before the renderer paints show the desktop and not a 400x500 box.
  backgroundColor: "#00000000",
  show: false, // Start hidden, show after setup
  // The dictation overlay is a passive control, not the main application surface.
  // Keeping it out of Alt-Tab/taskbar and non-focusable on Windows avoids stealing
  // focus from fullscreen games and reduces DWM/topmost-window churn while gaming.
  // The control panel remains the discoverable taskbar window.
  skipTaskbar: process.platform === "win32",
  visibleOnAllWorkspaces: process.platform !== "win32",
  fullScreenable: false,
  hasShadow: false, // Remove shadow for cleaner look
  acceptsFirstMouse: true, // Accept clicks even when not focused
  ...overlayWindowTraits(process.platform),
};

// Control panel window configuration
const CONTROL_PANEL_CONFIG = {
  width: 1200,
  height: 800,
  minWidth: 960,
  minHeight: 640, // fits 1080p at 150% scaling (~672px usable height after taskbar)
  icon: getWindowIcon(),
  webPreferences: {
    preload: path.join(__dirname, "..", "..", "preload.js"),
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    spellcheck: false,
  },
  title: "PrivateTranscribe",
  resizable: true,
  show: false,
  frame: false,
  // Electron's unset default is white, and the renderer cannot paint over it
  // until the bundle has parsed and React has mounted. Without this the window's
  // first frames are a white 1200x800 rectangle. Must stay equal to
  // --color-background in index.css, or the handover flashes.
  backgroundColor: "#080908",
  ...(process.platform === "darwin" && {
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 20, y: 20 },
  }),
  transparent: false,
  minimizable: true,
  maximizable: true,
  closable: true,
  fullscreenable: true,
  skipTaskbar: false, // Ensure control panel stays in taskbar
  alwaysOnTop: false, // Control panel should not be always on top
  visibleOnAllWorkspaces: false, // Control panel should stay in its workspace
  type: "normal", // Ensure it's a normal window, not a panel
};

// Window positioning utilities
class WindowPositionUtil {
  static getMainWindowPosition(display) {
    const workArea = display.workArea || display.bounds;
    // Position the fixed CONTAINER_W×CONTAINER_H window so the button lands at
    // bottom-center of the work area (matching the old BASE-window default position).
    const x = Math.round(workArea.x + (workArea.width - CONTAINER_W) / 2);
    const y = Math.round(workArea.y + workArea.height - CONTAINER_H);
    return { x, y, width: CONTAINER_W, height: CONTAINER_H };
  }

  static getTaskbarEdge(display) {
    const bounds = display.bounds || {};
    const workArea = display.workArea || bounds;
    const insets = {
      left: Math.max(0, workArea.x - bounds.x),
      right: Math.max(0, bounds.x + bounds.width - (workArea.x + workArea.width)),
      top: Math.max(0, workArea.y - bounds.y),
      bottom: Math.max(0, bounds.y + bounds.height - (workArea.y + workArea.height)),
    };

    let edge = "bottom";
    let maxInset = 0;
    for (const [candidateEdge, inset] of Object.entries(insets)) {
      if (inset > maxInset) {
        maxInset = inset;
        edge = candidateEdge;
      }
    }

    // Auto-hidden taskbars can make workArea equal bounds. Bottom is the least surprising
    // fallback and matches the current Windows 11 default.
    return edge;
  }

  static clampButtonCenter(btnX, btnY, area, platform = process.platform) {
    const clampedBtnX = Math.max(
      area.x + BUTTON_HALF,
      Math.min(btnX, area.x + area.width - BUTTON_HALF)
    );
    const clampedBtnY = Math.max(
      area.y + BUTTON_HALF,
      Math.min(btnY, area.y + area.height - BUTTON_HALF)
    );
    let x = Math.round(clampedBtnX - BUTTON_OFFSET_X);
    let y = Math.round(clampedBtnY - BUTTON_OFFSET_Y);
    if (platform === "linux") {
      // Ubuntu's dock is at the left, so the button snaps to the edge where the
      // menu and the messages are cut off. GNOME kept the whole window on
      // screen while it managed the overlay; now the app has to.
      x = Math.max(area.x, Math.min(x, area.x + area.width - CONTAINER_W));
      y = Math.max(area.y, Math.min(y, area.y + area.height - CONTAINER_H));
    }
    return { x, y };
  }

  static getTaskbarSnappedPosition(x, y, _width, _height, display) {
    const workArea = display.workArea || display.bounds;
    const edge = this.getTaskbarEdge(display);
    const proposedBtnX = x + BUTTON_OFFSET_X;
    const proposedBtnY = y + BUTTON_OFFSET_Y;

    let btnX = proposedBtnX;
    let btnY = proposedBtnY;

    if (edge === "left" || edge === "right") {
      // Keep the button just inside the usable work area, aligned to the taskbar
      // edge. Placing it inside the Windows taskbar band depends on shell z-order
      // and gets hidden permanently after Start/taskbar interactions.
      btnX =
        edge === "left"
          ? workArea.x + TASKBAR_SNAP_OFFSET
          : workArea.x + workArea.width - TASKBAR_SNAP_OFFSET;
      btnY = Math.max(
        workArea.y + BUTTON_HALF,
        Math.min(proposedBtnY, workArea.y + workArea.height - BUTTON_HALF)
      );
    } else {
      btnX = Math.max(
        workArea.x + BUTTON_HALF,
        Math.min(proposedBtnX, workArea.x + workArea.width - BUTTON_HALF)
      );
      btnY =
        edge === "top"
          ? workArea.y + TASKBAR_SNAP_OFFSET
          : workArea.y + workArea.height - TASKBAR_SNAP_OFFSET;
    }

    return this.clampButtonCenter(btnX, btnY, workArea);
  }

  static clampPosition(x, y, width, height, workArea) {
    // Clamp so the full 44px button stays visible within the work area.
    // We clamp against the button *edge* (not just center) so the button can't hang off screen.
    // width/height are accepted for API compatibility but the window is always CONTAINER_W × CONTAINER_H.
    return this.clampButtonCenter(x + BUTTON_OFFSET_X, y + BUTTON_OFFSET_Y, workArea);
  }

  static setupAlwaysOnTop(window, options = {}) {
    const { aboveTaskbar = false } = options;

    if (process.platform === "darwin") {
      // macOS: Use panel level for proper floating behavior
      // This ensures the window stays on top across spaces and fullscreen apps
      window.setAlwaysOnTop(true, "floating", 1);
      window.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true, // Keep Dock/Command-Tab behaviour
      });
      window.setFullScreenable(false);

      // Ensure window level is maintained
      if (window.isVisible()) {
        window.setAlwaysOnTop(true, "floating", 1);
      }
    } else if (process.platform === "win32") {
      // Use the higher screen-saver level only when the user explicitly opts into
      // snapping the overlay to the taskbar edge. The taskbar can reassert its
      // own topmost z-order after Start/taskbar interaction, and pop-up-menu is
      // not always enough to lift the overlay back over it.
      // Keep the normal passive overlay at "floating" to avoid compositor churn
      // in fullscreen games (reported with Minecraft/Tekkit).
      window.setAlwaysOnTop(true, aboveTaskbar ? "screen-saver" : "floating");
      if (aboveTaskbar && typeof window.moveTop === "function") {
        window.moveTop();
      }
    } else {
      // Linux - "screen-saver" is the highest named level Electron exposes for X11/Wayland.
      // On Unity desktop (Compiz/Mutter), this maps to _NET_WM_STATE_ABOVE which should
      // keep the overlay above normal application windows.  However the compositor is not
      // obliged to honour it when a fullscreen or override-redirect window takes focus
      // (e.g. a Unity game running at native resolution).  Known constraints:
      //   • X11/Unity: topmost is advisory - fullscreen windows or those with
      //     _NET_WM_STATE_FULLSCREEN may still occlude the overlay.
      //   • Wayland: no equivalent global always-on-top protocol; "screen-saver" is
      //     passed as a hint but compositor behaviour is undefined.
      //   • GNOME Shell (X11 or Wayland): generally respects the level.
      // Mitigation: a debounced re-apply is triggered on every blur event (windowManager.js).
      window.setAlwaysOnTop(true, "screen-saver");

      // Unconditionally push to front so the Z-order is refreshed even when the window
      // manager deferred the _NET_WM_STATE update to the next event-loop tick.
      window.moveTop();
    }

    // Bring window to front if visible (macOS / Windows path falls through here)
    if (window.isVisible() && process.platform !== "linux") {
      window.moveTop();
    }
  }

  static setupControlPanel(window) {
    // Control panel should behave like a normal application window
    // This is only called once during window creation
    // No need to repeatedly set these values
  }
}

/**
 * Decides whether a `moved` event on the overlay window is the user's choice,
 * worth remembering, or the operating system's doing, which is not.
 *
 * Windows moves every window off a monitor the moment it drops - a screen
 * that powers down, a cable, a dock. That move used to be saved as if the
 * user had dragged the overlay there, so when the monitor came back the app
 * faithfully restored the wrong screen. Kristian saw it as the overlay stuck
 * on his 1080p side screen after his 1440p main screen blinked off and on.
 *
 * The user can only move the overlay by dragging it, so a move that is not a
 * drag and lands on a different display than the last spot the user chose is
 * the OS. So is any move inside the quiet window that a display change opens.
 */
function shouldPersistOverlayMove({
  isDragging = false,
  now = Date.now(),
  ignoreUntil = 0,
  previousDisplayId = null,
  nextDisplayId = null,
} = {}) {
  if (isDragging) {
    return { persist: true, reason: "drag" };
  }
  if (now < ignoreUntil) {
    return { persist: false, reason: "display-change-quiet-window" };
  }
  if (previousDisplayId !== null && nextDisplayId !== null && previousDisplayId !== nextDisplayId) {
    return { persist: false, reason: "os-moved-to-other-display" };
  }
  return { persist: true, reason: "same-display" };
}

module.exports = {
  getWindowIcon,
  MAIN_WINDOW_CONFIG,
  CONTROL_PANEL_CONFIG,
  overlayWindowTraits,
  shouldPersistOverlayMove,
  CONTAINER_W,
  CONTAINER_H,
  BUTTON_OFFSET_X,
  BUTTON_OFFSET_Y,
  BUTTON_HALF,
  TASKBAR_SNAP_GAP,
  TASKBAR_SNAP_OFFSET,
  WindowPositionUtil,
};

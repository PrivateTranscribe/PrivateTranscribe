// Keeps the Control Panel within the screen it is on (#217).
//
// Its minimum size, 960x640, is wider than a 1024x768 screen's work area with
// Ubuntu's Dock, and than a small laptop's at high scaling. The right edge then
// ran off the screen, with first-run setup's Next button on it, and the window
// could not be made smaller.

/** A drag sends a move for every step, and a display change several events in a row. */
const SETTLE_MS = 400;
/** Fractional scaling can give a size back a pixel off from what was set. */
const ROUNDING_PX = 2;
/**
 * The invisible border Electron draws the shadow in around a frameless window
 * on Linux, both sides together (measured on Ubuntu 24.04 and 26.04). Electron
 * adds it to the minimum size, also for a maximised window, which has none: a
 * minimum as wide as the screen then ran off it by this much.
 */
const LINUX_BORDER = { width: 32, height: 42 };
const NO_BORDER = { width: 0, height: 0 };

const clamp = (value, low, high) => Math.max(low, Math.min(value, high));

/**
 * The window's minimum size and bounds on a display with this work area.
 * `wanted` is the size it has when there is room for it, and `border` what the
 * platform adds to the minimum size.
 */
function fitToWorkArea({ bounds, wanted, minimum, workArea, border = NO_BORDER }) {
  const width = Math.min(wanted.width, workArea.width);
  const height = Math.min(wanted.height, workArea.height);
  return {
    minimum: {
      width: Math.min(minimum.width, workArea.width - border.width),
      height: Math.min(minimum.height, workArea.height - border.height),
    },
    bounds: {
      x: clamp(bounds.x, workArea.x, workArea.x + workArea.width - width),
      y: clamp(bounds.y, workArea.y, workArea.y + workArea.height - height),
      width,
      height,
    },
  };
}

const sameSize = (a, b) =>
  Math.abs(a.width - b.width) <= ROUNDING_PX && Math.abs(a.height - b.height) <= ROUNDING_PX;

const holds = (area, size) =>
  size.width <= area.width + ROUNDING_PX && size.height <= area.height + ROUNDING_PX;

/**
 * Fit the window to its display now, and again whenever it lands on another
 * display or the display changes. After the start it is resized only on a
 * display too small for its usual minimum, and to give back a size this had to
 * shrink. A window the user spread over several displays keeps its size.
 */
function keepControlPanelOnScreen(win, screen, minimum, platform = process.platform) {
  const border = platform === "linux" ? LINUX_BORDER : NO_BORDER;
  let fittedTo = null;
  let lastArea = null;
  let wanted = null;
  let shrunkTo = null;
  let timer = null;

  const fit = () => {
    if (win.isDestroyed()) return;
    // These have a size of their own; `restore` and `unmaximize` ask again.
    if (win.isMinimized() || win.isMaximized() || win.isFullScreen()) return;
    const bounds = win.getBounds();
    const { id, workArea } = screen.getDisplayMatching(bounds);
    const display = JSON.stringify([id, workArea]);
    if (display === fittedTo) return;
    fittedTo = display;
    const atStart = !lastArea;
    const spread = !atStart && !holds(lastArea, bounds) && screen.getAllDisplays().length > 1;
    const wasShrunk = Boolean(shrunkTo && sameSize(bounds, shrunkTo));
    lastArea = workArea;

    if (!wasShrunk) wanted = { width: bounds.width, height: bounds.height };
    const next = fitToWorkArea({ bounds, wanted, minimum, workArea, border });
    win.setMinimumSize(next.minimum.width, next.minimum.height);
    if (spread || !(atStart || wasShrunk || !holds(workArea, minimum))) {
      shrunkTo = null;
      return;
    }
    shrunkTo = sameSize(next.bounds, wanted) ? null : next.bounds;
    const tooLarge = bounds.width > workArea.width || bounds.height > workArea.height;
    if (tooLarge || !sameSize(next.bounds, bounds)) win.setBounds(next.bounds);
  };
  const fitOnceSettled = () => {
    clearTimeout(timer);
    timer = setTimeout(fit, SETTLE_MS);
  };

  const displayEvents = ["display-metrics-changed", "display-added", "display-removed"];
  for (const event of displayEvents) screen.on(event, fitOnceSettled);
  for (const event of ["move", "restore", "unmaximize", "leave-full-screen"]) {
    win.on(event, fitOnceSettled);
  }
  win.once("closed", () => {
    clearTimeout(timer);
    for (const event of displayEvents) screen.removeListener(event, fitOnceSettled);
  });
  fit();
}

module.exports = { fitToWorkArea, keepControlPanelOnScreen, SETTLE_MS };

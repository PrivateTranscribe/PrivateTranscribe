/**
 * On Linux, quit the app before the PC shuts down or restarts.
 *
 * The end of a session kills all the app's processes at once. Chromium's
 * graphics process went first, could not be started again, and the main process
 * then crashed on purpose, which left a crash file in /var/crash (#241).
 *
 * Electron holds the shutdown back (a logind delay lock) for as long as this
 * event has a listener. The app then quits as on any other quit, with the
 * engines stopped and everything saved. Ubuntu waits 5 seconds at most.
 */
function quitBeforeShutdown({ app, powerMonitor, platform = process.platform, logger }) {
  if (platform !== "linux") return;
  // Electron takes the lock when a "shutdown" listener is added, except when it
  // is the first listener of any kind: that one only starts the monitor. So
  // another listener goes first.
  powerMonitor.on("resume", () => {});
  powerMonitor.on("shutdown", (event) => {
    logger?.debug("Quit: the PC is shutting down");
    event.preventDefault();
    app.quit();
  });
}

const GPU_LIMIT_OFF = "disable-gpu-process-crash-limit";
/** At a log-out the failed start follows a killed graphics process within this time. */
const LOG_OUT_MS = 1000;
/** Chromium forgets a lost graphics process after this time. */
const FORGET_MS = 5 * 60 * 1000;

/**
 * On Linux, quit the app when the user logs out.
 *
 * GNOME does not tell the app. It ends only the helper processes Chromium
 * started first, and without them no graphics process can be started any more.
 * After three tries within a few milliseconds Chromium crashes on purpose,
 * which left a crash file at every log-out (#241).
 *
 * With Chromium's limit off, the failed start reaches the app, which then quits
 * as on any other quit. On a PC with a broken driver that same limit is what
 * makes Chromium draw without the graphics card, after the third crash. Chromium
 * counts them with the limit off too, so it comes back at the second one. A
 * graphics process that was killed may be the start of a log-out, so the limit
 * then waits a moment for the failed start.
 *
 * Returns whether the session has ended. The app's pages are gone then too, and
 * a quit that closes the windows can wait for one of them for ever, so the
 * caller has to end the app without that once everything is saved.
 */
function quitAfterLogOut({ app, platform = process.platform, logger }) {
  let sessionEnded = false;
  const hasEnded = () => sessionEnded;
  if (platform !== "linux") return hasEnded;
  app.commandLine.appendSwitch(GPU_LIMIT_OFF);
  let lastLoss = -Infinity;
  const giveBackLimit = () => {
    if (!sessionEnded) app.commandLine.removeSwitch(GPU_LIMIT_OFF);
  };
  app.on("child-process-gone", (_event, { type, reason }) => {
    if (type !== "GPU" || sessionEnded) return;
    if (reason === "launch-failed") {
      sessionEnded = true;
      logger?.debug("Quit: no graphics process can be started, the session has ended");
      app.quit();
      return;
    }
    if (reason === "clean-exit") return;
    const again = Date.now() - lastLoss <= FORGET_MS;
    lastLoss = Date.now();
    if (!again) return;
    if (reason === "killed") setTimeout(giveBackLimit, LOG_OUT_MS);
    else giveBackLimit();
  });
  return hasEnded;
}

module.exports = { quitBeforeShutdown, quitAfterLogOut };

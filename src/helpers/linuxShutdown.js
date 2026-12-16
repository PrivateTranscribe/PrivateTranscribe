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

/**
 * On Linux, quit the app when the user logs out.
 *
 * GNOME does not tell the app. It ends only the helper processes Chromium
 * started first, and without them no graphics process can be started any more.
 * After three tries within a few milliseconds Chromium crashes on purpose,
 * which left a crash file at every log-out (#241).
 *
 * With Chromium's limit off, the failed start reaches the app, which then quits
 * as on any other quit. A graphics process that crashed is another matter: the
 * limit comes back then, because it is what makes Chromium draw without the
 * graphics card on a PC with a broken driver.
 */
function quitAfterLogOut({ app, platform = process.platform, logger }) {
  if (platform !== "linux") return;
  app.commandLine.appendSwitch(GPU_LIMIT_OFF);
  let quitting = false;
  app.on("child-process-gone", (_event, { type, reason }) => {
    if (type !== "GPU" || quitting) return;
    if (reason === "launch-failed") {
      quitting = true;
      logger?.debug("Quit: no graphics process can be started, the session has ended");
      app.quit();
    } else if (reason !== "killed" && reason !== "clean-exit") {
      app.commandLine.removeSwitch(GPU_LIMIT_OFF);
    }
  });
}

module.exports = { quitBeforeShutdown, quitAfterLogOut };

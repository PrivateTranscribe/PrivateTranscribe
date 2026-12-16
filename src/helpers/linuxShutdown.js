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

module.exports = { quitBeforeShutdown };

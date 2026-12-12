/**
 * The app's quit sequence, kept out of main.js so a test can run it.
 *
 * The first `before-quit` is cancelled so the engine servers can stop before
 * the process exits; otherwise whisper-server, the Parakeet host and
 * llama-server outlive the app. Once every stop has settled the handler quits
 * again, and that second `before-quit` passes straight through.
 *
 * Cancelling the quit is a promise to send it again. A teardown step that
 * throws must therefore never end the handler: the app would stay open with
 * its windows and ignore the quit, and an update installs on quit. Every step
 * and every stop is caught and reported on its own, so the rest still run and
 * the second quit always goes out.
 *
 * The second quit is sent from a new turn of the event loop, never from inside
 * the first one. Electron stores what the first `before-quit` returned only
 * after its listeners have run, so a quit sent while it is still emitting would
 * have its "quitting" flag overwritten, and the app would close its windows
 * and stay running.
 *
 * While an update is installing the quit is not cancelled. The updater has
 * stopped the servers itself and its installer is waiting for the app to exit.
 *
 * @param {object} options
 * @param {() => void} options.quit Sends the second quit.
 * @param {() => boolean} options.isInstalling True while an update is installing.
 * @param {Array<[string, () => void]>} options.steps Synchronous teardown, in order.
 * @param {Array<[string, () => unknown]>} options.stops Asynchronous stops, started together.
 * @param {(...args: unknown[]) => void} options.logError
 * @param {(...args: unknown[]) => void} [options.logDebug] Marks each stage, so a
 *   quit that stalls shows in the debug log how far it came.
 * @returns {(event?: { preventDefault?: () => void }) => Promise<void> | undefined}
 */
function createBeforeQuitHandler({ quit, isInstalling, steps, stops, logError, logDebug }) {
  let started = false;

  const mark = (stage) => {
    try {
      if (logDebug) logDebug(`Quit: ${stage}`);
    } catch {
      // A log line is never worth a quit.
    }
  };

  const report = (name, error) => {
    try {
      logError(`Quit teardown: "${name}" failed:`, error);
    } catch {
      // The log is the last place to say it; the quit matters more.
    }
  };

  const attempt = (name, run) => {
    try {
      return run();
    } catch (error) {
      report(name, error);
      return undefined;
    }
  };

  return function onBeforeQuit(event) {
    if (started) {
      mark("second before-quit, let through");
      return undefined; // The quit this handler sends below.
    }
    started = true;

    const installing = Boolean(attempt("update install check", isInstalling));
    if (!installing && event && event.preventDefault) {
      attempt("cancel the first quit", () => event.preventDefault());
    }
    mark(installing ? "before-quit while an update installs" : "first before-quit, cancelled");

    for (const [name, step] of steps) {
      attempt(name, step);
    }

    const stopping = stops.map(([name, stop]) =>
      // Inside an async function a synchronous throw becomes a rejection too.
      (async () => stop())().catch((error) => report(name, error))
    );

    return Promise.all(stopping).then(
      () =>
        new Promise((resolve) => {
          setImmediate(() => {
            if (!installing) {
              mark("engines stopped, sending the second quit");
              attempt("second quit", quit);
            }
            resolve();
          });
        })
    );
  };
}

module.exports = { createBeforeQuitHandler };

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
 * While an update is installing the quit is not cancelled. The updater has
 * stopped the servers itself and its installer is waiting for the app to exit.
 *
 * @param {object} options
 * @param {() => void} options.quit Sends the second quit.
 * @param {() => boolean} options.isInstalling True while an update is installing.
 * @param {Array<[string, () => void]>} options.steps Synchronous teardown, in order.
 * @param {Array<[string, () => unknown]>} options.stops Asynchronous stops, started together.
 * @param {(...args: unknown[]) => void} options.logError
 * @returns {(event?: { preventDefault?: () => void }) => Promise<void> | undefined}
 */
function createBeforeQuitHandler({ quit, isInstalling, steps, stops, logError }) {
  let started = false;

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
    if (started) return undefined; // The quit this handler sends below.
    started = true;

    const installing = Boolean(attempt("update install check", isInstalling));
    if (!installing && event && event.preventDefault) {
      attempt("cancel the first quit", () => event.preventDefault());
    }

    for (const [name, step] of steps) {
      attempt(name, step);
    }

    const stopping = stops.map(([name, stop]) =>
      // Inside an async function a synchronous throw becomes a rejection too.
      (async () => stop())().catch((error) => report(name, error))
    );

    return Promise.all(stopping).then(() => {
      if (!installing) attempt("second quit", quit);
    });
  };
}

module.exports = { createBeforeQuitHandler };

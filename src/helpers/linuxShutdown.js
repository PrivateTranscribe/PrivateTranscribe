/**
 * Start a normal quit, unless one is under way. A restart from GNOME's menu is
 * announced twice, and a second quit is let through before the engines have
 * stopped.
 */
function quitOnce(app) {
  let quitting = false;
  app.on("before-quit", () => (quitting = true));
  return () => {
    if (!quitting) app.quit();
  };
}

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
  const quit = quitOnce(app);
  // Electron takes the lock when a "shutdown" listener is added, except when it
  // is the first listener of any kind: that one only starts the monitor. So
  // another listener goes first.
  powerMonitor.on("resume", () => {});
  powerMonitor.on("shutdown", (event) => {
    logger?.debug("Quit: the PC is shutting down");
    event.preventDefault();
    quit();
  });
}

const GPU_LIMIT_OFF = "disable-gpu-process-crash-limit";
/** At a log-out the failed start follows a killed graphics process within this time. */
const LOG_OUT_MS = 1000;
/** Chromium forgets a lost graphics process after this time. */
const FORGET_MS = 5 * 60 * 1000;
/**
 * What Chromium gets to write the settings when the screen is gone. GNOME stops
 * the session's D-Bus about 150 ms after the screen, and Chromium crashes on
 * purpose when that goes.
 */
const SAVE_MS = 50;

/**
 * On Linux, quit the app when the user logs out.
 *
 * This is for a log-out nobody told the app of. GNOME ends only the helper
 * processes Chromium started first, and without them no graphics process can be
 * started any more. After three tries within a few milliseconds Chromium
 * crashes on purpose, which left a crash file at every log-out (#241).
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
  const quit = quitOnce(app);
  let lastLoss = -Infinity;
  const giveBackLimit = () => {
    if (!sessionEnded) app.commandLine.removeSwitch(GPU_LIMIT_OFF);
  };
  app.on("child-process-gone", (_event, { type, reason }) => {
    if (type !== "GPU" || sessionEnded) return;
    if (reason === "launch-failed") {
      sessionEnded = true;
      logger?.debug("Quit: no graphics process can be started, the session has ended");
      quit();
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

const SESSION_MANAGER = "org.gnome.SessionManager";
const SESSION_MANAGER_PATH = "/org/gnome/SessionManager";
const SESSION_CLIENT = "org.gnome.SessionManager.ClientPrivate";
/**
 * GNOME waits 10 to 90 s for an answer. A quit that hangs must not hold the user
 * up, so it gets the 5 s it has when the PC shuts down.
 */
const ANSWER_MS = 5000;

/**
 * On GNOME, sign the app up for the end of the session, so that a log-out, or a
 * restart from GNOME's menu, waits for a normal quit.
 *
 * Electron does not do this. GNOME then takes the screen away without a word,
 * and nothing that runs after that is certain: in one of eight tries GTK ended
 * the app before any handler.
 */
async function quitWhenGnomeAsks({
  app,
  platform = process.platform,
  loadDbus = () => require("@homebridge/dbus-native"),
  logger,
}) {
  if (platform !== "linux") return;
  const quit = quitOnce(app);
  try {
    const bus = loadDbus().sessionBus();
    bus.connection.on("error", (error) => {
      logger?.debug("The session's D-Bus connection failed", { error: error?.message });
    });
    const call = (message, onReply = () => {}) =>
      new Promise((resolve, reject) => {
        bus.invoke({ destination: SESSION_MANAGER, ...message }, (error, value) => {
          if (error) return reject(new Error(String(error.message ?? error)));
          onReply(value);
          resolve();
        });
      });
    const listen = (client) => {
      const on = (signal, listener) =>
        bus.signals.on(bus.mangle(client, SESSION_CLIENT, signal), listener);
      const agree = () =>
        call({
          path: client,
          interface: SESSION_CLIENT,
          member: "EndSessionResponse",
          signature: "bs",
          body: [true, ""],
        }).catch((error) => logger?.debug("GNOME took no answer", { error: error.message }));

      on("QueryEndSession", agree);
      on("EndSession", () => {
        logger?.debug("Quit: GNOME ends the session");
        // The end of the app is the answer GNOME waits for.
        setTimeout(agree, ANSWER_MS).unref?.();
        quit();
      });
    };
    await new Promise((resolve, reject) => {
      bus.addMatch(
        `type='signal',sender='${SESSION_MANAGER}',interface='${SESSION_CLIENT}'`,
        (e) => (e ? reject(new Error(String(e.message ?? e))) : resolve())
      );
    });
    // Listening starts in the reply itself. A signal right behind it would be
    // gone by the time something that waits for the reply runs.
    await call(
      {
        path: SESSION_MANAGER_PATH,
        interface: SESSION_MANAGER,
        member: "RegisterClient",
        signature: "ss",
        body: ["privatetranscribe", ""],
      },
      listen
    );
    logger?.debug("GNOME will tell the app when the session ends");
  } catch (error) {
    // Another desktop, or no desktop: quitAfterLogOut and endWithTheScreen are left.
    logger?.debug("No GNOME session to sign up with", { error: error?.message });
  }
}

/** The processes this app started itself, read without waiting for anything. */
function ownChildren(fs = require("fs")) {
  const children = [];
  for (const thread of fs.readdirSync("/proc/self/task")) {
    const list = fs.readFileSync(`/proc/self/task/${thread}/children`, "utf8");
    children.push(...list.split(" ").map(Number).filter(Boolean));
  }
  return children;
}

/**
 * On Linux, leave nothing behind when the app loses its screen without warning,
 * as at a log-out from a desktop that does not tell the app.
 *
 * Electron then ends the app at once. "quit" is the only event it still sends,
 * so the normal quit never stops the engines. They and Chromium's own helpers
 * ran on for ten seconds, until Ubuntu ended them, and a setting changed just
 * before was lost.
 *
 * No more than this one event runs, so nothing here can wait for an answer.
 */
function endWithTheScreen({
  app,
  saveSettings,
  platform = process.platform,
  children = ownChildren,
  kill = process.kill,
  logger,
}) {
  if (platform !== "linux") return;
  // A normal quit sends this once every engine has stopped and every window is
  // closed. The screen can also go while the engines are still stopping.
  let quitNormally = false;
  app.on("will-quit", () => (quitNormally = true));
  app.on("quit", () => {
    if (quitNormally) return;
    logger?.debug("Quit: not a normal one, ending every helper");
    try {
      saveSettings();
      // Chromium writes them on a thread of its own, which the app would not
      // wait for.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SAVE_MS);
    } catch (error) {
      logger?.warn("Quit: the settings could not be saved", { error: error.message });
    }
    let pids = [];
    try {
      pids = children();
    } catch (error) {
      logger?.warn("Quit: the helpers could not be listed", { error: error.message });
    }
    for (const pid of pids) {
      try {
        kill(pid, "SIGKILL");
      } catch {
        // It ended by itself in the meantime.
      }
    }
  });
}

/**
 * End the app, once the engines have stopped. `app.quit` closes the windows and
 * waits for them, which on Linux can take for ever:
 *
 * - After a log-out there is no page left to close.
 * - While the app still starts, the start makes one more window after the others
 *   were closed. A log-out then waited until `ANSWER_MS` was over.
 */
function finishQuit({ app, sessionHasEnded, startupDone, platform = process.platform }) {
  if (platform === "linux" && (sessionHasEnded || !startupDone)) app.exit(0);
  else app.quit();
}

module.exports = {
  quitBeforeShutdown,
  quitWhenGnomeAsks,
  quitAfterLogOut,
  endWithTheScreen,
  finishQuit,
};

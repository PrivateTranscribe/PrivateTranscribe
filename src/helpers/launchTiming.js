const debugLogger = require("./debugLogger");

/**
 * How long after process start the app reaches each launch stage that decides
 * when the dictation key answers. One debug line per stage, the first time it
 * is reached; a hotkey changed later in the session is not a launch stage.
 *
 * performance.now() in the main process counts from process start.
 */
const reached = new Set();

function markLaunchStage(stage) {
  if (reached.has(stage)) return;
  reached.add(stage);
  debugLogger.debug("Launch timing", {
    stage,
    msSinceProcessStart: Math.round(performance.now()),
  });
}

module.exports = { markLaunchStage };

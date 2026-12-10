const debugLogger = require("./debugLogger");

/**
 * How long after process start the app reaches each launch stage that decides
 * when the dictation key answers. One debug line per stage, the first time it
 * is reached; a hotkey changed later in the session is not a launch stage.
 *
 * performance.now() in the main process counts from process start.
 */
const reached = new Map();

function markLaunchStage(stage) {
  if (reached.has(stage)) return;
  const msSinceProcessStart = Math.round(performance.now());
  reached.set(stage, msSinceProcessStart);
  debugLogger.debug("Launch timing", { stage, msSinceProcessStart });
}

/** The stages reached so far, for the speed benchmark. */
function getLaunchStages() {
  return Object.fromEntries(reached);
}

module.exports = { markLaunchStage, getLaunchStages };

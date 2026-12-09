"use strict";

// What the renderer may ask of a Converse session. The renderer is web content,
// so anything it sends over IPC is treated as untrusted input to a process that
// runs Claude Code with the user's rights.
const fs = require("fs");
const path = require("path");

// Set only by the e2e fixture or by hand for a test run, never by the app.
// It unlocks the two test hooks: a custom --settings file, which can carry
// hooks that run commands, and a standing "allow" for every permission
// question, which skips the user's say on each tool call.
const CONVERSE_TEST_FLAG = "PRIVATETRANSCRIBE_DIAG_ENABLE_CONVERSE_TEST";

function converseTestHooksEnabled(env = process.env) {
  return env?.[CONVERSE_TEST_FLAG] === "1";
}

function refuse(message, code) {
  return Object.assign(new Error(message), { code });
}

/**
 * Checks converse-start options from the renderer and returns the ones the
 * session may use. Throws when a test-only option arrives without the flag, or
 * when the folder is not an existing absolute directory.
 */
function resolveConverseStartOptions(options, { env = process.env } = {}) {
  const { cwd, settingsFile = null, ...rest } = options || {};

  if (settingsFile && !converseTestHooksEnabled(env)) {
    throw refuse("A custom settings file is only accepted in a test run", "converse-test-only");
  }
  if (settingsFile && (typeof settingsFile !== "string" || !path.isAbsolute(settingsFile))) {
    throw refuse("The settings file must be an absolute path", "converse-bad-settings-file");
  }

  let folder;
  if (cwd !== undefined && cwd !== null && cwd !== "") {
    let isDirectory = false;
    if (typeof cwd === "string" && path.isAbsolute(cwd)) {
      try {
        isDirectory = fs.statSync(cwd).isDirectory();
      } catch {
        isDirectory = false;
      }
    }
    if (!isDirectory) {
      throw refuse("Converse needs an existing folder to work in", "converse-bad-cwd");
    }
    folder = cwd;
  }

  return { ...rest, cwd: folder, settingsFile: settingsFile || null };
}

/** Throws unless this is a test run; guards converse-permission-auto-answer. */
function assertConverseTestHooks(env = process.env) {
  if (!converseTestHooksEnabled(env)) {
    throw refuse(
      "Standing permission answers are only accepted in a test run",
      "converse-test-only"
    );
  }
}

module.exports = {
  CONVERSE_TEST_FLAG,
  converseTestHooksEnabled,
  resolveConverseStartOptions,
  assertConverseTestHooks,
};

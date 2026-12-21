"use strict";

/**
 * The apps a call can be written down from: every app that uses sound now, with
 * the one the user is most likely in a call with first.
 *
 * A known voice app on the microphone is a call. A browser on the microphone
 * that also plays sound is most likely one too (Google Meet, Teams on the web),
 * and so is any other app that does both, so no list has to name them all.
 */

const { execFile } = require("child_process");
const debugLogger = require("./debugLogger");
const { resolveAppAudioExecutable } = require("./appAudioCapture");
const { matchVoiceApp, normalizeProcessName } = require("./voiceApps");

const LIST_TIMEOUT_MS = 5000;
const MAX_LABEL_LENGTH = 40;
// A browser plays every tab as one app.
const BROWSERS = new Set(["chrome", "msedge", "firefox", "brave", "opera", "vivaldi", "arc"]);
// They sit between an app and the headset, and hold the microphone all day.
const SOUND_TOOLS = new Set(["audiodg", "svchost", "nvcontainer", "nvidia broadcast", "explorer"]);

const LIKELY = 2;

function likelihood({ id, onMic, playing }) {
  if (id && onMic) return 4;
  if (onMic && playing) return 3;
  if (id) return LIKELY;
  return onMic || playing ? 1 : 0;
}

/**
 * @param {Array<{ pid: number, name: string, title: string, processes: string[],
 *   onMic: boolean, playing: boolean }>} running what windows-app-audio.exe --list printed
 * @returns {Array<{ pid: number, processes: string[], id: string | null, label: string,
 *   browser: boolean, likely: boolean }>} `processes` are the names its sound comes under,
 *   and `id` is set for the voice apps in voiceApps.js
 */
function callApps(running) {
  return running
    .filter((app) => Number.isInteger(app?.pid) && app.pid > 0 && typeof app.name === "string")
    .map((app) => {
      const name = normalizeProcessName(app.name);
      const known = matchVoiceApp(name);
      const id = known?.id ?? null;
      return {
        pid: app.pid,
        name,
        processes: [name, ...(app.processes ?? []).map(normalizeProcessName)],
        id,
        label: (known?.label || String(app.title || "").trim() || app.name).slice(
          0,
          MAX_LABEL_LENGTH
        ),
        browser: BROWSERS.has(name),
        score: likelihood({ id, onMic: app.onMic === true, playing: app.playing === true }),
      };
    })
    .filter(({ name, score }) => score > 0 && !SOUND_TOOLS.has(name))
    .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label))
    .map(({ name, score, ...app }) => ({ ...app, likely: score >= LIKELY }));
}

/** The apps that use sound now, without this one. Never throws: no answer is no apps. */
function listCallApps({ run = execFile, resolveExecutable = resolveAppAudioExecutable } = {}) {
  return new Promise((resolve) => {
    const executable = resolveExecutable();
    if (!executable) return resolve([]);
    const options = { windowsHide: true, timeout: LIST_TIMEOUT_MS };
    run(executable, ["--list", `--ignore=${process.pid}`], options, (error, stdout) => {
      try {
        if (error) throw error;
        resolve(callApps(JSON.parse(stdout)));
      } catch (problem) {
        debugLogger.warn("The apps that use sound could not be listed", { error: problem.message });
        resolve([]);
      }
    });
  });
}

module.exports = { callApps, listCallApps };

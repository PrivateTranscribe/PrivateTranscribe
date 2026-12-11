/**
 * Where one dictation's time goes, from key release to paste.
 *
 * The overlay marks each stage boundary on its own clock (performance.now).
 * The main process times the stages inside the engine call and the paste and
 * hands back durations, which are folded in here. The summary holds durations
 * and lengths only, never the dictated text or a prompt.
 */

const round = (value) => (Number.isFinite(value) ? Math.round(value) : null);

const between = (marks, from, to) =>
  Number.isFinite(marks[from]) && Number.isFinite(marks[to])
    ? round(marks[to] - marks[from])
    : null;

const pick = (source, keys) => {
  const out = {};
  for (const key of keys) {
    const value = source?.[key];
    out[key] = typeof value === "number" ? round(value) : (value ?? null);
  }
  return out;
};

const ENGINE_STAGES = [
  "serverStartMs",
  "conversionMs",
  "speechDetectionMs",
  "speechNormalizeMs",
  "trimMs",
  "engineRequestMs",
];

const PASTE_STAGES = [
  "snapshotMs",
  "clipboardWriteMs",
  "waitBeforeHelperMs",
  "helperToCtrlVMs",
  "helperExitMs",
  "restoreWaitMs",
  // Inside the paste helper, from its own stage lines (#150).
  "helperStartMs",
  "helperWindowMs",
  "helperTextMs",
  "helperFieldReadMs",
  "helperGateMs",
];

/**
 * @param {() => number} [now] the clock; performance.now in the app.
 */
export function createDictationStageClock(now = () => performance.now()) {
  const marks = {};
  const details = {};
  return {
    marks,
    details,
    generation: null,
    mark(name) {
      marks[name] = now();
    },
    /** Keep a value the summary reports as it is, such as main-process timings. */
    note(name, value) {
      details[name] = value;
    },
  };
}

/**
 * Durations in milliseconds; null where a stage did not run or was not seen.
 * `totalMs` runs from the stop request to the paste call returning, or to the
 * end of delivery when nothing was pasted. `toCtrlVMs` adds the paste helper's
 * own offset to the moment the overlay asked for the paste, so it leaves out
 * one IPC hop.
 */
export function summarizeDictationStages(clock) {
  const { marks, details } = clock;
  const engine = details.engineStages || null;
  const paste = details.pasteStages || null;

  const engineCallMs = between(marks, "engineCallStarted", "engineCallReturned");
  const engineParts = engine ? pick(engine, ENGINE_STAGES) : null;
  const engineKnownMs = engineParts
    ? Object.values(engineParts).reduce((sum, value) => sum + (value ?? 0), 0)
    : null;

  const pasteCallMs = between(marks, "pasteStarted", "pasteReturned");
  const pasteParts = paste ? pick(paste, PASTE_STAGES) : null;
  const ctrlVAtMs = round(paste?.ctrlVAtMs);
  const toCtrlVMs =
    ctrlVAtMs !== null &&
    Number.isFinite(marks.pasteStarted) &&
    Number.isFinite(marks.stopRequested)
      ? round(marks.pasteStarted - marks.stopRequested + ctrlVAtMs)
      : null;

  const endMark = Number.isFinite(marks.pasteReturned) ? "pasteReturned" : "delivered";

  return {
    recorderStopMs: between(marks, "stopRequested", "recorderStopped"),
    finalDataWaitMs: between(marks, "recorderStopped", "finalDataReady"),
    assemblyMs: between(marks, "finalDataReady", "engineCallStarted"),
    engineCallMs,
    ...(engineParts || {}),
    engineIpcAndOtherMs:
      engineCallMs !== null && engineKnownMs !== null ? engineCallMs - engineKnownMs : null,
    speechMode: engine?.speechMode ?? null,
    engineChunks: engine?.engineChunks ?? null,
    textCleanupMs: between(marks, "engineCallReturned", "textReady"),
    beforeDeliveryMs: between(
      marks,
      "textReady",
      Number.isFinite(marks.historySaveStarted) ? "historySaveStarted" : "pasteStarted"
    ),
    historySaveMs: between(marks, "historySaveStarted", "historySaved"),
    pasteCallMs,
    ...(pasteParts || {}),
    toCtrlVMs,
    totalMs: between(marks, "stopRequested", endMark),
    audioDurationMs: round(details.audioDurationMs),
    audioSizeBytes: round(details.audioSizeBytes),
    outputTextLength: round(details.outputTextLength),
    mode: details.mode ?? null,
    model: details.model ?? null,
    computeMode: details.computeMode ?? null,
  };
}

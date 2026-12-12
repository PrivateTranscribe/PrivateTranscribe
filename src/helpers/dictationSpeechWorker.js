"use strict";

const fs = require("fs");
const crypto = require("crypto");
const {
  prepareSpeechPcm,
  createSpeechDetector,
  detectDictationRegions,
  detectSpeechRegions,
  MODEL_SHA256,
} = require("./dictationSpeech");

// One request per process. Native sherpa state never enters the main app or a
// worker thread that can take the main app down during inference or teardown.
// A process started ahead of its dictation first gets a warm message: it
// checks the model and builds the detector then, so the request only detects.
let warmed = null;

function verifyModel(modelPath) {
  const hash = crypto.createHash("sha256").update(fs.readFileSync(modelPath)).digest("hex");
  if (hash !== MODEL_SHA256) throw new Error("Speech detection model failed integrity check");
}

function warm(modelPath) {
  try {
    verifyModel(modelPath);
    warmed = { modelPath, detector: createSpeechDetector(modelPath) };
  } catch {
    // The request does the same work again and reports what failed.
    warmed = null;
  }
}

function prepare(workerData) {
  try {
    const ready = warmed?.modelPath === workerData.modelPath ? warmed : null;
    warmed = null;
    if (!ready) verifyModel(workerData.modelPath);
    const pcm = Buffer.from(workerData.pcm);
    // File transcription plans its own pieces, so it wants where speech is
    // rather than audio with the pauses already rewritten.
    if (workerData.regionsOnly) {
      const regions = detectSpeechRegions(pcm, workerData.modelPath, ready?.detector);
      return { ok: true, speechRegions: regions.map(({ start, end }) => [start, end]) };
    }
    const regions = detectDictationRegions(pcm, workerData.modelPath, ready?.detector);
    const result = prepareSpeechPcm(pcm, regions);
    const output = Uint8Array.from(result.pcm);
    return {
      ok: true,
      pcm: output,
      mode: result.mode,
      regions: result.regions,
      // Count only detected speech, before padding and joining the regions.
      speechSamples: regions.reduce((total, { start, end }) => total + end - start, 0),
      speechEndSample: result.speechEndSample,
    };
  } catch (error) {
    return { ok: false, error: error?.message || "Speech detection failed" };
  }
}

// Handles a warm message, then answers the one request this process serves.
function handle(data, reply) {
  if (data?.warm) {
    warm(data.modelPath);
    return;
  }
  reply(prepare(data));
}

if (process.parentPort) {
  process.parentPort.on("message", ({ data }) =>
    handle(data, (result) => process.parentPort.postMessage(result))
  );
} else {
  process.on("message", (data) => handle(data, (result) => process.send(result)));
}

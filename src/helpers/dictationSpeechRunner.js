"use strict";

const path = require("path");
const fs = require("fs");

function createSpeechProcess() {
  const hostPath = path.join(__dirname, "dictationSpeechWorker.js");
  if (process.versions.electron) {
    return require("electron").utilityProcess.fork(hostPath, [], {
      serviceName: "PrivateTranscribe Speech Detection",
      stdio: "ignore",
    });
  }
  // Benchmarks and unit tests run under Node, but need the same crash boundary.
  const child = require("child_process").fork(hostPath, [], {
    serialization: "advanced",
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
  });
  child.postMessage = (message) => child.send(message);
  return child;
}

function resolveSpeechModelPath(resourcesPath = process.resourcesPath) {
  const candidates = [
    ...(resourcesPath ? [path.join(resourcesPath, "models", "silero-vad.onnx")] : []),
    path.join(__dirname, "..", "..", "resources", "models", "silero-vad.onnx"),
  ];
  return candidates.find((file) => fs.existsSync(file)) || null;
}

// A worker thread shares native memory with the app. A sherpa access violation
// therefore kills the entire app, bypassing error/exit handlers and try/catch.
// Run this optional cleanup in a process so even native faults use the fallback.
function runSpeechProcess(
  pcm,
  { signal, timeoutMs, modelPath, createProcess, request, read, spare = null }
) {
  if (!modelPath || signal?.aborted)
    return Promise.resolve({
      available: false,
      reason: signal?.aborted ? "cancelled" : "model-unavailable",
    });
  return new Promise((resolve) => {
    let worker;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      try {
        worker?.kill();
      } catch {
        // The process may have already exited after a native fault.
      }
      resolve(result);
    };
    const onAbort = () => finish({ available: false, reason: "cancelled" });
    const timer = setTimeout(() => finish({ available: false, reason: "timeout" }), timeoutMs);
    try {
      const input = Uint8Array.from(pcm);
      worker = spare ? spare.worker : createProcess();
      signal?.addEventListener("abort", onAbort, { once: true });
      worker.once("message", (message) => {
        finish(
          (message?.ok && read(message)) || {
            available: false,
            reason: message?.error || "invalid-result",
          }
        );
      });
      worker.once("error", () => finish({ available: false, reason: "worker-error" }));
      worker.once("exit", () => finish({ available: false, reason: "worker-exited" }));
      const send = () => {
        if (settled) {
          // kill() before spawn can return false because no PID exists yet.
          try {
            worker.kill();
          } catch {
            // Already gone.
          }
          return;
        }
        try {
          worker.postMessage({ pcm: input, modelPath, ...request });
        } catch {
          finish({ available: false, reason: "worker-unavailable" });
        }
      };
      // A started spare has already spawned and will not say so again.
      if (spare?.spawned) send();
      else worker.once("spawn", send);
      // Abort can arrive while the process is being created.
      if (signal?.aborted) onAbort();
    } catch {
      finish({ available: false, reason: "worker-unavailable" });
    }
  });
}

// One detector process started ahead of the dictation that will use it, so
// the fork, the model check and the detector build happen while the user is
// still speaking. It is still used for one request only and then killed, so a
// native fault costs that one dictation and nothing else.
let spareSpeechProcess = null;
const SPARE_IDLE_MS = 3 * 60 * 1000;

function killSpare(spare) {
  // kill() before spawn has no PID to kill, so the spawn listener checks this.
  spare.disposed = true;
  clearTimeout(spare.idleTimer);
  try {
    spare.worker.kill();
  } catch {
    // Already gone.
  }
}

/**
 * Starts the next dictation's detector now. Called when a recording starts.
 * A spare that is already waiting is kept, and one nobody used is killed
 * after three minutes, so an idle app holds no detector.
 */
function prewarmDictationSpeech({
  modelPath = resolveSpeechModelPath(),
  createProcess = createSpeechProcess,
  idleMs = SPARE_IDLE_MS,
} = {}) {
  if (!modelPath) return false;
  const current = spareSpeechProcess;
  if (current && !current.exited && current.modelPath === modelPath) {
    if (current.createProcess === createProcess) {
      clearTimeout(current.idleTimer);
      current.idleTimer = setTimeout(() => disposeSpareDictationSpeech(), idleMs);
      current.idleTimer.unref?.();
      return true;
    }
  }
  disposeSpareDictationSpeech();
  let worker;
  try {
    worker = createProcess();
  } catch {
    return false;
  }
  const spare = {
    worker,
    modelPath,
    createProcess,
    spawned: false,
    exited: false,
    disposed: false,
    idleTimer: null,
  };
  const gone = () => {
    spare.exited = true;
    clearTimeout(spare.idleTimer);
    if (spareSpeechProcess === spare) spareSpeechProcess = null;
  };
  worker.once("exit", gone);
  worker.once("error", gone);
  worker.once("spawn", () => {
    spare.spawned = true;
    if (spare.disposed) {
      // Disposed while it was starting: nobody tracks it any more.
      try {
        worker.kill();
      } catch {
        // Already gone.
      }
      return;
    }
    try {
      // Checks and loads the model and builds the detector, then waits.
      worker.postMessage({ warm: true, modelPath });
    } catch {
      gone();
      killSpare(spare);
    }
  });
  // A waiting spare must not keep a Node process (a benchmark) alive.
  worker.unref?.();
  worker.channel?.unref?.();
  spare.idleTimer = setTimeout(() => disposeSpareDictationSpeech(), idleMs);
  spare.idleTimer.unref?.();
  spareSpeechProcess = spare;
  return true;
}

function disposeSpareDictationSpeech() {
  const spare = spareSpeechProcess;
  spareSpeechProcess = null;
  if (spare) killSpare(spare);
}

/** The waiting spare for this request, taken so no other request gets it. */
function takeSpare(modelPath, createProcess) {
  const spare = spareSpeechProcess;
  if (!spare || spare.exited) return null;
  if (spare.modelPath !== modelPath || spare.createProcess !== createProcess) return null;
  spareSpeechProcess = null;
  clearTimeout(spare.idleTimer);
  spare.worker.ref?.();
  spare.worker.channel?.ref?.();
  return spare;
}

async function prepareDictationSpeech(
  pcm,
  {
    signal,
    timeoutMs = 30000,
    modelPath = resolveSpeechModelPath(),
    createProcess = createSpeechProcess,
  } = {}
) {
  const run = (spare) =>
    runSpeechProcess(pcm, {
      signal,
      timeoutMs,
      modelPath,
      createProcess,
      spare,
      request: {},
      read: prepareReply,
    });
  const spare = modelPath && !signal?.aborted ? takeSpare(modelPath, createProcess) : null;
  if (!spare) return run(null);
  const result = await run(spare);
  // A spare that died is not this audio's fault until a fresh process agrees:
  // without the detector the dictation would lose its tail cut.
  if (result.reason === "worker-exited" || result.reason === "worker-error") return run(null);
  return result.available ? { ...result, prestarted: true } : result;
}

function prepareReply(message) {
  return (
    message.pcm instanceof Uint8Array && {
      available: true,
      pcm: Buffer.from(message.pcm),
      mode: message.mode,
      regions: message.regions,
      ...(Number.isInteger(message.speechSamples) && message.speechSamples >= 0
        ? { detectedSpeechSeconds: message.speechSamples / 16000 }
        : {}),
      ...(Number.isInteger(message.speechEndSample)
        ? { speechEndSample: message.speechEndSample }
        : {}),
    }
  );
}

/**
 * Where the detector hears speech, as [startSample, endSample] pairs at 16 kHz,
 * without changing the audio. `available: false` means the caller has no
 * opinion to act on and must keep its old behaviour.
 */
function detectSpeechRegionsIsolated(
  pcm,
  {
    signal,
    // The detector reads a recording at a few hundred times real time, so an
    // hour-long file needs more than the 30 s a dictation gets.
    timeoutMs = 30000 + Math.ceil(pcm.length / 32000) * 20,
    modelPath = resolveSpeechModelPath(),
    createProcess = createSpeechProcess,
  } = {}
) {
  return runSpeechProcess(pcm, {
    signal,
    timeoutMs,
    modelPath,
    createProcess,
    request: { regionsOnly: true },
    read: (message) =>
      Array.isArray(message.speechRegions) && {
        available: true,
        regions: message.speechRegions.map(([start, end]) => ({ start, end })),
      },
  });
}

module.exports = {
  prepareDictationSpeech,
  prewarmDictationSpeech,
  disposeSpareDictationSpeech,
  detectSpeechRegionsIsolated,
  resolveSpeechModelPath,
};

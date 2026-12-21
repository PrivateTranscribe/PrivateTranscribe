"use strict";

/**
 * Finds where people speak while a call is running - the script callSpeech.js
 * runs in a utility process, with one speech detector per side of the call.
 *
 * A native fault in the detector kills only this process. The client starts a
 * new one and goes on, so every message says which sample its sound starts at.
 *
 * In:  { op: "open", modelPath }
 *      { op: "audio", track, at, pcm }
 *      { op: "cut", track }           sound is missing here; end the phrase
 *      { op: "flush", id }            end every phrase that is still open
 * Out: { event: "ready" } | { event: "broken", message }
 *      { event: "speech", track, start, end, ranOn }   samples since the call
 *          started; ranOn when it was cut at the limit and not at a real pause
 *      { event: "flushed", id }
 */

const fs = require("fs");
const crypto = require("crypto");
const { MODEL_SHA256 } = require("./dictationSpeech");

const SAMPLE_RATE = 16000;
const WINDOW = 512;

// A phrase ends at half a second of quiet, so a line appears while the next
// person is still answering. One that runs on is cut after 12 seconds.
const DETECTOR = {
  threshold: 0.5,
  minSpeechDuration: 0.25,
  minSilenceDuration: 0.5,
  maxSpeechDuration: 12,
  windowSize: WINDOW,
};

// The detector misses the start of quiet speech, and the pauses in it. Sound is
// turned up to this peak for it, by the loudest of the last half minute or so.
const WANTED_PEAK = 0.1;
const MAX_GAIN = 16;
const HALF_LIFE_SAMPLES = 10 * SAMPLE_RATE;

/** One side of the call. `at` is the sample its first sound starts at. */
class TrackDetector {
  constructor(detector, at) {
    this.detector = detector;
    this.base = at;
    this.rest = new Float32Array(0);
    this.peak = 0;
  }

  feed(pcm, onSpeech) {
    const added = Math.floor(pcm.length / 2);
    const samples = new Float32Array(this.rest.length + added);
    samples.set(this.rest);
    let peak = this.peak * 0.5 ** (added / HALF_LIFE_SAMPLES);
    for (let i = 0; i < added; i++) {
      const value = pcm.readInt16LE(i * 2) / 32768;
      samples[this.rest.length + i] = value;
      peak = Math.max(peak, Math.abs(value));
    }
    this.peak = peak;
    const gain = peak ? Math.min(MAX_GAIN, Math.max(1, WANTED_PEAK / peak)) : 1;
    for (let i = this.rest.length; i < samples.length; i++) samples[i] *= gain;
    let offset = 0;
    for (; offset + WINDOW <= samples.length; offset += WINDOW) {
      this.detector.acceptWaveform(samples.subarray(offset, offset + WINDOW));
      this.drain(onSpeech);
    }
    this.rest = samples.slice(offset);
  }

  flush(onSpeech) {
    this.detector.flush();
    this.drain(onSpeech);
  }

  drain(onSpeech) {
    while (!this.detector.isEmpty()) {
      // false: Electron refuses memory owned by native code, so ask for a copy.
      const { start, samples } = this.detector.front(false);
      this.detector.pop();
      // Past the limit the detector takes the first tenth of a second of quiet,
      // and it is not part of the phrase.
      const ranOn = samples.length >= (DETECTOR.maxSpeechDuration - 0.2) * SAMPLE_RATE;
      onSpeech(this.base + start, this.base + start + samples.length, ranOn);
    }
  }
}

/** Checks the model file, then returns a function that builds a detector from it. */
function loadSileroDetector(modelPath) {
  const hash = crypto.createHash("sha256").update(fs.readFileSync(modelPath)).digest("hex");
  if (hash !== MODEL_SHA256) throw new Error("Speech detection model failed integrity check");
  const { Vad } = require("sherpa-onnx-node");
  return () =>
    new Vad(
      {
        sileroVad: { model: modelPath, ...DETECTOR },
        sampleRate: SAMPLE_RATE,
        numThreads: 1,
        provider: "cpu",
        debug: 0,
      },
      60
    );
}

/** The host's message handler. `loadDetector` is a test seam. */
function createHost({ send, loadDetector = loadSileroDetector }) {
  let createDetector = null;
  const tracks = new Map();
  const report = (track) => (start, end, ranOn) =>
    send({ event: "speech", track, start, end, ranOn });

  return (message) => {
    try {
      if (message.op === "open") {
        createDetector = loadDetector(message.modelPath);
        send({ event: "ready" });
      } else if (message.op === "audio") {
        const { track, at, pcm } = message;
        if (!tracks.has(track)) tracks.set(track, new TrackDetector(createDetector(), at));
        tracks
          .get(track)
          .feed(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), report(track));
      } else if (message.op === "cut") {
        tracks.get(message.track)?.flush(report(message.track));
        tracks.delete(message.track);
      } else if (message.op === "flush") {
        for (const [track, detector] of tracks) detector.flush(report(track));
        // A flushed detector counts samples from zero again, so start new ones.
        tracks.clear();
        send({ event: "flushed", id: message.id });
      }
    } catch (error) {
      send({ event: "broken", message: String(error?.message || error) });
    }
  };
}

if (process.parentPort) {
  const handle = createHost({ send: (message) => process.parentPort.postMessage(message) });
  process.parentPort.on("message", ({ data }) => handle(data));
  process.parentPort.start?.();
} else if (process.argv.includes("--call-speech-host")) {
  // Plain Node child, for tests: the same protocol over fork IPC.
  process.on("message", createHost({ send: (message) => process.send(message) }));
}

module.exports = { createHost };

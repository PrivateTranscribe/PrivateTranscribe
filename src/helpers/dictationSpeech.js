"use strict";

const SAMPLE_RATE = 16000;
const PADDING_SAMPLES = SAMPLE_RATE / 2;
const MIN_SPEECH_SECONDS = 0.15;
const TAIL_RECHECK_SAMPLES = 6 * SAMPLE_RATE;
const NORMALIZATION_FILTER = "dynaudnorm=f=150:g=5:m=50:r=0.2:p=0.95";
const MODEL_SHA256 = "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6";

// Keep padding around speech, including quiet consonants. Neighbouring regions
// overlap deliberately; merge them before copying so words cannot be duplicated.
function prepareSpeechPcm(pcm, speechRegions) {
  const sampleCount = pcm.length / 2;
  const regions = [];
  // The last sample the detector heard as speech, before padding. Whisper text
  // that starts past this point in the prepared audio was not spoken.
  let lastSpeechEnd = 0;
  for (const { start, end } of speechRegions) {
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end <= start ||
      end > sampleCount
    )
      throw new Error("Invalid speech detector boundaries");
    lastSpeechEnd = Math.max(lastSpeechEnd, end);
    const region = [
      Math.max(0, start - PADDING_SAMPLES),
      Math.min(sampleCount, end + PADDING_SAMPLES),
    ];
    const previous = regions.at(-1);
    if (previous && region[0] < previous[0]) throw new Error("Speech regions are out of order");
    if (previous && region[0] <= previous[1]) previous[1] = Math.max(previous[1], region[1]);
    else regions.push(region);
  }
  // A missed detection must not silently erase a quiet utterance. Existing
  // non-speech handling remains responsible for these recordings.
  if (!regions.length) return { pcm, mode: "unchanged", regions: 0 };
  const end = regions.at(-1)[1];
  const hasLongGap = regions.some(
    ([start], i) => start - (regions[i - 1]?.[1] || 0) > 2 * SAMPLE_RATE
  );
  const hasNoiseTail = sampleCount - end > 2 * SAMPLE_RATE;
  if (!hasLongGap && !hasNoiseTail) {
    // Even a short breath after speech can seed a closing phrase. Always use
    // the detected endpoint; leave the volume and internal timing intact here.
    return {
      pcm: pcm.subarray(0, end * 2),
      mode: "tail",
      regions: regions.length,
      speechEndSample: lastSpeechEnd,
    };
  }
  // Rejoined, each region is followed by a block of added silence. The last
  // region's speech ends before its own padding and that final block.
  const lastRegionEnd =
    regions.reduce((sum, [start, stop]) => sum + stop - start, 0) +
    (regions.length - 1) * PADDING_SAMPLES;
  return {
    pcm: Buffer.concat(
      regions.flatMap(([start, stop]) => [
        pcm.subarray(start * 2, stop * 2),
        Buffer.alloc(PADDING_SAMPLES * 2),
      ])
    ),
    mode: "cleanup",
    regions: regions.length,
    speechEndSample: lastRegionEnd - (end - lastSpeechEnd),
  };
}

/** A fresh detector, with no audio in it yet. */
function createSpeechDetector(modelPath) {
  const { Vad } = require("sherpa-onnx-node");
  return new Vad(
    {
      sileroVad: {
        model: modelPath,
        threshold: 0.3,
        minSilenceDuration: 0.5,
        minSpeechDuration: MIN_SPEECH_SECONDS,
        windowSize: 512,
        maxSpeechDuration: 60,
      },
      sampleRate: SAMPLE_RATE,
      numThreads: 1,
      provider: "cpu",
      debug: 0,
    },
    90
  );
}

function detectSpeechRegions(pcm, modelPath, detector = createSpeechDetector(modelPath)) {
  const samples = new Float32Array(pcm.length / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768;
  const regions = [];
  const drain = () => {
    while (!detector.isEmpty()) {
      // Electron's V8 sandbox does not support external ArrayBuffers. Ask the
      // native wrapper to copy its samples rather than expose native memory.
      const segment = detector.front(false);
      regions.push({
        start: segment.start,
        end: Math.min(samples.length, segment.start + segment.samples.length),
      });
      detector.pop();
    }
  };
  for (let offset = 0; offset < samples.length; offset += 512) {
    detector.acceptWaveform(samples.subarray(offset, offset + 512));
    drain();
  }
  detector.flush();
  drain();
  return regions;
}

// A loud sentence can mask a much quieter closing word in Silero's running
// state. Give the first few seconds we would discard a fresh listen. Keep
// the original gain: boosting a breath makes it register as speech.
function detectDictationRegions(pcm, modelPath, detector = createSpeechDetector(modelPath)) {
  const regions = detectSpeechRegions(pcm, modelPath, detector);
  if (!regions.length) return regions;
  const start = regions.at(-1).end + PADDING_SAMPLES;
  const tail = pcm.subarray(start * 2, (start + TAIL_RECHECK_SAMPLES) * 2);
  if (tail.length < MIN_SPEECH_SECONDS * SAMPLE_RATE * 2 || !tail.some(Boolean)) return regions;
  detector.reset();
  for (const region of detectSpeechRegions(tail, modelPath, detector)) {
    regions.push({ start: start + region.start, end: start + region.end });
  }
  return regions;
}

module.exports = {
  prepareSpeechPcm,
  detectDictationRegions,
  createSpeechDetector,
  detectSpeechRegions,
  MODEL_SHA256,
  NORMALIZATION_FILTER,
};

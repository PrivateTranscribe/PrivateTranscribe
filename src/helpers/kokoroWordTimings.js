/** Map Kokoro's spoken phoneme durations back to source words. No audio re-transcription. */
const { halveText } = require("./readAloudText");
const SPACE_ID = 16;
const FRAMES_PER_SECOND = 40;
const pronunciationCaches = new WeakMap();

// ONNX Round uses ties-to-even, unlike Math.round.
function roundFrame(value) {
  const floor = Math.floor(value);
  return Math.max(1, value === floor + 0.5 ? floor + (floor % 2) : Math.round(value));
}

function sourceWords(text) {
  return Array.from(text.matchAll(/\S+/gu), (match) => ({
    text: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));
}

/**
 * Context can change a pronunciation ("the apple", "for a"). Align the
 * individually phonemized words to the exact input spoken by the model.
 * Spaces participate in alignment, but never acquire a word highlight.
 */
function alignWordTokens(actual, parts) {
  const expected = [];
  const owners = [];
  parts.forEach((part, word) => {
    if (word) {
      expected.push(SPACE_ID);
      owners.push(-1);
    }
    for (const id of part) {
      expected.push(id);
      owners.push(word);
    }
  });
  if (!actual.length || !expected.length || expected.length > 2048) return null;
  const width = actual.length + 1;
  const costs = new Uint16Array((expected.length + 1) * width);
  for (let j = 0; j <= actual.length; j++) costs[j] = j;
  for (let i = 1; i <= expected.length; i++) {
    costs[i * width] = i;
    for (let j = 1; j <= actual.length; j++) {
      costs[i * width + j] = Math.min(
        costs[(i - 1) * width + j - 1] + (expected[i - 1] === actual[j - 1] ? 0 : 1),
        costs[(i - 1) * width + j] + 1,
        costs[i * width + j - 1] + 1
      );
    }
  }
  // Fail closed for unsupported expansions/truncation, rather than pointing
  // at words the model did not say. Ordinary vowel/stress changes are allowed.
  if (costs[costs.length - 1] / Math.max(actual.length, expected.length) > 0.35) return null;
  const result = Array(actual.length).fill(-1);
  let i = expected.length,
    j = actual.length;
  while (i || j) {
    const here = costs[i * width + j];
    if (
      i &&
      j &&
      here === costs[(i - 1) * width + j - 1] + (expected[i - 1] === actual[j - 1] ? 0 : 1)
    ) {
      result[j - 1] = actual[j - 1] === SPACE_ID ? -1 : owners[i - 1];
      i--;
      j--;
    } else if (i && here === costs[(i - 1) * width + j] + 1) {
      i--;
    } else {
      result[j - 1] = actual[j - 1] === SPACE_ID ? -1 : (owners[Math.max(0, i - 1)] ?? -1);
      j--;
    }
  }
  return result;
}

function buildWordTimings(words, parts, inputIds, durations, audioSeconds) {
  if (!durations || durations.length !== inputIds.length || inputIds.length >= 512) return [];
  const frames = Array.from(durations, (value) => roundFrame(Number(value)));
  if (frames.some((value) => !Number.isFinite(value))) return [];
  // The timestamped export exposes the values before Round/Clip. Its rounded
  // frame total must match the waveform (600 samples per frame at 24 kHz).
  if (Math.abs(frames.reduce((a, b) => a + b, 0) / FRAMES_PER_SECOND - audioSeconds) > 0.026)
    return [];
  const owners = alignWordTokens(inputIds.slice(1, -1), parts);
  if (!owners) return [];
  const spans = words.map(() => null);
  // Same 3-frame onset correction as Kokoro KPipeline.join_timestamps.
  let cursor = Math.max(0, frames[0] - 3) / FRAMES_PER_SECOND;
  owners.forEach((owner, index) => {
    const end = cursor + frames[index + 1] / FRAMES_PER_SECOND;
    if (owner >= 0 && /[\p{L}\p{N}]/u.test(words[owner].text)) {
      if (!spans[owner]) spans[owner] = { ...words[owner], startTime: cursor, endTime: end };
      else spans[owner].endTime = end;
    }
    cursor = end;
  });
  return spans.filter(Boolean);
}

/**
 * Kokoro tokenizes with truncation at 512 ids (510 phonemes plus start and
 * end), so a text that reaches it has lost its end before the model runs.
 */
const MAX_INPUT_IDS = 512;
/** Halving 8 times leaves pieces of a 256th; deeper means the cut is not helping. */
const MAX_HALVINGS = 8;

/**
 * One generate call that also reports the ids and durations the model saw.
 * When the ids reach the limit and `skipTooLong()` says the text will be read
 * in halves instead, the model does not run on the truncated ids at all.
 */
async function generateCounted(tts, text, options, skipTooLong = null) {
  let inputIds = [];
  let durations;
  let skipped = false;
  // Per-call wrappers keep concurrent requests from overwriting each other's
  // timings. Kokoro still owns text normalization, phonemization and voices.
  const counted = new tts.constructor(async (inputs) => {
    inputIds = Array.from(inputs.input_ids.data, Number);
    if (inputIds.length >= MAX_INPUT_IDS && skipTooLong?.()) {
      skipped = true;
      return { waveform: { data: new Float32Array(0) } };
    }
    const output = await tts.model(inputs);
    durations = output.durations?.data;
    return output;
  }, tts.tokenizer);
  const audio = await counted.generate(text, options);
  return { audio, inputIds, durations, skipped };
}

async function synthesizeWithWordTimings(tts, text, options, skipTooLong = null) {
  const { audio, inputIds, durations, skipped } = await generateCounted(
    tts,
    text,
    options,
    skipTooLong
  );
  if (skipped || !durations || inputIds.length >= MAX_INPUT_IDS) {
    return { audio, wordTimings: [], inputIdCount: inputIds.length, skipped };
  }
  const words = sourceWords(text);
  const phonemizer = new tts.constructor(null, tts.tokenizer);
  phonemizer.generate_from_ids = async (ids) => Array.from(ids.data, Number).slice(1, -1);
  const parts = [];
  let cache = pronunciationCaches.get(tts);
  if (!cache) {
    cache = new Map();
    pronunciationCaches.set(tts, cache);
  }
  try {
    for (const word of words) {
      const key = `${options.voice}:${word.text}`;
      if (!cache.has(key)) {
        if (cache.size >= 512) cache.delete(cache.keys().next().value);
        cache.set(key, await phonemizer.generate(word.text, options));
      }
      parts.push(cache.get(key));
    }
  } catch {
    // Optional positioning metadata must never discard successfully generated audio.
    return { audio, wordTimings: [], inputIdCount: inputIds.length };
  }
  return {
    audio,
    wordTimings: buildWordTimings(
      words,
      parts,
      inputIds,
      durations,
      audio.audio.length / audio.sampling_rate
    ),
    inputIdCount: inputIds.length,
  };
}

/**
 * Kokoro pads every utterance with silence, about 450 ms after and 320 ms
 * before (measured for the first-chunk seam, readAloudFirstChunk.js). At a
 * halved seam that is a hole mid-sentence, so the head keeps 60 ms of its
 * trail and the tail 60 ms of its lead, the gap the model puts between
 * words. Same threshold and lengths as the first-chunk seam.
 */
const SEAM_SILENCE_THRESHOLD = 0.005;
const SEAM_KEEP_MS = 60;

/** Samples of silence at the end (`fromEnd`) or start of `pcm`, less what is kept. */
function seamTrim(pcm, sampleRate, fromEnd) {
  let silent = 0;
  while (
    silent < pcm.length &&
    Math.abs(pcm[fromEnd ? pcm.length - 1 - silent : silent]) < SEAM_SILENCE_THRESHOLD
  ) {
    silent++;
  }
  // All silence is kept whole rather than trimmed into nothing.
  if (silent >= pcm.length) return 0;
  return Math.max(0, silent - Math.round((SEAM_KEEP_MS / 1000) * sampleRate));
}

/**
 * Synthesize a text whole. The splitter's estimate keeps nearly every text
 * under Kokoro's limit, so the normal path is one generate call. When a text
 * still reaches the limit, its truncated audio is dropped and the text is
 * read as two halves cut at the space nearest the middle, each halved again
 * if needed. The halves' audio is joined with the padding at the seam
 * trimmed, and the second half's word timings move by the first half's
 * characters and the joined duration.
 */
async function synthesizeWhole(
  tts,
  text,
  options,
  { withWordTimings = false, onTooLong = null, depth = 0 } = {}
) {
  // The cut is worked out only once the ids are known to reach the limit, so
  // the normal path pays nothing for it.
  let cut = null;
  const skipTooLong = () => depth < MAX_HALVINGS && Boolean((cut = halveText(text)));
  const result = withWordTimings
    ? await synthesizeWithWordTimings(tts, text, options, skipTooLong)
    : await generateCounted(tts, text, options, skipTooLong).then(
        ({ audio, inputIds, skipped }) => ({
          audio,
          wordTimings: [],
          inputIdCount: inputIds.length,
          skipped,
        })
      );
  if (!result.skipped) {
    // Too long with no cut left (halved 8 times, or no place to cut): the
    // model read the truncated ids, so the end of this text is lost. Said in
    // the log, with counts only.
    if (result.inputIdCount >= MAX_INPUT_IDS) {
      onTooLong?.({ inputIds: result.inputIdCount, chars: text.length, depth, gaveUp: true });
    }
    return result;
  }
  onTooLong?.({ inputIds: result.inputIdCount, chars: text.length, depth, gaveUp: false });

  const next = { withWordTimings, onTooLong, depth: depth + 1 };
  const head = await synthesizeWhole(tts, cut.head, options, next);
  const tail = await synthesizeWhole(tts, cut.tail, options, next);
  const rate = head.audio.sampling_rate;
  const headAll = head.audio.audio;
  const tailAll = tail.audio.audio;
  const headSamples = headAll.subarray(0, headAll.length - seamTrim(headAll, rate, true));
  const tailLead = seamTrim(tailAll, rate, false);
  const tailSamples = tailAll.subarray(tailLead);
  const samples = new Float32Array(headSamples.length + tailSamples.length);
  samples.set(headSamples, 0);
  samples.set(tailSamples, headSamples.length);
  const headSeconds = headSamples.length / rate;
  const tailShift = headSeconds - tailLead / rate;
  return {
    audio: { audio: samples, sampling_rate: rate },
    wordTimings: [
      ...head.wordTimings.map((word) => ({
        ...word,
        startTime: Math.min(word.startTime, headSeconds),
        endTime: Math.min(word.endTime, headSeconds),
      })),
      ...tail.wordTimings.map((word) => ({
        ...word,
        start: word.start + cut.tailStart,
        end: word.end + cut.tailStart,
        startTime: Math.max(headSeconds, word.startTime + tailShift),
        endTime: Math.max(headSeconds, word.endTime + tailShift),
      })),
    ],
    inputIdCount: Math.max(head.inputIdCount, tail.inputIdCount),
  };
}

module.exports = {
  sourceWords,
  alignWordTokens,
  buildWordTimings,
  synthesizeWithWordTimings,
  synthesizeWhole,
  MAX_INPUT_IDS,
};

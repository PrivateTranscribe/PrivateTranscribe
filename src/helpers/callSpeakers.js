"use strict";

/**
 * Who said what, after a call. The speaker engine hears only the phrases, put
 * together with short pauses, so an hour of mostly quiet is not an hour of work.
 *
 * Everything here is arithmetic on times; CallManager runs the engines.
 */

const fs = require("fs");
const { createPcm16WavBuffer } = require("./wavPcm");
const { readTrackPcm, SAMPLES_PER_MS } = require("./callTrack");

const SAMPLE_RATE = 16000;
const PAUSE_MS = 500;
// A second voice has to last this long to get its own line. Shorter ones are a
// "yeah" inside somebody else's sentence, or the engine being unsure.
const MIN_PART_MS = 900;
// Words around a change of voice that neither part was heard to say.
const MAX_UNCLEAR_WORDS = 2;

/**
 * Writes the phrases of one side to `wavFile`.
 * @returns {Promise<Array<{ line: object, offsetMs: number }>>} where each is in it
 */
async function writeSpeechOnlyWav(trackFile, lines, wavFile) {
  const pause = Buffer.alloc(PAUSE_MS * SAMPLES_PER_MS * 2);
  const placed = [];
  let dataBytes = 0;
  const file = await fs.promises.open(wavFile, "w");
  const header = () => createPcm16WavBuffer(Buffer.alloc(0), SAMPLE_RATE, 1, 16);
  try {
    await file.write(header());
    for (const line of lines) {
      const pcm = await readTrackPcm(
        trackFile,
        line.startMs * SAMPLES_PER_MS,
        line.endMs * SAMPLES_PER_MS
      );
      placed.push({ line, offsetMs: dataBytes / 2 / SAMPLES_PER_MS });
      await file.write(pcm);
      await file.write(pause);
      dataBytes += pcm.length + pause.length;
    }
    // The two sizes in the header are known only now.
    const sizes = header();
    sizes.writeUInt32LE(36 + dataBytes, 4);
    sizes.writeUInt32LE(dataBytes, 40);
    await file.write(sizes, 0, sizes.length, 0);
  } finally {
    await file.close();
  }
  return placed;
}

/**
 * The people in each phrase, in the order they speak in it.
 *
 * @param {Array<{ line: object, offsetMs: number }>} placed
 * @param {Array<{ start: number, end: number, speaker: string|number }>} turns
 *   the speaker engine's answer, in seconds of the speech-only file
 * @returns {Array<{ line: object, speaker: number|null, parts: Array<{ startMs: number,
 *   endMs: number, speaker: number }> }>} `parts` is empty when one person has the
 *   whole phrase, and times are in the call. Speakers count from 0 in the order
 *   they first speak; null means the engine heard nobody there
 */
function matchSpeakers(placed, turns) {
  const numbers = new Map();
  const numberOf = (speaker) => {
    if (!numbers.has(speaker)) numbers.set(speaker, numbers.size);
    return numbers.get(speaker);
  };
  const sorted = turns
    .map(({ start, end, speaker }) => ({ start: start * 1000, end: end * 1000, speaker }))
    .sort((a, b) => a.start - b.start);

  let first = 0;
  return placed.map(({ line, offsetMs }) => {
    const length = line.endMs - line.startMs;
    while (first < sorted.length && sorted[first].end <= offsetMs && first < sorted.length - 1) {
      first += 1;
    }
    const inside = [];
    // Turns can overlap, so one a little earlier can still reach into this phrase.
    for (let i = Math.max(0, first - 8); i < sorted.length; i++) {
      const start = Math.max(0, sorted[i].start - offsetMs);
      const end = Math.min(length, sorted[i].end - offsetMs);
      if (sorted[i].start - offsetMs >= length) break;
      if (end > start) inside.push({ start, end, speaker: sorted[i].speaker });
    }
    if (!inside.length) return { line, speaker: null, parts: [] };

    const spoken = new Map();
    for (const { start, end, speaker } of inside) {
      spoken.set(speaker, (spoken.get(speaker) || 0) + end - start);
    }
    const main = [...spoken].sort((a, b) => b[1] - a[1])[0][0];
    const runs = joinRuns(inside.filter(({ speaker }) => spoken.get(speaker) >= MIN_PART_MS));
    if (runs.length < 2) return { line, speaker: numberOf(main), parts: [] };

    const parts = runs.map(({ start, end, speaker }, i) => ({
      startMs: Math.round(line.startMs + (i ? (runs[i - 1].end + start) / 2 : 0)),
      endMs: Math.round(
        line.startMs + (i < runs.length - 1 ? (end + runs[i + 1].start) / 2 : length)
      ),
      speaker: numberOf(speaker),
    }));
    return { line, speaker: numberOf(main), parts };
  });
}

/** Turns after each other by the same person become one; too short ones go. */
function joinRuns(turns) {
  const join = (list) => {
    const runs = [];
    for (const turn of list) {
      const last = runs.at(-1);
      if (last && last.speaker === turn.speaker) last.end = Math.max(last.end, turn.end);
      else runs.push({ ...turn });
    }
    return runs;
  };
  return join(join(turns).filter(({ start, end }) => end - start >= MIN_PART_MS));
}

/**
 * Deals the words of a line out to the people in it. `heard` is what the engine
 * wrote for each part alone, and only shows where the next person takes over: an
 * engine drops words next to a cut, and words already written down have to stay.
 *
 * @param {string} text the line
 * @param {string[]} heard one text per part
 * @returns {string[]|null} the same words, one text per part, or null when it is
 *   not clear whose words are whose
 */
function splitText(text, heard) {
  const words = wordsOf(text);
  const again = heard.flatMap((said, part) => wordsOf(said).map((word) => ({ word, part })));
  const owners = matchWords(words, again);
  if (owners.filter((owner) => owner !== null).length * 2 < words.length) return null;

  const parts = heard.map(() => []);
  let owner = owners.find((part) => part !== null);
  let unclear = 0;
  for (const [i, word] of words.entries()) {
    if (owners[i] === null) {
      unclear += 1;
    } else {
      if (owners[i] !== owner && unclear > MAX_UNCLEAR_WORDS) return null;
      owner = owners[i];
      unclear = 0;
    }
    parts[owner].push(word);
  }
  return parts.every((part) => part.length) ? parts.map((part) => part.join(" ")) : null;
}

const wordsOf = (text) => text.split(/\s+/u).filter(Boolean);
const bare = (word) => word.toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** The part each word was heard in, or null, from the longest run of words in common. */
function matchWords(words, again) {
  const same = (i, j) => bare(words[i]) === bare(again[j].word);
  const common = Array.from({ length: words.length + 1 }, () => new Uint16Array(again.length + 1));
  for (let i = words.length - 1; i >= 0; i--) {
    for (let j = again.length - 1; j >= 0; j--) {
      common[i][j] = same(i, j)
        ? common[i + 1][j + 1] + 1
        : Math.max(common[i + 1][j], common[i][j + 1]);
    }
  }
  const owners = words.map(() => null);
  for (let i = 0, j = 0; i < words.length && j < again.length;) {
    if (same(i, j)) owners[i++] = again[j++].part;
    else if (common[i + 1][j] >= common[i][j + 1]) i += 1;
    else j += 1;
  }
  return owners;
}

module.exports = { writeSpeechOnlyWav, matchSpeakers, splitText };

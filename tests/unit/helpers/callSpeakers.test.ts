import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const {
  writeSpeechOnlyWav,
  matchSpeakers,
  splitText,
} = require("../../../src/helpers/callSpeakers");
const { parseWavPcmInfo } = require("../../../src/helpers/wavPcm");

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-call-speakers-"));
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const line = (id: number, startMs: number, endMs: number) => ({ id, startMs, endMs });

/** A line placed at `offsetMs` in the speech-only file. */
const placed = (id: number, startMs: number, endMs: number, offsetMs: number) => ({
  line: line(id, startMs, endMs),
  offsetMs,
});

describe("putting the phrases together for the speaker engine", () => {
  it("writes only the phrases, with a pause after each, and says where they are", async () => {
    const track = path.join(dir, "them.pcm");
    const pcm = Buffer.alloc(16 * 2 * 60_000);
    for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(Math.floor(i / 32_000), i);
    fs.writeFileSync(track, pcm);

    const wavFile = path.join(dir, "speech.wav");
    const lines = [line(1, 10_000, 11_000), line(2, 50_000, 52_000)];
    const result = await writeSpeechOnlyWav(track, lines, wavFile);

    expect(result.map(({ offsetMs }: any) => offsetMs)).toEqual([0, 1500]);
    const wav = fs.readFileSync(wavFile);
    const info = parseWavPcmInfo(wav);
    expect(info).toMatchObject({ sampleRate: 16000, channels: 1, dataSize: 4000 * 32 });
    const at = (ms: number) => wav.readInt16LE(44 + ms * 32);
    expect([at(0), at(1200), at(1500), at(3499), at(3600)]).toEqual([10, 0, 50, 51, 0]);
  });
});

describe("who said which line", () => {
  it("numbers people in the order they first speak", () => {
    const result = matchSpeakers(
      [placed(1, 0, 2000, 0), placed(2, 60_000, 62_000, 2500), placed(3, 90_000, 91_000, 5000)],
      [
        { start: 0, end: 2, speaker: "7" },
        { start: 2.5, end: 4.5, speaker: "3" },
        { start: 5, end: 6, speaker: "7" },
      ]
    );
    expect(result.map(({ speaker, parts }: any) => [speaker, parts.length])).toEqual([
      [0, 0],
      [1, 0],
      [0, 0],
    ]);
  });

  it("splits a line where the next person takes over, in the time of the call", () => {
    const [result] = matchSpeakers(
      [placed(1, 100_000, 106_000, 0)],
      [
        { start: 0.2, end: 3, speaker: "a" },
        { start: 3.4, end: 5.8, speaker: "b" },
      ]
    );
    expect(result.parts).toEqual([
      { startMs: 100_000, endMs: 103_200, speaker: 0 },
      { startMs: 103_200, endMs: 106_000, speaker: 1 },
    ]);
  });

  it("does not split a line for a short yeah inside it", () => {
    const [result] = matchSpeakers(
      [placed(1, 0, 6000, 0)],
      [
        { start: 0, end: 3, speaker: "a" },
        { start: 3, end: 3.4, speaker: "b" },
        { start: 3.4, end: 6, speaker: "a" },
      ]
    );
    expect(result).toMatchObject({ speaker: 0, parts: [] });
  });

  it("says when it heard nobody, and is not confused by overlapping turns", () => {
    const result = matchSpeakers(
      [placed(1, 0, 1000, 0), placed(2, 5000, 9000, 1500), placed(3, 9500, 10_500, 6000)],
      [
        { start: 1.5, end: 5.5, speaker: "a" },
        { start: 2, end: 2.5, speaker: "b" },
      ]
    );
    expect(result.map(({ speaker }: any) => speaker)).toEqual([null, 0, null]);
  });

  it("handles a call where the engine heard nobody at all", () => {
    expect(matchSpeakers([placed(1, 0, 1000, 0)], [])).toMatchObject([
      { speaker: null, parts: [] },
    ]);
  });
});

describe("dealing the words of a line out to two people", () => {
  it("keeps every word as it was written, whatever the second hearing made of it", () => {
    expect(
      splitText("So you record it all? Not the whole thing, no.", [
        "so you record it all",
        "Not a whole thing. No!",
      ])
    ).toEqual(["So you record it all?", "Not the whole thing, no."]);
  });

  it("gives a word that the cut went through to the person before it", () => {
    expect(
      splitText("The transcript is searchable, why does it matter?", [
        "The transcript is search",
        "why does it matter?",
      ])
    ).toEqual(["The transcript is searchable,", "why does it matter?"]);
  });

  it("leaves the line whole when words were lost at the cut", () => {
    // What Parakeet made of one sentence that was cut in the middle.
    expect(
      splitText(
        "It would if I left it as audio. The transcript is searchable, so I jump straight to the part I need.",
        ["It would if I left it as audio.", "jump straight to the part I need."]
      )
    ).toBeNull();
  });

  it("leaves the line whole when a part was silent or heard as something else", () => {
    expect(splitText("Yes, let us go.", ["Yes, let us go.", ""])).toBeNull();
    expect(splitText("Yes, let us go.", ["Guess", "lettuce"])).toBeNull();
    expect(splitText("Yes, let us go.", ["", ""])).toBeNull();
  });

  it("can deal a line out to three people, also when they say the same", () => {
    expect(splitText("Ja, det er det. Er det? Ja.", ["Ja, det er det.", "Er det?", "Ja."])).toEqual(
      ["Ja, det er det.", "Er det?", "Ja."]
    );
  });
});

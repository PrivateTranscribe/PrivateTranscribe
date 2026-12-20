import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const { CallTrack, readTrackPcm, peakOf } = require("../../../src/helpers/callTrack");

/** `ms` of sound where every sample has the same value. */
function sound(ms: number, value = 1000) {
  const pcm = Buffer.alloc(ms * 16 * 2);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(value, i);
  return pcm;
}

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-call-track-"));
  file = path.join(dir, "them.pcm");
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("one side of a call on disk", () => {
  it("starts its first sound where the clock says it was heard", () => {
    const track = new CallTrack(file, 0);
    // Half a second into the call the first 100 ms arrive.
    expect(track.write(sound(100), 500)).toEqual({ at: 400 * 16, filled: 400 * 16 });
    expect(track.samples).toBe(500 * 16);
    track.close();
    expect(fs.statSync(file).size).toBe(500 * 16 * 2);
  });

  it("does not add silence when a busy moment delivers the sound late in one burst", () => {
    const track = new CallTrack(file, 0);
    for (let now = 100; now <= 1000; now += 100) track.write(sound(100), now);
    // Nothing for two seconds, then everything that piled up.
    for (let i = 0; i < 20; i++) expect(track.write(sound(100), 3000).filled).toBe(0);
    expect(track.write(sound(100), 3100).filled).toBe(0);
    expect(track.samples).toBe(3100 * 16);
    track.close();
  });

  it("fills sound that never came once a second of arrivals shows it is gone", () => {
    const track = new CallTrack(file, 0);
    track.write(sound(100), 100);
    let filled = 0;
    // Two seconds are missing, and the sound goes on at its normal pace.
    for (let now = 2200; now <= 3500; now += 100) filled += track.write(sound(100), now).filled;
    expect(filled).toBe(2000 * 16);
    expect(track.samples).toBe(3500 * 16);
    track.close();
  });

  it("lines up at once after a known restart", () => {
    const track = new CallTrack(file, 0);
    track.write(sound(100), 100);
    track.resync();
    expect(track.write(sound(100), 900)).toEqual({ at: 800 * 16, filled: 700 * 16 });
    track.close();
  });

  it("reads back any part, also while it is recorded, and stops at the end", async () => {
    const track = new CallTrack(file, 0);
    track.write(sound(100, 11), 100);
    track.write(sound(100, 22), 200);
    track.flush();
    const pcm = await readTrackPcm(file, 99 * 16, 101 * 16);
    expect(pcm.length).toBe(2 * 16 * 2);
    expect([pcm.readInt16LE(0), pcm.readInt16LE(pcm.length - 2)]).toEqual([11, 22]);
    expect((await readTrackPcm(file, 190 * 16, 400 * 16)).length).toBe(10 * 16 * 2);
    track.close();
  });

  it("finds the loudest sample on both sides of zero", () => {
    const pcm = Buffer.alloc(6);
    pcm.writeInt16LE(5, 0);
    pcm.writeInt16LE(-32768, 2);
    expect(peakOf(pcm)).toBe(32768);
    expect(peakOf(Buffer.alloc(0))).toBe(0);
  });
});

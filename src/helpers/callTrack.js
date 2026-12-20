"use strict";

/**
 * CallTrack - one side of a call on disk: raw 16 kHz mono 16-bit PCM.
 *
 * A track is also a clock. Sample N is N/16 ms after the call started, and that
 * is how the two sides are put in order, so sound that never arrived (a headset
 * that was unplugged, a helper that had to be restarted) is filled with silence.
 * Late sound is not lost sound: after a busy moment it arrives in one burst. A
 * gap is therefore filled only when it lasts a whole second of arrivals.
 */

const fs = require("fs");

const SAMPLES_PER_MS = 16;
const BYTES_PER_SAMPLE = 2;
const FLUSH_BYTES = 16000; // half a second
const GAP_SAMPLES = 8000; // half a second
const GAP_WINDOW_MS = 1000;
const ZEROS = Buffer.alloc(64000);

class CallTrack {
  /**
   * @param {string} file where the sound goes
   * @param {number} startedAt when the call started, on the same clock as `now`
   */
  constructor(file, startedAt) {
    this.file = file;
    this.startedAt = startedAt;
    this.samples = 0;
    this._fd = fs.openSync(file, "w");
    this._pending = [];
    this._pendingBytes = 0;
    this._resync = true;
    this._gapSince = null;
    this._smallestGap = Infinity;
  }

  /** The next sound starts where the clock says, not where the last one ended. */
  resync() {
    this._resync = true;
  }

  /**
   * Adds sound that has just arrived.
   * @returns {{ at: number, filled: number }} the sample the sound starts at,
   *   and how many samples of silence were put before it
   */
  write(pcm, now) {
    const expectedEnd = Math.round((now - this.startedAt) * SAMPLES_PER_MS);
    const gap = expectedEnd - (this.samples + pcm.length / BYTES_PER_SAMPLE);
    const filled = this._gapToFill(gap, now);
    for (let left = filled * BYTES_PER_SAMPLE; left > 0; left -= ZEROS.length) {
      this._append(ZEROS.subarray(0, Math.min(left, ZEROS.length)));
    }
    const at = this.samples;
    this._append(pcm);
    return { at, filled };
  }

  _gapToFill(gap, now) {
    if (this._resync) {
      this._resync = false;
      this._gapSince = null;
      return Math.max(0, gap);
    }
    if (gap <= GAP_SAMPLES) {
      this._gapSince = null;
      return 0;
    }
    if (this._gapSince === null) {
      this._gapSince = now;
      this._smallestGap = gap;
      return 0;
    }
    this._smallestGap = Math.min(this._smallestGap, gap);
    if (now - this._gapSince < GAP_WINDOW_MS) return 0;
    this._gapSince = null;
    return this._smallestGap;
  }

  _append(pcm) {
    this._pending.push(pcm);
    this._pendingBytes += pcm.length;
    this.samples += pcm.length / BYTES_PER_SAMPLE;
    if (this._pendingBytes >= FLUSH_BYTES) this.flush();
  }

  /** Puts everything so far on disk, where readTrackPcm can see it. */
  flush() {
    if (!this._pendingBytes || this._fd === null) return;
    const bytes = Buffer.concat(this._pending, this._pendingBytes);
    this._pending = [];
    this._pendingBytes = 0;
    for (let offset = 0; offset < bytes.length;) {
      offset += fs.writeSync(this._fd, bytes, offset);
    }
  }

  close() {
    if (this._fd === null) return;
    try {
      this.flush();
    } finally {
      fs.closeSync(this._fd);
      this._fd = null;
    }
  }
}

/** Samples [start, end) of a track file. Short when the file ends before that. */
async function readTrackPcm(file, start, end) {
  const from = Math.max(0, start) * BYTES_PER_SAMPLE;
  const buffer = Buffer.alloc(Math.max(0, end * BYTES_PER_SAMPLE - from));
  const handle = await fs.promises.open(file, "r");
  try {
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, from + read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    return buffer.subarray(0, read - (read % BYTES_PER_SAMPLE));
  } finally {
    await handle.close();
  }
}

/** The loudest sample, 0 to 32768. Windows' own conversion leaves ±1 in silence. */
function peakOf(pcm) {
  let peak = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    const value = Math.abs(pcm.readInt16LE(i));
    if (value > peak) peak = value;
  }
  return peak;
}

module.exports = { CallTrack, readTrackPcm, peakOf, SAMPLES_PER_MS };

import { afterEach, describe, expect, it, vi } from "vitest";
import WhisperServerManager from "../../../src/helpers/whisperServer";
const { createPcm16WavBuffer } = require("../../../src/helpers/wavPcm");

afterEach(() => {
  vi.restoreAllMocks();
});

const SR = 16000;

// A manager whose audio preparation reports the detector's speech end, as the
// real one does after trimming, and splits into the given pieces.
const buildManager = (
  pieces: Array<{ durationSeconds: number; offsetSeconds: number }>,
  speechEndSample: number | null
) => {
  const manager: any = new WhisperServerManager();
  manager.ready = true;
  manager.process = {};
  manager.canConvert = true;
  manager._scheduleIdleCheck = vi.fn();
  manager._convertToWav = vi.fn(async (_audio: Buffer, _name: string, options: any) => {
    if (speechEndSample !== null) options.onSpeechPrepared?.({ speechEndSample });
    // Real samples: a long-session chunk with none is skipped before decoding.
    return createPcm16WavBuffer(Buffer.alloc(SR * 2));
  });
  manager._splitWavIntoTranscriptionChunks = vi
    .fn()
    .mockReturnValue(
      pieces.map((piece, index) => ({ buffer: Buffer.from(`piece-${index}`), ...piece }))
    );
  return manager;
};

const verbose = (segments: Array<[number, string]>) => ({
  text: segments.map(([, text]) => `${text}\n`).join(""),
  segments: segments.map(([start, text]) => ({ start, end: start + 1, text })),
  language: "danish",
});

describe("whisper-server dictation tail", () => {
  it.each([0, 0.55])(
    "reports %s s of actual speech separately from the end time",
    async (detectedSpeechSeconds) => {
      const manager = buildManager([{ durationSeconds: 5.4, offsetSeconds: 0 }], null);
      manager._convertToWav.mockImplementation(
        async (_audio: Buffer, _name: string, options: any) => {
          options.onSpeechPrepared({ detectedSpeechSeconds });
          return createPcm16WavBuffer(Buffer.alloc(SR * 2));
        }
      );
      manager._postInference = vi.fn().mockResolvedValue({ text: "Tak." });
      const result = await manager.transcribe(Buffer.from("audio"), { language: "da" });
      expect(result.detectedSpeechSeconds).toBe(detectedSpeechSeconds);
    }
  );

  it("drops a credit segment that starts after the detected speech end", async () => {
    const manager = buildManager([{ durationSeconds: 6, offsetSeconds: 0 }], 4.2 * SR);
    manager._postInference = vi.fn().mockResolvedValue(
      verbose([
        [0, " Vi ses i morgen klokken ti."],
        [4.6, " Danske tekster af Nicolai Winther."],
      ])
    );

    const result = await manager.transcribe(Buffer.from("audio"), { language: "da" });

    expect(result.text).toBe(" Vi ses i morgen klokken ti.\n");
    // The request asked for segment times even with the language known.
    expect(manager._postInference.mock.calls[0][1]).toMatchObject({ wantSegments: true });
  });

  it("cleans only the end of the last piece of a long dictation", async () => {
    const manager = buildManager(
      [
        { durationSeconds: 60, offsetSeconds: 0 },
        { durationSeconds: 40, offsetSeconds: 60 },
      ],
      95 * SR
    );
    manager._postInference = vi
      .fn()
      // The first piece ends at a cut in the middle of the dictation, so a
      // credit there is left alone, even a known one.
      .mockResolvedValueOnce(verbose([[0, " Første del. Subtitles by the Amara.org community"]]))
      .mockResolvedValueOnce(
        verbose([
          [0, " Anden del, and then we ship it."],
          [36, " Undertekster af Rasmus Holm."],
        ])
      );

    const result = await manager.transcribe(Buffer.from("audio"), { language: "da" });

    expect(result.text).toBe(
      "Første del. Subtitles by the Amara.org community Anden del, and then we ship it."
    );
    // Only the last piece pays for segment times.
    expect(manager._postInference.mock.calls[0][1]).toMatchObject({ wantSegments: false });
    expect(manager._postInference.mock.calls[1][1]).toMatchObject({ wantSegments: true });
  });

  it("keeps a word Whisper placed after the detected speech end", async () => {
    // Measured on the bundled engine: a quiet "Okay." the detector missed
    // came as its own segment starting after the speech end.
    const manager = buildManager([{ durationSeconds: 8, offsetSeconds: 0 }], 6.84 * SR);
    const response = verbose([
      [0, " Du kan se pyramiderne i mørket før showet begynder."],
      [6.88, " Okay."],
    ]);
    manager._postInference = vi.fn().mockResolvedValue(response);

    const result = await manager.transcribe(Buffer.from("audio"), { language: "da" });

    expect(result.text).toBe(response.text);
  });

  it("strips a known credit from every long-session chunk, timing only from the last", async () => {
    // A chunk cut at a pause, with more of the dictation after it. It loses a
    // known credit, but the speech end is no evidence there: an unlisted
    // credit after it stays, and no segment times are asked for.
    const middle = buildManager([{ durationSeconds: 6, offsetSeconds: 0 }], 4.2 * SR);
    middle._postInference = vi.fn().mockResolvedValue(
      verbose([
        [0, " Vi tager den efter frokost. Danske tekster af Nicolai Winther."],
        [4.4, " Undertekster af Rasmus Holm."],
      ])
    );
    const kept = await middle.transcribe(Buffer.from("audio"), {
      language: "da",
      longSessionChunk: true,
    });
    expect(kept.text).toBe(
      " Vi tager den efter frokost. Danske tekster af Nicolai Winther.\n Undertekster af Rasmus Holm.\n"
    );
    expect(middle._postInference.mock.calls[0][1]).toMatchObject({ wantSegments: false });

    const knownAtEnd = buildManager([{ durationSeconds: 6, offsetSeconds: 0 }], 4.2 * SR);
    knownAtEnd._postInference = vi
      .fn()
      .mockResolvedValue(
        verbose([[0, " Vi tager den efter frokost. Danske tekster af Nicolai Winther."]])
      );
    const stripped = await knownAtEnd.transcribe(Buffer.from("audio"), {
      language: "da",
      longSessionChunk: true,
    });
    expect(stripped.text).toBe(" Vi tager den efter frokost.");

    // The chunk that ends the dictation gets the speech-end rule too.
    const last = buildManager([{ durationSeconds: 6, offsetSeconds: 0 }], 4.2 * SR);
    last._postInference = vi.fn().mockResolvedValue(
      verbose([
        [0, " Vi tager den efter frokost."],
        [4.6, " Undertekster af Rasmus Holm."],
      ])
    );
    const cleaned = await last.transcribe(Buffer.from("audio"), {
      language: "da",
      longSessionChunk: true,
      longSessionFinalChunk: true,
    });
    expect(cleaned.text).toBe(" Vi tager den efter frokost.\n");
    expect(last._postInference.mock.calls[0][1]).toMatchObject({ wantSegments: true });
  });

  it("keeps the text unchanged when the detector gave no speech end", async () => {
    const manager = buildManager([{ durationSeconds: 6, offsetSeconds: 0 }], null);
    const response = verbose([
      [0, " Vi ses i morgen."],
      [4.4, " Sådan."],
    ]);
    manager._postInference = vi.fn().mockResolvedValue(response);

    const result = await manager.transcribe(Buffer.from("audio"), { language: "da" });

    expect(result.text).toBe(response.text);
    expect(manager._postInference.mock.calls[0][1]).toMatchObject({ wantSegments: false });
  });

  it("leaves file transcription to its own segment handling", async () => {
    const manager = buildManager([{ durationSeconds: 6, offsetSeconds: 0 }], 4.2 * SR);
    manager._planFileSpeechPieces = vi.fn().mockResolvedValue(null);
    const response = verbose([
      [0, " Vi ses i morgen."],
      [4.4, " Danske tekster af Nicolai Winther."],
    ]);
    manager._postInference = vi.fn().mockResolvedValue(response);

    const result = await manager.transcribe(Buffer.from("audio"), {
      language: "da",
      fileMode: true,
    });

    expect(result.text).toContain("Danske tekster af Nicolai Winther.");
  });
});

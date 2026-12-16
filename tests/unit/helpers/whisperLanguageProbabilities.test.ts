import { afterEach, describe, expect, it, vi } from "vitest";
import http from "http";
import WhisperServerManager from "../../../src/helpers/whisperServer";

afterEach(() => {
  vi.restoreAllMocks();
});

const buildManager = (chunkCount: number) => {
  const manager: any = new WhisperServerManager();
  manager.ready = true;
  manager.process = {};
  manager.canConvert = true;
  manager._scheduleIdleCheck = vi.fn();
  manager._convertToWav = vi.fn().mockResolvedValue(Buffer.from("wav"));
  manager._splitWavIntoTranscriptionChunks = vi.fn().mockReturnValue(
    Array.from({ length: chunkCount }, (_, index) => ({
      buffer: Buffer.from(`chunk-${index}`),
      durationSeconds: 60,
      offsetSeconds: index * 60,
    }))
  );
  manager._postInference = vi.fn().mockResolvedValue({ text: "goddag", language: "danish" });
  return manager;
};

const asked = (manager: any) =>
  manager._postInference.mock.calls.map(([, options]: [unknown, any]) => options);

// whisper-server works the full language distribution out with a second
// encoder pass after the text. Only the snap to a spoken language and a
// file's language notice read it, so other requests ask it not to.
describe("Whisper language probabilities", () => {
  it("skips them once the language is set", async () => {
    const manager = buildManager(2);

    await manager.transcribe(Buffer.from("audio"), { language: "da" });

    expect(asked(manager).map((options: any) => options.languageProbabilities)).toEqual([
      false,
      false,
    ]);
  });

  it("skips them on a set language's final request that asks for segment times", async () => {
    // Since #141 that request is verbose_json whenever the speech end is known,
    // which on its own made the server work the distribution out (+80 ms).
    const manager = buildManager(1);
    manager._convertToWav = vi.fn(async (_audio: Buffer, _name: string, options: any) => {
      options.onSpeechPrepared?.({ speechEndSample: 5 * 16000 });
      return Buffer.from("wav");
    });

    await manager.transcribe(Buffer.from("audio"), { language: "en" });

    expect(asked(manager)).toEqual([
      expect.objectContaining({ wantSegments: true, languageProbabilities: false }),
    ]);
  });

  it("keeps them while a spoken language may still be snapped to, then skips them", async () => {
    const manager = buildManager(2);

    await manager.transcribe(Buffer.from("audio"), { allowedLanguages: ["da", "en"] });

    expect(asked(manager).map((options: any) => options.languageProbabilities)).toEqual([
      true,
      false,
    ]);
  });

  it("keeps them for one spoken language, which they can still overrule", async () => {
    const manager = buildManager(1);

    await manager.transcribe(Buffer.from("audio"), { allowedLanguages: ["da"] });

    expect(asked(manager)[0].languageProbabilities).toBe(true);
  });

  it("skips them on auto with no spoken languages named", async () => {
    const manager = buildManager(1);

    await manager.transcribe(Buffer.from("audio"), {});

    expect(asked(manager)[0]).toMatchObject({ detectLanguage: true, languageProbabilities: false });
  });

  it("keeps them for a file, whose page shows a language notice", async () => {
    const manager = buildManager(1);

    await manager.transcribe(Buffer.from("audio"), {
      language: "da",
      fileMode: true,
      speechPieces: false,
    });

    expect(asked(manager)[0].languageProbabilities).toBe(true);
  });

  it("sends no_language_probabilities only on a verbose_json request that skips them", async () => {
    const bodies: string[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        bodies.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ text: "goddag", language: "danish" }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Failed to start test server");
    const manager: any = new WhisperServerManager();
    manager.port = address.port;
    manager.requestPathPrefix = "/pt-unit-test";

    try {
      // The last piece of a dictation in a set language: segments, no distribution.
      await manager._postInference(Buffer.from("wav"), {
        language: "da",
        wantSegments: true,
        languageProbabilities: false,
        durationSeconds: 6,
      });
      // Auto with spoken languages: the snap reads the distribution.
      await manager._postInference(Buffer.from("wav"), {
        detectLanguage: true,
        languageProbabilities: true,
        durationSeconds: 6,
      });
      // Plain json carries no distribution, so there is nothing to skip.
      await manager._postInference(Buffer.from("wav"), {
        language: "da",
        languageProbabilities: false,
        durationSeconds: 6,
      });
      // A caller that says nothing keeps the old request.
      await manager._postInference(Buffer.from("wav"), {
        detectLanguage: true,
        durationSeconds: 6,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    expect(bodies[0]).toMatch(/name="response_format"[\s\S]*verbose_json/);
    expect(bodies[0]).toMatch(/name="no_language_probabilities"\r\n\r\ntrue/);
    expect(bodies[1]).not.toMatch(/no_language_probabilities/);
    expect(bodies[2]).not.toMatch(/no_language_probabilities/);
    expect(bodies[3]).not.toMatch(/no_language_probabilities/);
    expect(
      manager.recentInferenceRequests.map((entry: any) => entry.languageProbabilities)
    ).toEqual([false, true, true, true]);
  });
});

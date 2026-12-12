import fs from "node:fs";
import path from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { expect, test } from "./fixtures/electron-app";
import {
  catchInstance,
  configureLocalWhisperDictation,
  endLeftoverEngines,
  historyTexts,
  readMainLog,
  readPastes,
  recordPastes,
  recordingHalo,
  tapMainLog,
  toggleDictation,
} from "./fixtures/app-drive";
import { evidenceDir } from "./fixtures/evidence";
import { startStubServer } from "./fixtures/local-stub-server";

/**
 * Whisper writes a subtitle credit over the silence that ends a dictation:
 * "Det er fint. Danske tekster af Nicolai Winther." Danish
 * dictations ended with that line. The app now removes a credit line Whisper
 * is known to invent from the end, and any other credit-shaped segment that
 * starts after the detected speech end. A real word Whisper places after the
 * speech end stays, and so does a spoken credit-shaped sentence. A
 * dictation that is nothing but a known credit is dropped, also when Whisper
 * repeats it or writes it with a Chinese full stop or a typographic
 * apostrophe, while one that only opens like a credit ("Subtitles by Friday
 * would be great.") pastes.
 *
 * The real engine will not write a credit on cue, so the first part plays the
 * engine's answer with a stand-in, behind the app's own speech detection,
 * request and history. The second part is opt-in and runs the real engine on
 * Danish and mixed Danish-English clips that end in silence, to show those
 * transcripts lose nothing but invented tail text.
 */

const BANANA_WAV = path.resolve(__dirname, "..", "fixtures", "dictation", "banana.wav");
const SPOKEN = "I put the banana in my backpack yesterday.";
// banana.wav is 5.9 s: speech from 0.4 s to 3.4 s, then silence. Stop before
// Chromium loops the file.
const BANANA_RECORD_MS = 5200;

async function dictate(app: ElectronApplication, overlay: Page, recordMs: number) {
  await toggleDictation(app);
  await expect(recordingHalo(overlay)).toHaveCount(1, { timeout: 30_000 });
  await overlay.waitForTimeout(recordMs);
  await toggleDictation(app);
  await expect(recordingHalo(overlay)).toHaveCount(0, { timeout: 120_000 });
}

async function nextHistoryText(panel: Page, count: number): Promise<string> {
  let texts: string[] = [];
  await expect
    .poll(
      async () => {
        texts = await historyTexts(panel);
        return texts.length;
      },
      { timeout: 120_000 }
    )
    .toBe(count);
  return texts[0];
}

/** Length of the audio in a multipart request the app posted, in seconds. */
function postedSeconds(body: Buffer): number {
  const riff = body.indexOf(Buffer.from("RIFF"));
  const data = body.indexOf(Buffer.from("data"), riff + 12);
  if (riff < 0 || data < 0) throw new Error("no WAV in the request");
  return body.readUInt32LE(data + 4) / 32000;
}

test.describe("subtitle credit after a dictation, engine answer played by a stand-in", () => {
  test.use({
    appEnv: { WHISPER_FORCE_CPU: "true" },
    seedRealWhisperModels: ["base"],
    fakeAudioCaptureFile: BANANA_WAV,
  });

  const leftoverPids: Array<number | null | undefined> = [];
  test.afterEach(() => endLeftoverEngines(leftoverPids.splice(0)));

  test("pastes the speech and drops the credit Whisper wrote after it", async ({
    electronApp,
    overlayWindow,
    controlPanel,
  }) => {
    test.setTimeout(300_000);
    await catchInstance(electronApp, {
      key: "whisperServer",
      modulePath: "src/helpers/whisperServer.js",
      method: "start",
    });
    await recordPastes(electronApp);
    await tapMainLog(electronApp);
    await configureLocalWhisperDictation(overlayWindow);

    // A real dictation first, so the engine is up and the app is using it.
    await dictate(electronApp, overlayWindow, BANANA_RECORD_MS);
    const real = await nextHistoryText(controlPanel, 1);
    expect(real.toLowerCase()).toContain("banana");
    const live = () =>
      electronApp.evaluate(() => {
        const manager = (globalThis as unknown as { __ptE2eLive: Record<string, any> }).__ptE2eLive
          .whisperServer;
        return { port: manager.port as number, pid: (manager.process?.pid ?? null) as number };
      });
    const { port: realPort, pid } = await live();
    leftoverPids.push(pid);

    // Each answer below is what whisper-server sends back, shaped like its
    // verbose_json: segment texts open with a space, the text breaks lines.
    // Late segments are stamped from the speech end the app logged for this
    // dictation, not from the audio length, which moves with the fake mic's
    // loop. A known credit needs no margin; any other credit 0.3 s.
    const answers: Array<(speechEnd: number) => Array<[number, string]>> = [
      // A known credit as its own segment, just after the speech end.
      (speechEnd) => [
        [0, ` ${SPOKEN}`],
        [speechEnd + 0.1, " Danske tekster af Nicolai Winther."],
      ],
      // A known credit inside the last segment, after a full stop.
      () => [[0, ` ${SPOKEN} Subtitles by the Amara.org community`]],
      // The same words before real speech are speech, and stay.
      () => [[0, ` Danske tekster af Nicolai Winther. ${SPOKEN}`]],
      // A real word the speech detector missed, placed after the speech end.
      (speechEnd) => [
        [0, ` ${SPOKEN}`],
        [speechEnd + 0.1, " Okay."],
      ],
      // A credit no list knows, past the margin after the speech end.
      (speechEnd) => [
        [0, ` ${SPOKEN}`],
        [speechEnd + 0.4, " Transcribed by Sarah Jensen."],
      ],
      // The same sentence inside the last segment could have been said.
      () => [[0, ` ${SPOKEN} Transcribed by Sarah Jensen.`]],
      // A whole dictation that only opens like a credit is speech.
      () => [[0, " Subtitles by Friday would be great."]],
      // A known credit and nothing else is dropped, and nothing pastes.
      () => [[0, " Subtitles by the Amara.org community."]],
      // The same credit written ten times in one segment with no full stop
      // between. The local engine's repetition filter leaves one copy; only
      // a cloud engine hands the renderer the whole 60-word run.
      () => [[0, ` ${Array(10).fill("Subtitles by the Amara.org community").join(" ")}`]],
      // The same credit as ten segments, which the main process trims to one.
      () =>
        Array.from({ length: 10 }, (): [number, string] => [
          0,
          " Subtitles by the Amara.org community",
        ]),
      // The Chinese Amara.org line with its full stop, twice.
      () => [
        [0, " 字幕由Amara.org社区提供。"],
        [0, " 字幕由Amara.org社区提供。"],
      ],
      // The French Amara.org line with a typographic apostrophe.
      () => [[0, " Cliquez-vous sur les sous-titres et abonnez-vous à la chaîne d’Amara.org."]],
      // The same unlisted credit inside the margin could be a quiet last
      // sentence the detector missed, and stays.
      (speechEnd) => [
        [0, ` ${SPOKEN}`],
        [speechEnd + 0.1, " Transcribed by Sarah Jensen."],
      ],
      // An unrelated introduction over the last breath, wrapped across two segments.
      (speechEnd) => [
        [0, ` ${SPOKEN}`],
        [speechEnd, " Hello, my name is Alex and today we are going to"],
        [speechEnd + 0.2, " talk about the history of the steam engine."],
      ],
    ];
    const DROPPED_ANSWERS = new Set([7, 8, 9, 10, 11]);
    let answerIndex = 0;
    const engine = await startStubServer(async (request, reply) => {
      if (request.method !== "POST") return reply.json({ status: "ok" });
      const seconds = postedSeconds(request.body);
      const prepared = (await readMainLog(electronApp)).filter(
        (line) => line.message === "Prepared dictation speech"
      );
      const speechEnd = Number(JSON.parse(prepared.at(-1)?.detail || "{}").speechEndSeconds);
      if (!Number.isFinite(speechEnd)) throw new Error("no speech end logged for this dictation");
      const segments = answers[answerIndex](speechEnd).map(([start, text]) => ({
        start,
        end: Math.max(start, Math.min(seconds, start + 3)),
        text,
      }));
      reply.json({
        text: segments.map((segment) => `${segment.text}\n`).join(""),
        segments,
        language: "english",
        detected_language: "english",
        detected_language_probability: 0.99,
      });
    });

    const results: Record<string, unknown>[] = [];
    try {
      await electronApp.evaluate((_electron, port) => {
        (
          globalThis as unknown as { __ptE2eLive: Record<string, any> }
        ).__ptE2eLive.whisperServer.port = port;
      }, engine.port);

      let historyCount = 1;
      for (answerIndex = 0; answerIndex < answers.length; answerIndex++) {
        const pastesBefore = (await readPastes(electronApp)).length;
        await dictate(electronApp, overlayWindow, BANANA_RECORD_MS);
        if (DROPPED_ANSWERS.has(answerIndex)) {
          await expect
            .poll(() => engine.requests.filter((request) => request.method === "POST").length, {
              timeout: 120_000,
            })
            .toBe(answerIndex + 1);
          await controlPanel.waitForTimeout(3000);
          results.push({
            answer: answerIndex,
            historyCount: (await historyTexts(controlPanel)).length,
            newPastes: (await readPastes(electronApp)).length - pastesBefore,
          });
          continue;
        }
        historyCount += 1;
        const text = await nextHistoryText(controlPanel, historyCount);
        if (answerIndex === 13) {
          await expect
            .poll(async () => (await readPastes(electronApp))[pastesBefore]?.text)
            .toBe(SPOKEN);
        }
        results.push({ answer: answerIndex, text });
      }
      const posts = engine.requests.filter((request) => request.method === "POST");
      results.push({ postedSeconds: posts.map((request) => postedSeconds(request.body)) });
      const mainLog = await readMainLog(electronApp);
      results.push({
        removals: mainLog
          .filter((line) => line.message.startsWith("Removed text Whisper wrote"))
          .map((line) => line.detail),
      });
      // Mode and speech end of each dictation, the real one first, so a late
      // segment's distance from the speech end can be read back.
      results.push({
        prepared: mainLog
          .filter((line) => line.message === "Prepared dictation speech")
          .map((line) => line.detail),
      });
    } finally {
      await electronApp
        .evaluate((_electron, port) => {
          (
            globalThis as unknown as { __ptE2eLive: Record<string, any> }
          ).__ptE2eLive.whisperServer.port = port;
        }, realPort)
        .catch(() => {});
      await engine.close();
      const dir = evidenceDir("dictation-trailing-credit");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "stand-in.json"), JSON.stringify({ real, results }, null, 2));
    }

    expect(results[0]).toMatchObject({ text: SPOKEN });
    expect(results[1]).toMatchObject({ text: SPOKEN });
    expect(results[2]).toMatchObject({ text: `Danske tekster af Nicolai Winther. ${SPOKEN}` });
    expect(results[3]).toMatchObject({ text: `${SPOKEN} Okay.` });
    expect(results[4]).toMatchObject({ text: SPOKEN });
    expect(results[5]).toMatchObject({ text: `${SPOKEN} Transcribed by Sarah Jensen.` });
    expect(results[6]).toMatchObject({ text: "Subtitles by Friday would be great." });
    for (const answer of DROPPED_ANSWERS) {
      expect(results[answer]).toMatchObject({ answer, historyCount: 8, newPastes: 0 });
    }
    expect(results[12]).toMatchObject({ text: `${SPOKEN} Transcribed by Sarah Jensen.` });
    expect(results[13]).toMatchObject({ text: SPOKEN });
  });
});

/**
 * Opt-in: the real engine on clips that end in silence. Point
 * PT_TRAILING_CREDIT_CLIPS at a folder of 16 kHz mono WAVs; each is dictated
 * once with the Turbo model on the GPU and auto-detected language, and its
 * text written to test-results/dictation-trailing-credit/. Run once on this
 * change and once with it reversed, and compare.
 */
const clipsDir = process.env.PT_TRAILING_CREDIT_CLIPS || "";
const clips = clipsDir
  ? fs
      .readdirSync(clipsDir)
      .filter((file) => file.endsWith(".wav"))
      .map((file) => path.join(clipsDir, file))
  : [];

for (const clip of clips) {
  test.describe(`real engine on ${path.basename(clip)}`, () => {
    test.use({
      seedRealWhisperModels: ["turbo"],
      seedCudaEngine: true,
      fakeAudioCaptureFile: clip,
    });

    test("transcribes the clip and records its text", async ({
      electronApp,
      overlayWindow,
      controlPanel,
    }) => {
      const wav = fs.readFileSync(clip);
      const seconds = (wav.length - 44) / 32000;
      test.setTimeout(300_000);
      await recordPastes(electronApp);
      await tapMainLog(electronApp);
      await controlPanel.evaluate(() => {
        for (const [key, value] of Object.entries({
          useLocalWhisper: "true",
          localTranscriptionProvider: "whisper",
          whisperModel: "turbo",
          preferredLanguage: "auto",
          whisperForceCpu: "false",
          useReasoningModel: "false",
          autoPaste: "true",
          copyToClipboard: "false",
          enableCorrectionLearning: "false",
          enablePhraseCorrectionLearning: "false",
          actionEngineEnabled: "false",
          audioFeedback: "false",
          successConfirmation: "false",
          customDictionary: "[]",
        }))
          localStorage.setItem(key, value);
      });
      await overlayWindow.reload({ waitUntil: "domcontentloaded" });
      await expect(overlayWindow.getByRole("button", { name: "Dictation overlay" })).toBeVisible();

      // Stop in the final silence, before Chromium loops the file.
      await dictate(electronApp, overlayWindow, Math.floor((seconds - 0.7) * 1000));
      const text = await nextHistoryText(controlPanel, 1);
      const log = await readMainLog(electronApp);
      const dir = evidenceDir("dictation-trailing-credit");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${path.basename(clip, ".wav")}-${process.env.PT_RUN_LABEL || "run"}.json`),
        JSON.stringify(
          {
            clip: path.basename(clip),
            seconds,
            text,
            prepared: log
              .filter((line) => line.message === "Prepared dictation speech")
              .map((line) => line.detail),
            removals: log
              .filter((line) => line.message.startsWith("Removed text Whisper wrote"))
              .map((line) => line.detail),
          },
          null,
          2
        )
      );
      expect(text.trim().length).toBeGreaterThan(0);
    });
  });
}

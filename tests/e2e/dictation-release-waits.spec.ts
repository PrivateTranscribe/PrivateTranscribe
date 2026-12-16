import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ElectronApplication } from "@playwright/test";
import { expect, test } from "./fixtures/electron-app";
import {
  configureLocalWhisperDictation,
  installAppRequire,
  readMainLog,
  readPastes,
  recordPastes,
  recordingHalo,
  tapMainLog,
  toggleDictation,
} from "./fixtures/app-drive";

/**
 * What happens between key release and the engine, in the real app (#149).
 *
 * The fake microphone plays banana.wav once ("%noloop"), the real recorder,
 * speech detector and whisper.cpp (base, CPU) run, and the paste is recorded
 * instead of sent. Nothing reaches the desktop or the clipboard.
 *
 * What it proves:
 *   - the recorder's final data is in by its stop event, so the old fixed
 *     250 ms wait is gone;
 *   - the speech detector the dictation used was started with the recording;
 *   - the text is the same on every dictation;
 *   - quitting while a detector waits leaves no process behind.
 */

const BANANA = path.resolve(__dirname, "..", "fixtures", "dictation", "banana.wav");
const BASE_MODEL = path.join(
  os.homedir(),
  ".cache",
  "PrivateTranscribe",
  "whisper-models",
  "ggml-base.bin"
);
const RECORD_MS = 6_500;

test.use({
  fakeAudioCaptureFile: `${BANANA}%noloop`,
  appEnv: { WHISPER_FORCE_CPU: "true", PT_LOG_LEVEL: "debug" },
});

type StageLine = { finalDataWaitMs?: number; speechDetectionMs?: number };

async function tapStageLines(app: ElectronApplication): Promise<void> {
  await installAppRequire(app);
  await app.evaluate(() => {
    const g = globalThis as unknown as {
      __ptE2eRequire: (p: string) => any;
      __ptStageLines?: unknown[];
    };
    if (g.__ptStageLines) return;
    g.__ptStageLines = [];
    const logger = g.__ptE2eRequire("src/helpers/debugLogger.js");
    const original = logger.logEntry.bind(logger);
    logger.logEntry = (entry: { message?: string; meta?: unknown }) => {
      if (entry?.message === "Dictation stage timings") g.__ptStageLines!.push(entry.meta);
      return original(entry);
    };
  });
}

const readStageLines = (app: ElectronApplication) =>
  app.evaluate(
    () => (globalThis as unknown as { __ptStageLines?: StageLine[] }).__ptStageLines ?? []
  );

test.describe("Key release to engine", () => {
  test("goes on without the fixed wait and with the detector already running", async ({
    electronApp,
    overlayWindow,
  }) => {
    test.setTimeout(180_000);
    expect(fs.existsSync(BASE_MODEL), `ggml-base.bin is not installed at ${BASE_MODEL}`).toBe(true);
    await configureLocalWhisperDictation(overlayWindow, { preferredLanguage: "en" });
    await recordPastes(electronApp);
    await tapMainLog(electronApp);
    await tapStageLines(electronApp);
    const halo = recordingHalo(overlayWindow);

    const texts: string[] = [];
    for (let run = 0; run < 2; run += 1) {
      // A fresh microphone stream plays the clip from the top.
      await overlayWindow.evaluate(() =>
        navigator.mediaDevices.dispatchEvent(new Event("devicechange"))
      );
      await overlayWindow.waitForTimeout(300);
      const pastesBefore = (await readPastes(electronApp)).length;
      const linesBefore = (await readStageLines(electronApp)).length;

      await toggleDictation(electronApp);
      await expect(halo).toHaveCount(1, { timeout: 30_000 });
      await overlayWindow.waitForTimeout(RECORD_MS);
      await toggleDictation(electronApp);

      await expect
        .poll(async () => (await readPastes(electronApp)).length, { timeout: 90_000 })
        .toBeGreaterThan(pastesBefore);
      texts.push((await readPastes(electronApp)).at(-1)!.text);
      await expect
        .poll(async () => (await readStageLines(electronApp)).length, { timeout: 10_000 })
        .toBeGreaterThan(linesBefore);
      const stage = (await readStageLines(electronApp)).at(-1)!;
      console.log(
        `run ${run}: final data wait ${stage.finalDataWaitMs} ms, speech detection ${stage.speechDetectionMs} ms`
      );
      // Was 250 ms on every dictation.
      expect(stage.finalDataWaitMs).toBeLessThan(50);
    }

    const prepared = (await readMainLog(electronApp)).filter(
      (line) => line.message === "Prepared dictation speech"
    );
    expect(prepared).toHaveLength(2);
    for (const line of prepared)
      expect(JSON.parse(line.detail)).toMatchObject({ prestarted: true });

    expect(texts[0]).toMatch(/banana/i);
    expect(texts[1]).toBe(texts[0]);
  });

  test("leaves no speech detector behind when the app quits mid-recording", async ({
    electronApp,
    overlayWindow,
    relaunchElectronApp,
  }) => {
    test.setTimeout(120_000);
    await configureLocalWhisperDictation(overlayWindow, { preferredLanguage: "en" });
    await recordPastes(electronApp);
    const halo = recordingHalo(overlayWindow);

    const detectorPid = () =>
      electronApp.evaluate(
        ({ app }) =>
          app
            .getAppMetrics()
            .find(
              (metric) =>
                metric.type === "Utility" &&
                /Speech Detection/.test(metric.name ?? metric.serviceName ?? "")
            )?.pid ?? null
      );
    expect(await detectorPid()).toBeNull();

    await toggleDictation(electronApp);
    await expect(halo).toHaveCount(1, { timeout: 30_000 });
    // Started with the recording, waiting for the key release.
    await expect.poll(detectorPid, { timeout: 15_000 }).not.toBeNull();
    const pid = (await detectorPid())!;

    const isAlive = (id: number) => {
      try {
        process.kill(id, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(isAlive(pid)).toBe(true);
    let aliveAfterQuit: boolean | null = null;
    await relaunchElectronApp({
      whileClosed: async () => {
        await expect.poll(() => isAlive(pid), { timeout: 10_000 }).toBe(false);
        aliveAfterQuit = isAlive(pid);
      },
    });
    expect(aliveAfterQuit).toBe(false);
  });
});

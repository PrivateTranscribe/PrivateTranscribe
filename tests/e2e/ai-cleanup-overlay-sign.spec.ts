import fs from "node:fs";
import path from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { BETA_FEATURES_KEY } from "../../src/utils/betaFeatures";
import { expect, test } from "./fixtures/electron-app";
import {
  configureLocalWhisperDictation,
  readPastes,
  recordingHalo,
  recordPastes,
  toggleDictation,
} from "./fixtures/app-drive";
import { evidenceDir } from "./fixtures/evidence";

/**
 * AI cleanup on this PC can take 20 to 60 seconds without a GPU, and the
 * overlay looked the same as while it transcribed (#223). It now says that
 * cleanup is what is running.
 *
 * Real dictations through the fake microphone. The two engine calls are held
 * open by the spec and answered when it says so, so every state stays on
 * screen as long as needed and no model has to be on the machine.
 */

/** One whole turn of the clip, whose second half is silence. */
const RECORD_MS = 6_500;
const SPOKEN = "the parcel comes on tuesday";
const CLEANED = "The parcel comes on Tuesday.";
const LOADING_TOAST = "Loading the speech model";
const SHOTS = evidenceDir("ai-cleanup-overlay-sign");

test.use({
  fakeAudioCaptureFile: path.resolve(__dirname, "..", "fixtures", "dictation", "banana.wav"),
  // No models at all, so a run here shows what a clean runner sees.
  useThrowawayHome: true,
});

type Engine = "transcribe-local-whisper" | "process-local-reasoning";
type Held = { __ptE2eHeld?: Partial<Record<Engine, (reply: unknown) => void>> };

/** Both engine calls wait until `answer` is called for them. */
async function holdEngines(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ ipcMain }) => {
    const held: NonNullable<Held["__ptE2eHeld"]> = {};
    (globalThis as unknown as Held).__ptE2eHeld = held;
    for (const channel of ["transcribe-local-whisper", "process-local-reasoning"] as const) {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, () => new Promise((resolve) => (held[channel] = resolve)));
    }
    ipcMain.removeHandler("check-local-reasoning-available");
    ipcMain.handle("check-local-reasoning-available", () => true);
  });
}

const waitForCall = (app: ElectronApplication, engine: Engine) =>
  expect
    .poll(
      () =>
        app.evaluate(
          (_electron, name) => Boolean((globalThis as unknown as Held).__ptE2eHeld?.[name]),
          engine
        ),
      { timeout: 30_000 }
    )
    .toBe(true);

const answer = (app: ElectronApplication, engine: Engine, reply: unknown) =>
  app.evaluate(
    (_electron, { name, value }) => {
      const held = (globalThis as unknown as Held).__ptE2eHeld!;
      held[name]!(value);
      delete held[name];
    },
    { name: engine, value: reply }
  );

const button = (overlay: Page) => overlay.getByRole("button", { name: "Dictation overlay" });
const cleanupSign = (overlay: Page) => overlay.getByText("Cleaning up…");

async function shoot(overlay: Page, name: string): Promise<void> {
  fs.mkdirSync(SHOTS, { recursive: true });
  await overlay.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

async function prepare(app: ElectronApplication, overlay: Page): Promise<void> {
  await holdEngines(app);
  await recordPastes(app);
  await configureLocalWhisperDictation(overlay, {
    [BETA_FEATURES_KEY]: "true",
    useReasoningModel: "true",
    reasoningProvider: "local",
    reasoningModel: "qwen3.8-2b-distill-q4_k_m",
  });
}

/** Dictate, and stop where the speech model has the recording. */
async function dictateUntilTranscribing(app: ElectronApplication, overlay: Page): Promise<void> {
  await toggleDictation(app);
  await expect(recordingHalo(overlay)).toHaveCount(1, { timeout: 30_000 });
  await overlay.waitForTimeout(RECORD_MS);
  await shoot(overlay, "1-recording");
  await toggleDictation(app);
  await expect(recordingHalo(overlay)).toHaveCount(0);
  await waitForCall(app, "transcribe-local-whisper");
}

/** The speech model answers, and the cleanup model gets the text. */
async function reachCleanup(app: ElectronApplication): Promise<void> {
  await answer(app, "transcribe-local-whisper", { success: true, text: SPOKEN });
  await waitForCall(app, "process-local-reasoning");
}

test("the overlay says cleanup is running, and only then", async ({
  electronApp,
  overlayWindow,
}) => {
  await prepare(electronApp, overlayWindow);
  await dictateUntilTranscribing(electronApp, overlayWindow);
  await overlayWindow.waitForTimeout(1_500);
  await shoot(overlayWindow, "2-transcribing");
  await expect(cleanupSign(overlayWindow)).toHaveCount(0);
  const whileTranscribing = await button(overlayWindow).boundingBox();

  await reachCleanup(electronApp);
  await overlayWindow.waitForTimeout(1_500);
  await shoot(overlayWindow, "3-cleaning-up");
  await expect(cleanupSign(overlayWindow)).toBeVisible();
  expect(await button(overlayWindow).boundingBox()).toEqual(whileTranscribing);

  await answer(electronApp, "process-local-reasoning", { success: true, text: CLEANED });
  await expect.poll(async () => (await readPastes(electronApp)).length).toBe(1);
  expect((await readPastes(electronApp))[0].text.trim()).toBe(CLEANED);
  await expect(cleanupSign(overlayWindow)).toHaveCount(0);
});

test("the sign goes away when cleanup fails, and the raw text is pasted", async ({
  electronApp,
  overlayWindow,
}) => {
  await prepare(electronApp, overlayWindow);
  await dictateUntilTranscribing(electronApp, overlayWindow);
  await reachCleanup(electronApp);
  await expect(cleanupSign(overlayWindow)).toBeVisible();

  await answer(electronApp, "process-local-reasoning", { success: false, error: "no answer" });

  await expect(overlayWindow.getByText("AI cleanup skipped")).toBeVisible();
  await expect(cleanupSign(overlayWindow)).toHaveCount(0);
  await expect.poll(async () => (await readPastes(electronApp)).length).toBe(1);
  expect((await readPastes(electronApp))[0].text.trim()).toBe(SPOKEN);
});

test("Escape during cleanup takes the sign away and pastes nothing", async ({
  electronApp,
  overlayWindow,
}) => {
  await prepare(electronApp, overlayWindow);
  await dictateUntilTranscribing(electronApp, overlayWindow);
  await reachCleanup(electronApp);
  await expect(cleanupSign(overlayWindow)).toBeVisible();

  await overlayWindow.evaluate(() =>
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
  );

  await expect(cleanupSign(overlayWindow)).toHaveCount(0);
  await overlayWindow.waitForTimeout(1_000);
  expect(await readPastes(electronApp)).toEqual([]);
});

test("a slow cleanup is not called a loading speech model", async ({
  electronApp,
  overlayWindow,
}) => {
  await prepare(electronApp, overlayWindow);
  await dictateUntilTranscribing(electronApp, overlayWindow);
  await reachCleanup(electronApp);

  // The hint's timer runs for 4 seconds from the end of the recording.
  await overlayWindow.waitForTimeout(5_000);
  await shoot(overlayWindow, "4-cleaning-up-after-5-seconds");
  // Read once: a retried check would pass when the hint expires by itself.
  expect(await overlayWindow.getByText(LOADING_TOAST).count()).toBe(0);
});

test("the loading hint makes room for the cleanup sign", async ({ electronApp, overlayWindow }) => {
  await prepare(electronApp, overlayWindow);
  await dictateUntilTranscribing(electronApp, overlayWindow);
  await expect(overlayWindow.getByText(LOADING_TOAST)).toBeVisible();

  await reachCleanup(electronApp);

  await expect(cleanupSign(overlayWindow)).toBeVisible();
  // Well before the hint's own 8 seconds are over.
  await expect(overlayWindow.getByText(LOADING_TOAST)).toHaveCount(0, { timeout: 1_000 });
});

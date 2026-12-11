import fs from "node:fs";
import path from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { expect, test } from "./fixtures/electron-app";
import { evidenceDir } from "./fixtures/evidence";
import {
  configureLocalWhisperDictation,
  historyTexts,
  readPastes,
  recordingHalo,
  recordPastes,
  toggleDictation,
} from "./fixtures/app-drive";

/**
 * A history file SQLite cannot open no longer stops the app.
 *
 * It used to throw inside the database setup, before any guard, so every start
 * ended in "PrivateTranscribe Startup Error" until the user found and deleted
 * the file by hand. Now the file is moved aside next to itself under a dated
 * name, a fresh history starts, and the control panel says where the old file
 * is until the user dismisses the notice.
 *
 * A file that opens but has an unreadable table is the other case, kept in
 * place on purpose: tests/e2e/unreadable-history.spec.ts.
 */

const FIXTURE_DIR = path.resolve(__dirname, "..", "fixtures", "dictation");

test.use({
  fakeAudioCaptureFile: path.join(FIXTURE_DIR, "banana.wav"),
  seedRealWhisperModels: ["base"],
  appEnv: { WHISPER_FORCE_CPU: "true" },
});

const savedCopies = (dir: string) =>
  fs.readdirSync(dir).filter((name) => /^transcriptions\.damaged-.*\.db$/.test(name));

/** Two passes of the six-second clip, so one whole sentence is always in it. */
async function dictate(app: ElectronApplication, overlay: Page) {
  await toggleDictation(app);
  await expect(recordingHalo(overlay)).toHaveCount(1, { timeout: 30_000 });
  await overlay.waitForTimeout(12_000);
  await toggleDictation(app);
  await expect.poll(async () => (await readPastes(app)).length, { timeout: 120_000 }).toBe(1);
  return (await readPastes(app))[0].text;
}

test("a truncated history file is moved aside and dictation still works", async ({
  controlPanel,
  userDataDir,
  relaunchElectronApp,
}) => {
  test.setTimeout(300_000);

  const databaseFile = path.join(userDataDir, "transcriptions.db");
  await expect.poll(() => historyTexts(controlPanel)).toEqual([]);
  let damagedBytes: Buffer = Buffer.alloc(0);

  const {
    electronApp,
    controlPanel: panel,
    overlayWindow,
  } = await relaunchElectronApp({
    whileClosed: () => {
      expect(fs.statSync(databaseFile).size).toBeGreaterThan(4096);
      // Cut inside the first page, as a disk fault or a killed copy would.
      fs.truncateSync(databaseFile, 1000);
      damagedBytes = fs.readFileSync(databaseFile);
    },
  });
  const overlay = overlayWindow!;

  // The app started, the damaged file is kept byte for byte, and a fresh one
  // took its place.
  const copies = savedCopies(userDataDir);
  expect(copies).toHaveLength(1);
  expect(fs.readFileSync(path.join(userDataDir, copies[0]))).toEqual(damagedBytes);
  expect(fs.statSync(databaseFile).size).toBeGreaterThan(1000);

  // The control panel says so and names the saved file.
  const notice = panel.getByTestId("history-recovery-notice");
  await expect(notice.getByText("History started fresh", { exact: true })).toBeVisible();
  await expect(notice.getByText(path.join(userDataDir, copies[0]), { exact: true })).toBeVisible();
  // It says what else started empty, that the dictionary is kept, and that the
  // saved file, which still holds old transcripts, is the user's to delete.
  await expect(notice.getByText("your dictionary is kept", { exact: false })).toBeVisible();
  await expect(
    notice.getByText("Correction Memory and Action Engine actions start empty", { exact: false })
  ).toBeVisible();
  await expect(
    notice.getByText("Clear history does not remove it", { exact: false })
  ).toBeVisible();
  const shots = evidenceDir("damaged-history-file");
  fs.mkdirSync(shots, { recursive: true });
  await panel.screenshot({ path: path.join(shots, "history-recovery-notice.png") });

  // Dictation works and lands in the fresh history.
  await recordPastes(electronApp);
  await configureLocalWhisperDictation(overlay);
  expect((await dictate(electronApp, overlay)).toLowerCase()).toContain("banana");
  await expect.poll(async () => (await historyTexts(panel)).length).toBe(1);
});

test("a damaged first page is moved aside and the notice stays until dismissed", async ({
  controlPanel,
  userDataDir,
  relaunchElectronApp,
}) => {
  test.setTimeout(180_000);

  const databaseFile = path.join(userDataDir, "transcriptions.db");
  await expect.poll(() => historyTexts(controlPanel)).toEqual([]);

  const second = await relaunchElectronApp({
    whileClosed: () => {
      const file = fs.openSync(databaseFile, "r+");
      try {
        fs.writeSync(file, Buffer.alloc(4096, 0xab), 0, 4096, 0);
      } finally {
        fs.closeSync(file);
      }
    },
  });
  expect(savedCopies(userDataDir)).toHaveLength(1);
  await expect(
    second.controlPanel.getByTestId("history-recovery-notice").getByText("History started fresh")
  ).toBeVisible();

  // Not dismissed: the next start still tells the user.
  const third = await relaunchElectronApp();
  const notice = third.controlPanel.getByTestId("history-recovery-notice");
  await expect(notice.getByText("History started fresh")).toBeVisible();
  await notice.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(third.controlPanel.getByTestId("history-recovery-notice")).toHaveCount(0);

  // Dismissed: gone for good, and the saved copy is still there.
  const fourth = await relaunchElectronApp();
  await expect(fourth.controlPanel.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await expect(fourth.controlPanel.getByTestId("history-recovery-notice")).toHaveCount(0);
  expect(savedCopies(userDataDir)).toHaveLength(1);
});

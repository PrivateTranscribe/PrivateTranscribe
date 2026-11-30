import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ElectronApplication } from "@playwright/test";
import { installAppRequire } from "./fixtures/app-drive";
import { expect, test } from "./fixtures/electron-app";

/**
 * A file the local Whisper path cannot convert must fail with a sentence, not
 * with FFmpeg's log. Everything from the page to FFmpeg is the app's own code:
 * the Transcribe page, the transcribe-file-v2 handler, WhisperManager and the
 * real conversion with the bundled FFmpeg. Only the engine start is skipped,
 * because the conversion fails before any audio would reach it, and this
 * spec must not need resources/bin.
 */
const shots = path.resolve("test-results/qa-file-unreadable");
const BASE_MODEL = path.join(
  os.homedir(),
  ".cache",
  "PrivateTranscribe",
  "whisper-models",
  "ggml-base.bin"
);

let dir = "";
test.beforeAll(() => {
  fs.mkdirSync(shots, { recursive: true });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-e2e-unreadable-"));
});
test.afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Let the file path run up to the conversion without starting whisper-server. */
async function skipEngineStart(app: ElectronApplication) {
  await installAppRequire(app);
  await app.evaluate(() => {
    const g = globalThis as any;
    const Manager = g.__ptE2eRequire("src/helpers/whisperServer.js");
    const proto = (Manager.default ?? Manager).prototype;
    proto.isAvailable = () => true;
    proto.start = async function () {
      g.__ptE2eLive.whisperServer = this;
      this.canConvert = true;
      this.ready = true;
      this.process = { pid: null };
    };
  });
}

async function forgetFakeEngine(app: ElectronApplication) {
  await app.evaluate(() => {
    const server = (globalThis as any).__ptE2eLive?.whisperServer;
    if (server) {
      server.process = null;
      server.ready = false;
    }
  });
}

async function openLocalTranscribe(page: import("@playwright/test").Page) {
  await page.evaluate(() => {
    localStorage.setItem("useLocalWhisper", "true");
    localStorage.setItem("whisperModel", "base");
    localStorage.setItem("fileTranscriptionLanguage", "en");
    localStorage.setItem("fileTranscriptionSpeakerDetection", "false");
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Transcribe File", exact: true }).click();
}

const cases = [
  {
    name: "a video without sound",
    file: "screen recording.mp4",
    make: (target: string) => {
      const ffmpeg = require(path.resolve("node_modules/ffmpeg-static"));
      execFileSync(ffmpeg, [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=black:s=64x64:d=1",
        "-c:v",
        "mpeg4",
        "-y",
        target,
      ]);
    },
    expected: "This file has no audio track, so there is nothing to transcribe.",
  },
  {
    name: "a text file named .mp3",
    file: "møde noter.mp3",
    make: (target: string) => fs.writeFileSync(target, "these are notes, not audio\n"),
    expected:
      "This file could not be read as audio or video. It may be damaged, or not the format its name says.",
  },
];

for (const { name, file, make, expected } of cases) {
  test(`${name} fails with a sentence, not FFmpeg's log`, async ({ controlPanel, electronApp }) => {
    expect(fs.existsSync(BASE_MODEL), `ggml-base.bin is not installed at ${BASE_MODEL}`).toBe(true);
    const target = path.join(dir, file);
    make(target);

    await skipEngineStart(electronApp);
    await openLocalTranscribe(controlPanel);
    await controlPanel.locator('input[type="file"]').setInputFiles(target);

    await expect(controlPanel.getByRole("heading", { name: "Transcription failed" })).toBeVisible({
      timeout: 60_000,
    });
    await expect(controlPanel.getByText(expected, { exact: true }).first()).toBeVisible();
    await expect(controlPanel.getByText(/FFmpeg exited|Error opening/)).toHaveCount(0);
    await controlPanel.screenshot({
      path: path.join(shots, `${file.replace(/[^a-z0-9]+/gi, "-")}.png`),
      animations: "disabled",
    });
    await forgetFakeEngine(electronApp);
  });
}

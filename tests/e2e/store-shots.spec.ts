import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "./fixtures/electron-app";
import { recordingHalo, recordPastes, toggleDictation } from "./fixtures/app-drive";
import { seedShowcaseDatabase } from "./fixtures/showcase-data";
import { enableBetaFeatures } from "./fixtures/tester-access";

/**
 * Takes the six Microsoft Store screenshots, 1920x1080.
 *
 * Not a test, and skipped unless PT_STORE_SHOTS is set:
 *
 *   PT_STORE_SHOTS=1 npx playwright test store-shots
 *
 * Every page is the running app, drawn at 150% so its text stays readable in
 * the Store. The content is invented: the history, the interview and the email.
 * No model runs and no real microphone opens. A fake one plays banana.wav.
 *
 * The mail window in the first picture is drawn here, since a real mail program
 * would show another company's product. The overlay on it is the app's own
 * window, captured while it records.
 */
const SHOTS_DIR = process.env.PT_SHOTS_DIR ?? path.resolve("docs/assets/store");
const VIEWPORT = { width: 1280, height: 720 };

test.use({
  appArgs: ["--force-device-scale-factor=1.5"],
  fakeAudioCaptureFile: path.resolve("tests/fixtures/dictation/banana.wav"),
  seedWhisperModels: ["base", "turbo"],
});

test.skip(!process.env.PT_STORE_SHOTS, "Capture run. Set PT_STORE_SHOTS=1 to enable.");

const HISTORY = [
  "Hi Maria, thanks for the quick reply. Thursday at ten works well for me.",
  "Add milk, rye bread and coffee filters to the shopping list.",
  "The second chapter is too long. Move the part about the harbour to the start and cut the last two paragraphs.",
  "Write a test for the login page first, then fix the redirect that drops the search query.",
  "Notes from the call. They want the offer before Friday, with delivery in week seven.",
  "Happy birthday Dad, see you on Saturday. We bring the cake.",
].map((text, index) => ({ text, daysAgo: Math.floor(index / 2), hourUtc: 15 - (index % 2) * 3 }));

const INTERVIEW = [
  [1, "How did the bakery get started?"],
  [2, "By accident, really. I baked for the neighbours one winter, and they kept asking."],
  [1, "When did you know it could be a real business?"],
  [2, "The first Saturday we sold out before nine. I had an empty table and a long queue."],
  [1, "What did your family say?"],
  [2, "My brother lent me his van. My mother asked if I had thought about sleep."],
  [1, "What would you do differently today?"],
  [2, "Hire someone sooner. I did everything myself for two years, and that was too long."],
  [1, "And what do people always buy?"],
  [2, "The rye bread. I nearly took it off the shelf in the first month."],
] as const;

const EMAIL = `
  <style>
    * { box-sizing: border-box; margin: 0; }
    .desk { position: fixed; inset: 0; background: linear-gradient(150deg, #2b4a52, #1d2f3a 60%, #22303f); font: 15px "Segoe UI", sans-serif; }
    .mail { position: absolute; left: 90px; top: 64px; width: 940px; height: 540px; background: #f4f5f7; color: #1f2430; border-radius: 10px; overflow: hidden; box-shadow: 0 24px 60px rgba(0, 0, 0, .45); display: flex; flex-direction: column; }
    .bar { height: 42px; padding: 0 18px 0 30px; display: flex; align-items: center; justify-content: space-between; background: #e4e7ec; color: #4a5160; }
    .bar svg { width: 92px; height: 12px; fill: none; stroke: #4a5160; }
    .row { display: flex; gap: 14px; padding: 12px 30px; border-bottom: 1px solid #dfe2e8; }
    .row b { width: 58px; font-weight: 400; color: #6b7280; }
    .text { flex: 1; padding: 24px 30px; background: #fbfbfc; font-size: 21px; line-height: 1.55; }
    .text p + p { margin-top: 16px; }
    .caret { display: inline-block; width: 2px; height: 25px; background: #1f2430; vertical-align: -5px; margin-left: 2px; }
    .foot { padding: 0 30px 22px; background: #fbfbfc; }
    .send { display: inline-block; padding: 8px 24px; border-radius: 6px; background: #35618e; color: #fff; }
    .overlay { position: absolute; }
  </style>
  <div class="desk">
    <div class="mail">
      <div class="bar">
        <span>New message</span>
        <svg viewBox="0 0 92 12"><path d="M1 6h10M41 1h10v10H41zM81 1l10 10M91 1L81 11" /></svg>
      </div>
      <div class="row"><b>To</b><span>Maria Holt</span></div>
      <div class="row"><b>Subject</b><span>Re: Thursday's meeting</span></div>
      <div class="text">
        <p>Hi Maria,</p>
        <p>Thanks for the quick reply. Thursday at ten works well for me. I will bring the new floor plan, and we can go through the budget before lunch.</p>
        <p>Could you ask Jonas to join us for the last half hour? He knows the supplier best.<span class="caret"></span></p>
      </div>
      <div class="foot"><span class="send">Send</span></div>
    </div>
    <img class="overlay" alt="">
  </div>`;

/** Scrolls the page so this element is near its top, with some air above it. */
const scrollToTop = (element: HTMLElement | SVGElement) => {
  element.style.scrollMarginTop = "36px";
  element.scrollIntoView({ block: "start" });
};

async function shoot(page: Page, name: string) {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  // Park the pointer in the corner, so nothing is drawn as pointed at.
  await page.mouse.move(VIEWPORT.width - 4, VIEWPORT.height - 4);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const png = await page.screenshot({
    path: path.join(SHOTS_DIR, `${name}.png`),
    animations: "disabled",
  });
  // A PNG names its size in bytes 16 to 23.
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1920, 1080]);
}

test("take the Microsoft Store screenshots", async ({
  electronApp,
  controlPanel: page,
  overlayWindow: overlay,
}) => {
  test.setTimeout(180_000);
  // Not setViewportSize, which always draws at 100%.
  const devtools = await electronApp.context().newCDPSession(page);
  await devtools.send("Emulation.setDeviceMetricsOverride", {
    ...VIEWPORT,
    deviceScaleFactor: 1.5,
    mobile: false,
  });

  const { formatTranscript } = require("../../src/helpers/transcriptFormatter");
  let start = 0;
  const segments = INTERVIEW.map(([speaker, text]) => {
    const end = start + Math.round(text.length / 14);
    const segment = { start, end, text: ` ${text}`, speaker: `Speaker ${speaker}` };
    start = end + 1;
    return segment;
  });
  const transcript = {
    success: true,
    ...formatTranscript({ segments }, "speakers"),
    speakerDetectionActive: true,
    speakerDetectionMode: "local-diarization",
  };
  await electronApp.evaluate(({ app, ipcMain }, transcript) => {
    const answers: Record<string, unknown> = {
      // As an installed copy reads. A copy run from source is labelled.
      "get-app-version": { version: app.getVersion(), buildType: "installed" },
      "check-diarization-model-status": { ready: true },
      "model-get-all": [{ id: "qwen3.8-2b-distill-q4_k_m", isDownloaded: true }],
      "transcribe-file-v2": transcript,
      "readaloud-check-model-status": { installed: true, totalBytes: 326_000_000 },
      "readaloud-sync-hotkey": { success: true },
    };
    for (const [channel, answer] of Object.entries(answers)) {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, () => answer);
    }
  }, transcript);

  await page.evaluate(() => {
    const settings: Record<string, string> = {
      useLocalWhisper: "true",
      localTranscriptionProvider: "whisper",
      whisperModel: "turbo",
      preferredLanguage: "auto",
      dictationKey: "Control+Space",
      audioFeedback: "false",
      readAloudEnabled: "true",
      fileTranscriptionLanguage: "auto",
      fileTranscriptionSpeakerDetection: "true",
      useReasoningModel: "true",
    };
    for (const [key, value] of Object.entries(settings)) localStorage.setItem(key, value);
  });
  await seedShowcaseDatabase(electronApp, HISTORY);
  // The microphone is listed by its own name, which is the headset of whoever
  // runs this. With none listed the page names the built-in one.
  await page.addInitScript(() => {
    navigator.mediaDevices.enumerateDevices = async () => [];
  });
  await enableBetaFeatures(page);
  const open = (name: string) => page.getByRole("button", { name, exact: true }).first().click();

  await open("Home");
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await expect(page.getByText(/Thursday at ten works/)).toBeVisible();
  await shoot(page, "2-home");

  await open("Dictation");
  await page.getByRole("heading", { name: "Speech model", exact: true }).evaluate(scrollToTop);
  await shoot(page, "3-speech-model");

  await open("Transcribe File");
  await page.locator('input[type="file"]').setInputFiles({
    name: "bakery-interview.m4a",
    mimeType: "audio/mp4",
    // Never read. Its size is shown, so it has the size of a recording this long.
    buffer: Buffer.alloc(640_000),
  });
  await expect(page.getByRole("heading", { name: "Done" })).toBeVisible();
  await expect(page.locator("textarea[readonly]")).toHaveValue(/Speaker 2: By accident/);
  await expect(page.getByText(/transcribed successfully/)).toBeHidden({ timeout: 30_000 });
  // Dragged taller, as its corner lets anyone do, so the whole interview shows.
  await page.locator("textarea[readonly]").evaluate((text) => (text.style.height = "480px"));
  await page.getByText("Transcript", { exact: true }).evaluate(scrollToTop);
  await shoot(page, "4-speaker-labels");

  await open("Read Aloud");
  await expect(page.getByTestId("readaloud-model-status")).toContainText("Ready offline");
  await shoot(page, "5-read-aloud");

  await open("AI Enhancement");
  await page.getByRole("combobox", { name: "Enhance using", exact: true }).click();
  await page.getByRole("option", { name: "Local model", exact: true }).click();
  await expect(page.getByRole("button", { name: "Try cleanup", exact: true })).toBeEnabled();
  await shoot(page, "6-ai-enhancement");

  // The overlay as it records, over an email that is being dictated.
  await recordPastes(electronApp);
  await toggleDictation(electronApp);
  await expect(recordingHalo(overlay)).toBeVisible();
  await overlay.waitForTimeout(1_200);
  const button = (await overlay.getByRole("button", { name: "Dictation overlay" }).boundingBox())!;
  // The button and the glow around it.
  const half = 64;
  const picture = await overlay.screenshot({
    omitBackground: true,
    clip: {
      x: button.x + button.width / 2 - half,
      y: button.y + button.height / 2 - half,
      width: 2 * half,
      height: 2 * half,
    },
  });
  await toggleDictation(electronApp);
  await page.evaluate(
    ({ html, src, half }) => {
      const host = document.createElement("div");
      host.style.cssText = "position: fixed; inset: 0; z-index: 2147483647";
      const root = host.attachShadow({ mode: "open" });
      root.innerHTML = html;
      const image = root.querySelector("img")!;
      image.src = src;
      image.style.cssText = `width: ${2 * half}px; left: ${1124 - half}px; top: ${440 - half}px`;
      document.body.append(host);
      return image.decode();
    },
    { html: EMAIL, src: `data:image/png;base64,${picture.toString("base64")}`, half }
  );
  await shoot(page, "1-email");
});

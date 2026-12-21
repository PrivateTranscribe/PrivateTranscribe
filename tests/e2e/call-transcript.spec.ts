import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { toggleDictation, type DriveGlobals } from "./fixtures/app-drive";
import { expect, test } from "./fixtures/electron-app";
import { evidenceDir } from "./fixtures/evidence";
import { FAKE_CALL_NAME, startFakeCallApp, type FakeCall } from "./fixtures/fake-call-app";

/**
 * A call, written down by the real app: the real microphone page on a fake
 * microphone, the real speech detector and the real engine. The voice app is a
 * stand-in that plays nothing, so the Windows part of it, resources/
 * windows-app-audio.cs, is covered by call-real-sound.spec.ts instead.
 *
 * The others say the start of interview.wav: a host and two guests. The
 * microphone says "I put the banana in my backpack yesterday." every 6 seconds.
 */

const FIXTURES = path.resolve(__dirname, "..", "fixtures");
const INTERVIEW = path.join(FIXTURES, "multispeaker", "interview.wav");
const MODEL_CACHE = path.join(os.homedir(), ".cache", "PrivateTranscribe");
const PARAKEET = path.join(
  MODEL_CACHE,
  "parakeet-models",
  "parakeet-tdt-0.6b-v3",
  "encoder.int8.onnx"
);
const SHOTS = evidenceDir("call-transcript");

test.skip(process.platform !== "win32", "calls are recorded on Windows only");
test.use({
  experimentalFeatures: true,
  fakeAudioCaptureFile: path.join(FIXTURES, "dictation", "banana.wav"),
  appEnv: { PT_LOG_LEVEL: "debug" },
});

let voiceApp: FakeCall | null = null;

test.beforeAll(() => fs.mkdirSync(SHOTS, { recursive: true }));
test.beforeEach(() => {
  expect(fs.existsSync(PARAKEET), `Parakeet is not installed at ${PARAKEET}`).toBe(true);
});
test.afterEach(() => {
  voiceApp?.close();
  voiceApp = null;
});

const shoot = (page: Page, name: string) =>
  page.screenshot({ path: path.join(SHOTS, `${name}.png`) });

const heading = (page: Page, name: string | RegExp) => page.getByRole("heading", { name });

/** The Calls page, with the stand-in app as the only one that uses sound. */
async function openCalls(
  app: ElectronApplication,
  controlPanel: Page,
  say: Parameters<typeof startFakeCallApp>[2]
): Promise<void> {
  await controlPanel.evaluate(() => localStorage.setItem("callLanguage", "en"));
  voiceApp = await startFakeCallApp(app, controlPanel, say);
  await controlPanel.getByRole("button", { name: "Calls", exact: true }).click();
  await expect(heading(controlPanel, "Write down a call")).toBeVisible();
}

/** The stand-in app is not one the page knows, so nothing is picked before this. */
async function startCall(controlPanel: Page): Promise<void> {
  const start = controlPanel.getByRole("button", { name: "Start", exact: true });
  const apps = controlPanel.getByRole("combobox", { name: "App the call is in" });
  await expect(apps).toHaveText("Choose an app");
  await expect(start).toBeDisabled();
  await apps.click();
  await controlPanel.getByRole("option", { name: FAKE_CALL_NAME, exact: true }).click();
  await start.click();
  await expect(heading(controlPanel, `Writing down the ${FAKE_CALL_NAME} call`)).toBeVisible();
}

const savedLines = (page: Page) =>
  page.evaluate(async () => {
    const api = (window as any).electronAPI;
    const [call] = await api.callList();
    return (await api.callGet(call.id)).lines as {
      track: string;
      startMs: number;
      endMs: number;
      text: string;
      speaker: number | null;
    }[];
  });

const savedHeading = new RegExp(`^${FAKE_CALL_NAME} call, `);

const wordsOfThem = (lines: { track: string; text: string }[]) =>
  lines
    .filter(({ track }) => track === "them")
    .map(({ text }) => text)
    .join(" ");

test("writes down both sides while the call runs, then says who said what", async ({
  electronApp,
  controlPanel,
  overlayWindow,
  userDataDir,
}) => {
  test.setTimeout(300_000);
  await overlayWindow.evaluate(() => {
    const settings = {
      useLocalWhisper: "true",
      localTranscriptionProvider: "nvidia",
      parakeetModel: "parakeet-tdt-0.6b-v3",
      preferredLanguage: "en",
      useReasoningModel: "false",
      autoPaste: "false",
      copyToClipboard: "false",
      audioFeedback: "false",
      pauseMediaOnRecord: "false",
      musicDuckingMode: "off",
    };
    for (const [key, value] of Object.entries(settings)) localStorage.setItem(key, value);
  });
  await overlayWindow.reload({ waitUntil: "load" });
  await openCalls(electronApp, controlPanel, { wav: INTERVIEW, endMs: 58_000 });
  await startCall(controlPanel);
  const text = controlPanel.getByRole("region", { name: "Text of the call so far" });

  // Live: both sides are there long before the call is over.
  await expect(text).toContainText("handwriting is slow", { timeout: 40_000 });
  await expect(text).toContainText("banana");
  await expect(controlPanel.getByRole("img", { name: "Writing down a call" })).toBeVisible();

  // What is dictated during the call is not part of it.
  const startedAt = await controlPanel.evaluate(
    async () => (await (window as any).electronAPI.callGetState()).call.startedAt
  );
  const dictationFrom = Date.now() - startedAt;
  await toggleDictation(electronApp);
  await expect(controlPanel.getByText("What you dictate stays out of the call.")).toBeVisible();
  await shoot(controlPanel, "2-live-dictating");
  await controlPanel.waitForTimeout(8000);
  await toggleDictation(electronApp);
  const dictationTo = Date.now() - startedAt;
  await expect(controlPanel.getByText("What you dictate stays out of the call.")).toBeHidden();
  await expect
    .poll(() => controlPanel.evaluate(() => (window as any).electronAPI.getTranscriptions(5)), {
      timeout: 30_000,
    })
    .toHaveLength(1);

  await expect(text).toContainText("send it anywhere", { timeout: 60_000 });
  await shoot(controlPanel, "3-live");
  await controlPanel.getByRole("button", { name: "Stop", exact: true }).click();

  // The page goes on with the saved call.
  await expect(heading(controlPanel, savedHeading)).toBeVisible();
  const tell = controlPanel.getByRole("button", { name: "Tell the voices apart" });
  await expect(tell).toBeVisible({ timeout: 30_000 });
  await shoot(controlPanel, "4-saved");

  const lines = await savedLines(controlPanel);
  const duringDictation = lines.filter(
    ({ track, startMs, endMs }) =>
      track === "you" && startMs > dictationFrom + 1000 && endMs < dictationTo - 1000
  );
  expect(duringDictation).toEqual([]);
  expect(lines.filter(({ track }) => track === "you").length).toBeGreaterThan(3);
  const theirWords = wordsOfThem(lines);
  expect(theirWords).not.toContain("banana");

  // Who said what.
  await controlPanel.getByRole("combobox", { name: "How many others were in the call?" }).click();
  await controlPanel.getByRole("option", { name: "3", exact: true }).click();
  await tell.click();
  await expect(controlPanel.getByText("Telling the voices apart.")).toBeVisible();
  await expect(controlPanel.getByLabel("Name of Speaker 3")).toBeVisible({ timeout: 120_000 });
  await controlPanel.getByLabel("Name of Speaker 1").fill("Anna");
  await controlPanel.getByLabel("Name of Speaker 1").press("Enter");
  await expect(controlPanel.getByTitle("Anna", { exact: true }).first()).toBeVisible();
  const spoken = await savedLines(controlPanel);
  expect(new Set(spoken.map(({ speaker }) => speaker)).size).toBe(4);
  // A line with two voices is split, and not one word of it changes.
  expect(wordsOfThem(spoken)).toBe(theirWords);
  await shoot(controlPanel, "5-speakers");

  // Search.
  await controlPanel.getByRole("button", { name: "All calls" }).click();
  await controlPanel.getByLabel("Search what was said").fill("SEARCHABLE");
  const found = controlPanel.getByRole("button", { name: /1 line$/ });
  await expect(found).toBeVisible();
  await shoot(controlPanel, "6-search");
  await found.click();
  await expect(controlPanel.locator("mark", { hasText: "searchable" })).toBeInViewport();

  // The sound goes, the text stays.
  const sound = path.join(userDataDir, "calls", "1");
  expect(fs.readdirSync(sound)).toEqual(["them.pcm"]);
  await controlPanel.getByRole("button", { name: "Delete the sound now" }).click();
  await controlPanel.getByRole("button", { name: "Delete the sound", exact: true }).click();
  await expect(controlPanel.getByText("The sound of the others is deleted")).toBeHidden();
  expect(fs.existsSync(sound)).toBe(false);
  await expect(controlPanel.locator("mark", { hasText: "searchable" })).toBeVisible();

  await controlPanel.getByRole("button", { name: "Delete", exact: true }).click();
  await controlPanel.getByRole("button", { name: "Delete the call" }).click();
  await expect(heading(controlPanel, "Write down a call")).toBeVisible();
  await expect(heading(controlPanel, "Saved calls")).toBeHidden();
});

test("keeps the call when the app closes in the middle, and writes the rest later", async ({
  electronApp,
  controlPanel,
  relaunchElectronApp,
}) => {
  test.setTimeout(180_000);
  await openCalls(electronApp, controlPanel, { wav: INTERVIEW, endMs: 40_000 });
  await startCall(controlPanel);
  await expect(controlPanel.getByRole("region", { name: "Text of the call so far" })).toContainText(
    "notes in lectures",
    { timeout: 40_000 }
  );
  // From here on the engine is too busy to write, and the next lines pile up.
  await electronApp.evaluate(() => {
    const calls = (globalThis as unknown as DriveGlobals).__ptE2eLive!.calls as any;
    calls.setDictation({ recording: false, processing: true });
  });
  await expect
    .poll(
      () =>
        controlPanel.evaluate(
          async () => (await (window as any).electronAPI.callGetState()).waiting
        ),
      { timeout: 30_000 }
    )
    .toBeGreaterThan(2);

  const again = (await relaunchElectronApp()).controlPanel;
  await again.getByRole("button", { name: "Calls", exact: true }).click();
  await again.getByRole("button", { name: /Not finished/ }).click();
  await expect(again.getByText("PrivateTranscribe closed during the call")).toBeVisible();
  await expect(again.getByText("notes in lectures")).toBeVisible();
  await expect(again.getByText("handwriting is slow")).toBeHidden();
  await shoot(again, "7-cut-short");
  await again.getByRole("button", { name: "Finish the text" }).click();
  await expect(again.getByText("handwriting is slow")).toBeVisible({ timeout: 30_000 });
  await expect(again.getByRole("button", { name: "Finish the text" })).toBeHidden();
});

test("ends the call when the voice app closes, and starts one from the offer", async ({
  electronApp,
  controlPanel,
}) => {
  test.setTimeout(180_000);
  await openCalls(electronApp, controlPanel, { wav: INTERVIEW, endMs: 40_000 });
  await controlPanel.getByRole("button", { name: "Home", exact: true }).click();

  await electronApp.evaluate(() => {
    const calls = (globalThis as unknown as DriveGlobals).__ptE2eLive!.calls as any;
    // Away from the real microphone watcher: the developer may be in a call.
    calls.micWatcher.off("change", calls._onMicChange);
    const meeting = { id: "example", label: "Example Meeting" };
    calls.micWatcher = { activeApps: [meeting], off() {}, setEnabled() {} };
    const listOne = calls._listApps;
    calls._listApps = async () =>
      (await listOne()).map((app: object) => ({ ...app, ...meeting, likely: true }));
    calls._isOnMic = () => true;
    calls._notify = ({ onClick }: { onClick: () => void }) => onClick();
    calls._considerOffer();
  });
  await expect(heading(controlPanel, `Writing down the ${FAKE_CALL_NAME} call`)).toBeVisible();

  // Teams and others play call sound in a way Windows does not copy per app.
  // The real switch would copy all sound on this PC, so only its message is sent.
  await expect(controlPanel.getByText("Windows does not hand over the sound")).toBeHidden();
  await electronApp.evaluate(() => {
    const calls = (globalThis as unknown as DriveGlobals).__ptE2eLive!.calls as any;
    calls._session._appAudio.emit("whole-output");
  });
  await expect(controlPanel.getByText("Windows does not hand over the sound")).toBeVisible();
  await expect(controlPanel.getByRole("region", { name: "Text of the call so far" })).toContainText(
    "notes in lectures",
    { timeout: 40_000 }
  );

  voiceApp!.close();
  voiceApp = null;
  await expect(heading(controlPanel, savedHeading)).toBeVisible();
  await expect(controlPanel.getByText("notes in lectures")).toBeVisible();
});

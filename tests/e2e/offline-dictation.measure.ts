import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { expect, test } from "./fixtures/electron-app";
import { historyTexts, recordPastes, recordingHalo, toggleDictation } from "./fixtures/app-drive";

/**
 * Does local dictation still work with no network, as the Wi-Fi-off steps on
 * privatetranscribe.com/proof promise?
 *
 * Turning off Wi-Fi would cut the whole PC off, so this blocks only the app:
 * Chromium and every Node request in the main process are sent to a proxy at
 * 127.0.0.1:9, where nothing listens. Loopback stays open, since local Whisper
 * runs as its own server on 127.0.0.1. The spec first proves the block holds,
 * then dictates once per engine and saves pictures of the Control Panel.
 *
 *   npx playwright test --config playwright-measure.config.ts tests/e2e/offline-dictation.measure.ts
 *
 * Pictures land in test-results/offline-dictation. See local-only-network.md.
 */

const FIXTURE = path.resolve(__dirname, "..", "fixtures", "dictation", "banana.wav");
const MODEL_CACHE = path.join(os.homedir(), ".cache", "PrivateTranscribe");
const PARAKEET_MODEL = "parakeet-tdt-0.6b-v3";
const WHISPER_MODEL = "base";
const OUT_DIR = path.resolve(__dirname, "..", "..", "test-results", "offline-dictation");
const DEAD_PROXY = "http://127.0.0.1:9";
const RECORD_MS = 8000;
// Long enough for the Dashboard's GPU engine check to have tried and failed.
const SETTLE_MS = 10_000;

test.use({
  fakeAudioCaptureFile: FIXTURE,
  appArgs: [`--proxy-server=${DEAD_PROXY}`],
  appEnv: {
    WHISPER_FORCE_CPU: "true",
    PT_LOG_LEVEL: "debug",
    // Node 24 in Electron honours these for fetch and http(s) only with this flag.
    NODE_USE_ENV_PROXY: "1",
    HTTP_PROXY: DEAD_PROXY,
    HTTPS_PROXY: DEAD_PROXY,
    ALL_PROXY: DEAD_PROXY,
    NO_PROXY: "localhost,127.0.0.1,::1",
  },
});

test.describe.configure({ mode: "serial" });

function readAppLog(userDataDir: string): string {
  const logsDir = path.join(userDataDir, "logs");
  if (!fs.existsSync(logsDir)) return "";
  return fs
    .readdirSync(logsDir)
    .filter((name) => name.endsWith(".log"))
    .map((name) => fs.readFileSync(path.join(logsDir, name), "utf8"))
    .join("\n");
}

/** Both ways the main process reaches out must fail before a result counts. */
async function expectNetworkBlocked(app: ElectronApplication): Promise<void> {
  const outcome = await app.evaluate(async ({ net }) => {
    const attempt = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
        return "reached";
      } catch (error) {
        return `failed: ${(error as Error).message}`;
      }
    };
    return {
      chromium: await attempt(() => net.fetch("https://example.com/")),
      node: await attempt(() =>
        fetch("https://example.com/", { signal: AbortSignal.timeout(8000) })
      ),
    };
  });
  console.log("[offline] network block:", outcome);
  expect(outcome.chromium).toMatch(/^failed/);
  expect(outcome.node).toMatch(/^failed/);
}

async function configure(overlay: Page, provider: "whisper" | "nvidia"): Promise<void> {
  await overlay.evaluate(
    async ({ provider, whisperModel, parakeetModel }) => {
      const settings: Record<string, string> = {
        useLocalWhisper: "true",
        localTranscriptionProvider: provider,
        whisperModel,
        parakeetModel,
        whisperForceCpu: "true",
        preferredLanguage: "en",
        allowOpenAIFallback: "false",
        useReasoningModel: "false",
        autoPaste: "false",
        copyToClipboard: "false",
        audioFeedback: "false",
        successConfirmation: "false",
        pauseMediaOnRecord: "false",
        musicDuckingMode: "off",
      };
      for (const [key, value] of Object.entries(settings)) localStorage.setItem(key, value);
      await (window as any).electronAPI.setWhisperForceCpu(true);
    },
    { provider, whisperModel: WHISPER_MODEL, parakeetModel: PARAKEET_MODEL }
  );
  await overlay.reload({ waitUntil: "load" });
}

async function dictateOnce(app: ElectronApplication, overlay: Page, controlPanel: Page) {
  const halo = recordingHalo(overlay);
  await toggleDictation(app);
  await expect(halo).toHaveCount(1, { timeout: 30_000 });
  await overlay.waitForTimeout(RECORD_MS);
  await toggleDictation(app);
  await expect(halo).toHaveCount(0, { timeout: 60_000 });
  await expect
    .poll(async () => (await historyTexts(controlPanel)).length, { timeout: 90_000 })
    .toBe(1);
  return (await historyTexts(controlPanel))[0];
}

async function shoot(controlPanel: Page, name: string): Promise<void> {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  await controlPanel.screenshot({ path: path.join(OUT_DIR, `${name}.png`) });
}

for (const engine of [
  { name: "Whisper", provider: "whisper" as const, called: "transcribe-local-whisper called" },
  { name: "Parakeet", provider: "nvidia" as const, called: "transcribe-local-parakeet called" },
]) {
  test(`${engine.name} dictation works with the network blocked`, async ({
    electronApp,
    overlayWindow,
    controlPanel,
    userDataDir,
  }) => {
    test.setTimeout(240_000);
    expect(
      fs.existsSync(
        engine.provider === "whisper"
          ? path.join(MODEL_CACHE, "whisper-models", `ggml-${WHISPER_MODEL}.bin`)
          : path.join(MODEL_CACHE, "parakeet-models", PARAKEET_MODEL, "encoder.int8.onnx")
      )
    ).toBe(true);

    await expectNetworkBlocked(electronApp);
    await recordPastes(electronApp);
    await configure(overlayWindow, engine.provider);
    await overlayWindow.waitForTimeout(SETTLE_MS);

    // The Dashboard's GPU engine check tried and failed, and the page still shows.
    await controlPanel.getByRole("button", { name: "Home", exact: true }).click();
    await expect(controlPanel.getByRole("heading", { name: "Dashboard" })).toBeVisible();
    expect(readAppLog(userDataDir)).toContain("latest-cuda manifest lookup failed");
    await shoot(controlPanel, `${engine.provider}-dashboard`);

    const text = await dictateOnce(electronApp, overlayWindow, controlPanel);
    expect(text.toLowerCase()).toContain("banana");
    const log = readAppLog(userDataDir);
    expect(log).toContain(engine.called);
    if (engine.provider === "nvidia") {
      expect(log).not.toContain("retrying the same audio with local Whisper");
    }
    console.log(`[offline] ${engine.name}: "${text}"`);

    await controlPanel.getByRole("button", { name: "Dictation", exact: true }).click();
    await controlPanel.waitForTimeout(1500);
    await shoot(controlPanel, `${engine.provider}-dictation-page`);
    await controlPanel.getByRole("button", { name: "History", exact: true }).click();
    await controlPanel.waitForTimeout(1000);
    await shoot(controlPanel, `${engine.provider}-history`);
  });
}

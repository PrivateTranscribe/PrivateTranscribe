import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { expect, test } from "./fixtures/electron-app";
import {
  catchInstance,
  installAppRequire,
  readPastes,
  recordPastes,
  recordingHalo,
  toggleDictation,
} from "./fixtures/app-drive";
import {
  closePasteTarget,
  focusPasteTarget,
  openPasteTarget,
  readPasteTarget,
} from "./fixtures/paste-target";

/**
 * The speed benchmark behind issue #148: where a dictation's time goes, from
 * key release to paste, in the real app with the real engine.
 *
 * Not part of the e2e suite. scripts/benchmark-dictation-stages.js runs it once
 * per clip through playwright-bench.config.ts and prints the table; the
 * settings come from PT_BENCH_* variables it sets.
 *
 * The fake microphone plays the clip once per dictation: "%noloop" makes
 * Chromium play it once and then silence, and a device-change event before each
 * run makes the app open a fresh stream, which starts the file from the top.
 *
 * Pastes go to the recorder, never to the desktop, so the paste helper does not
 * run here and its stages come back empty. PT_BENCH_REAL_PASTE=1 instead pastes
 * for real into a window the app opens itself (fixtures/paste-target.ts). That
 * takes the foreground and the clipboard for a moment: only while nobody is
 * using the PC.
 */

const env = process.env;
const MODE = env.PT_BENCH_MODE || "dictation";
const CLIP = env.PT_BENCH_CLIP || "";
const RUNS = Number(env.PT_BENCH_RUNS || 10);
const MODEL = env.PT_BENCH_MODEL || "large";
const USE_CPU = env.PT_BENCH_CPU === "1";
const LANGUAGE = env.PT_BENCH_LANGUAGE || "auto";
const OUT = env.PT_BENCH_OUT || path.join(os.tmpdir(), "pt-stage-bench.json");
// Another program may use the GPU up to this much SM load before a run waits.
const GPU_BUSY_PERCENT = Number(env.PT_BENCH_GPU_BUSY || 10);
const CPU_BUSY_PERCENT = Number(env.PT_BENCH_CPU_BUSY || 25);
const MAX_WAIT_MS = Number(env.PT_BENCH_MAX_WAIT_MS || 20 * 60_000);
const MAX_DISCARDS = 10;
const REAL_PASTE = env.PT_BENCH_REAL_PASTE === "1";
// Pasted text only, for a build without the stage timings: it shows that adding
// them changed nothing a user gets.
const TEXT_ONLY = env.PT_BENCH_TEXT_ONLY === "1";

type StageLine = Record<string, number | string | null>;

type GpuSample = { otherMaxSm: number; otherBusy: string[]; totalMaxSm: number };

function clipSeconds(file: string): number {
  const wav = fs.readFileSync(file);
  const dataAt = wav.indexOf(Buffer.from("data"), 12);
  const byteRate = wav.readUInt32LE(28);
  return wav.readUInt32LE(dataAt + 4) / byteRate;
}

/**
 * Per-process GPU load from `nvidia-smi pmon` while `fn` runs. Our own engine
 * is left out by pid; everything else counts as another program.
 */
async function sampleGpuDuring<T>(
  ownPids: () => number[],
  fn: () => Promise<T>
): Promise<{ result: T; gpu: GpuSample }> {
  const rows: Array<{ pid: number; sm: number; name: string }> = [];
  let proc: ChildProcess | null = null;
  try {
    proc = spawn("nvidia-smi", ["pmon", "-s", "u", "-d", "1"], { windowsHide: true });
    let buffer = "";
    proc.stdout?.on("data", (data) => {
      buffer += data.toString();
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("#")) continue;
        const parts = line.trim().split(/\s+/);
        if (parts.length < 4) continue;
        const sm = Number(parts[3]);
        rows.push({ pid: Number(parts[1]), sm: Number.isFinite(sm) ? sm : 0, name: parts.at(-1)! });
      }
    });
  } catch {
    proc = null;
  }
  // pmon prints its first sample about a second after it starts.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const result = await fn();
  await new Promise((resolve) => setTimeout(resolve, 1100));
  proc?.kill();
  const own = new Set(ownPids());
  const others = rows.filter((row) => !own.has(row.pid));
  const busy = others.filter((row) => row.sm > GPU_BUSY_PERCENT);
  return {
    result,
    gpu: {
      otherMaxSm: Math.max(0, ...others.map((row) => row.sm)),
      otherBusy: [...new Set(busy.map((row) => `${row.name}:${row.pid}`))],
      totalMaxSm: Math.max(0, ...rows.map((row) => row.sm)),
    },
  };
}

/** Whole-machine CPU load in percent over `ms`. */
async function cpuLoad(ms: number): Promise<number> {
  const snap = () =>
    os.cpus().reduce(
      (acc, cpu) => {
        const total = Object.values(cpu.times).reduce((sum, value) => sum + value, 0);
        return { idle: acc.idle + cpu.times.idle, total: acc.total + total };
      },
      { idle: 0, total: 0 }
    );
  const a = snap();
  await new Promise((resolve) => setTimeout(resolve, ms));
  const b = snap();
  const total = b.total - a.total;
  return total > 0 ? Math.round((1 - (b.idle - a.idle) / total) * 100) : 0;
}

/** Keep every "Dictation stage timings" line the overlay sends, meta whole. */
async function tapStageLines(app: ElectronApplication): Promise<void> {
  await installAppRequire(app);
  await app.evaluate(() => {
    const g = globalThis as unknown as {
      __ptE2eRequire: (p: string) => any;
      __ptBenchStages?: unknown[];
    };
    if (g.__ptBenchStages) return;
    g.__ptBenchStages = [];
    const logger = g.__ptE2eRequire("src/helpers/debugLogger.js");
    const original = logger.logEntry.bind(logger);
    logger.logEntry = (entry: { message?: string; meta?: unknown }) => {
      if (entry?.message === "Dictation stage timings") g.__ptBenchStages!.push(entry.meta);
      return original(entry);
    };
  });
}

const readStageLines = (app: ElectronApplication) =>
  app.evaluate(
    () => (globalThis as unknown as { __ptBenchStages?: StageLine[] }).__ptBenchStages ?? []
  );

const inferenceCount = async (page: Page) => {
  const diagnostics = await page.evaluate(() =>
    (window as unknown as { electronAPI: any }).electronAPI.getAudioDiagnostics()
  );
  return (diagnostics?.recentInferenceRequests ?? []).length as number;
};

async function configure(overlay: Page): Promise<void> {
  await overlay.evaluate(
    ({ model, useCpu, language }) => {
      const settings: Record<string, string> = {
        useLocalWhisper: "true",
        whisperModel: model,
        localTranscriptionProvider: "whisper",
        useReasoningModel: "false",
        whisperForceCpu: useCpu ? "true" : "false",
        preferredLanguage: language,
        spokenLanguages: JSON.stringify(["en", "da"]),
        autoPaste: "true",
        copyToClipboard: "false",
        enableCorrectionLearning: "false",
        enablePhraseCorrectionLearning: "false",
        actionEngineEnabled: "false",
        audioFeedback: "false",
        successConfirmation: "false",
        customDictionary: "[]",
      };
      for (const [key, value] of Object.entries(settings)) localStorage.setItem(key, value);
    },
    { model: MODEL, useCpu: USE_CPU, language: LANGUAGE }
  );
  await overlay.evaluate(
    (useCpu) => (window as unknown as { electronAPI: any }).electronAPI.setWhisperForceCpu(useCpu),
    USE_CPU
  );
  await overlay.reload({ waitUntil: "domcontentloaded" });
  await expect(overlay.getByRole("button", { name: "Dictation overlay" })).toBeVisible();
}

test.describe("dictation stages", () => {
  test.skip(MODE !== "dictation" || !CLIP, "run through scripts/benchmark-dictation-stages.js");
  test.use({
    fakeAudioCaptureFile: CLIP ? `${CLIP}%noloop` : "",
    seedRealWhisperModels: [MODEL],
    seedCudaEngine: !USE_CPU,
    appEnv: { PT_LOG_LEVEL: "debug" },
    // The real-paste target window has to be visible and able to take focus.
    revealNewWindows: REAL_PASTE,
  });

  test("times every stage from key release to paste", async ({ electronApp, overlayWindow }) => {
    test.setTimeout(MAX_WAIT_MS + (RUNS + 1) * 120_000);
    const seconds = clipSeconds(CLIP);
    await tapStageLines(electronApp);
    if (REAL_PASTE) await openPasteTarget(electronApp);
    else await recordPastes(electronApp);
    try {
      await measureClip(electronApp, overlayWindow, seconds);
    } finally {
      if (REAL_PASTE) await closePasteTarget(electronApp);
    }
  });
});

/** When the text arrived, in epoch ms, and the text; null when nothing came. */
async function waitForDelivery(
  app: ElectronApplication,
  pastesBefore: number
): Promise<{ at: number; text: string } | null> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (REAL_PASTE) {
      const target = await readPasteTarget(app);
      if (target.refused > 0) throw new Error("the paste target lost the focus; stopping");
      if (target.inputAt !== null) {
        // The field fires input as Ctrl+V lands; give the rest a moment.
        await new Promise((resolve) => setTimeout(resolve, 300));
        return { at: target.inputAt, text: (await readPasteTarget(app)).text };
      }
    } else {
      const pastes = await readPastes(app);
      if (pastes.length > pastesBefore) return { at: Date.now(), text: pastes.at(-1)!.text };
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return null;
}

async function measureClip(
  electronApp: ElectronApplication,
  overlayWindow: Page,
  seconds: number
): Promise<void> {
  await catchInstance(electronApp, {
    key: "whisperServer",
    modulePath: "src/helpers/whisperServer.js",
    method: "transcribe",
  });
  await configure(overlayWindow);
  const electronVersion = await electronApp.evaluate(() => process.versions.electron);
  let enginePid: number | null = null;
  const ownEnginePids = () => (enginePid ? [enginePid] : []);

  const halo = recordingHalo(overlayWindow);
  const rows: Record<string, unknown>[] = [];
  let discards = 0;
  let waitedMs = 0;

  for (let run = 0; rows.length < RUNS + 1; run += 1) {
    // Wait while another program holds the GPU or the CPU.
    const before = await sampleGpuDuring(ownEnginePids, async () => cpuLoad(1000));
    const cpuBefore = before.result;
    if ((!USE_CPU && before.gpu.otherMaxSm > GPU_BUSY_PERCENT) || cpuBefore > CPU_BUSY_PERCENT) {
      if (waitedMs > MAX_WAIT_MS) {
        throw new Error(
          `machine stayed busy for ${Math.round(waitedMs / 60000)} min: GPU ${before.gpu.otherBusy.join(", ") || "-"}, CPU ${cpuBefore} %`
        );
      }
      console.log(
        `busy, waiting: GPU ${before.gpu.otherBusy.join(", ") || "-"} (${before.gpu.otherMaxSm} %), CPU ${cpuBefore} %`
      );
      await overlayWindow.waitForTimeout(10_000);
      waitedMs += 12_000;
      continue;
    }

    // A fresh microphone stream plays the clip from the top.
    await overlayWindow.evaluate(() =>
      navigator.mediaDevices.dispatchEvent(new Event("devicechange"))
    );
    await overlayWindow.waitForTimeout(300);
    if (REAL_PASTE) await focusPasteTarget(electronApp);
    const pastesBefore = REAL_PASTE ? 0 : (await readPastes(electronApp)).length;
    const linesBefore = (await readStageLines(electronApp)).length;
    const requestsBefore = await inferenceCount(overlayWindow);

    const measured = await sampleGpuDuring(ownEnginePids, async () => {
      const cpuTimesBefore = os.cpus();
      await toggleDictation(electronApp);
      await expect(halo).toHaveCount(1, { timeout: 30_000 });
      await overlayWindow.waitForTimeout(Math.round(seconds * 1000) + 200);
      const releasedAt = Date.now();
      await toggleDictation(electronApp);
      const delivered = await waitForDelivery(electronApp, pastesBefore);
      const cpuTimesAfter = os.cpus();
      let idle = 0;
      let total = 0;
      cpuTimesAfter.forEach((cpu, index) => {
        const was = cpuTimesBefore[index].times;
        const all = Object.values(cpu.times).reduce((sum, value) => sum + value, 0);
        const allWas = Object.values(was).reduce((sum, value) => sum + value, 0);
        idle += cpu.times.idle - was.idle;
        total += all - allWas;
      });
      return {
        wallMs: delivered ? Math.round(delivered.at - releasedAt) : null,
        text: delivered?.text ?? null,
        cpuDuring: total > 0 ? Math.round((1 - idle / total) * 100) : null,
      };
    });

    const live = await electronApp.evaluate(
      () => (globalThis as any).__ptE2eLive?.whisperServer?.process?.pid ?? null
    );
    enginePid = live || enginePid;
    if (!TEXT_ONLY) {
      await expect
        .poll(async () => (await readStageLines(electronApp)).length, { timeout: 10_000 })
        .toBeGreaterThan(linesBefore);
    }
    const stage = TEXT_ONLY ? {} : (await readStageLines(electronApp)).at(-1)!;
    const requests = (await inferenceCount(overlayWindow)) - requestsBefore;

    if (measured.result.wallMs === null || measured.result.text === null) {
      throw new Error(`run ${run}: nothing was pasted within 90 s`);
    }
    // Another program used the GPU while this run was going: throw it away.
    if (!USE_CPU && measured.gpu.otherMaxSm > GPU_BUSY_PERCENT) {
      discards += 1;
      console.log(`run ${run} discarded: GPU used by ${measured.gpu.otherBusy.join(", ")}`);
      if (discards > MAX_DISCARDS) throw new Error("too many disturbed runs");
      continue;
    }

    const row = {
      warmup: rows.length === 0,
      wallMs: measured.result.wallMs,
      inferenceRequests: requests,
      cpuBefore,
      cpuDuring: measured.result.cpuDuring,
      gpuOtherMaxSm: measured.gpu.otherMaxSm,
      gpuTotalMaxSm: measured.gpu.totalMaxSm,
      text: measured.result.text,
      ...stage,
    };
    if (!USE_CPU && !TEXT_ONLY) {
      expect(row.computeMode, "the dictation did not run on the GPU engine").toBe("cuda");
    }
    if (!TEXT_ONLY) expect(row.model).toBe(MODEL);
    rows.push(row);
    console.log(
      `${row.warmup ? "warm-up" : `run ${rows.length - 1}/${RUNS}`}: total ${row.totalMs} ms, wall ${row.wallMs} ms, engine ${row.engineRequestMs} ms, requests ${requests}`
    );
    await overlayWindow.waitForTimeout(1500);
  }

  fs.writeFileSync(
    OUT,
    JSON.stringify(
      {
        clip: path.basename(CLIP),
        clipSeconds: Number(seconds.toFixed(2)),
        electronVersion,
        model: MODEL,
        engine: USE_CPU ? "cpu" : "cuda",
        language: LANGUAGE,
        realPaste: REAL_PASTE,
        discards,
        rows,
      },
      null,
      2
    )
  );
}

test.describe("launch until the dictation key answers", () => {
  test.skip(MODE !== "launch", "run through scripts/benchmark-dictation-stages.js");
  test.use({
    // A key no keyboard here has, and only the key listener: no global
    // shortcut is registered, and Read Aloud has no model so its key stays off.
    useThrowawayHome: true,
    appEnv: {
      PT_LOG_LEVEL: "debug",
      DICTATION_KEY: "F20",
      PRIVATETRANSCRIBE_DIAG_DISABLE_WINDOWS_KEY_LISTENER: "0",
    },
  });

  test("times hotkey registration and the key listener", async ({ electronApp, userDataDir }) => {
    await installAppRequire(electronApp);
    const read = () =>
      electronApp.evaluate(() =>
        (globalThis as any).__ptE2eRequire("src/helpers/launchTiming.js").getLaunchStages()
      );
    await expect
      .poll(async () => (await read()).keyListenerReady, { timeout: 20_000 })
      .toBeTruthy();
    // The listener must be watching F20 and nothing else.
    const logDir = path.join(userDataDir, "logs");
    const log = fs
      .readdirSync(logDir)
      .map((name) => fs.readFileSync(path.join(logDir, name), "utf8"))
      .join(" ");
    expect(log).toMatch(/Starting Windows key listener[\s\S]{0,80}"hotkey": "F20"/);
    expect(log).not.toContain("[AgentMode] Starting key listener");
    const stages = await read();
    const existing = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, "utf8")) : [];
    existing.push(stages);
    fs.writeFileSync(OUT, JSON.stringify(existing, null, 2));
    console.log(`launch: ${JSON.stringify(stages)}`);
  });
});

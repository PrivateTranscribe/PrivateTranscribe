import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { expect, test } from "./fixtures/electron-app";
import {
  catchInstance,
  installAppRequire,
  recordingHalo,
  toggleDictation,
} from "./fixtures/app-drive";
import {
  armPasteTarget,
  awaitPasteTarget,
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
// A run starts once the whole machine's CPU load stayed at or under this for
// QUIET_SECONDS.
const CPU_BUSY_PERCENT = Number(env.PT_BENCH_CPU_BUSY || 25);
// A run is thrown away when other programs used more CPU than this between key
// release and paste.
const CPU_DISTURBED_PERCENT = Number(env.PT_BENCH_CPU_DISTURBED || CPU_BUSY_PERCENT);
const QUIET_SECONDS = 3;
// One wait for a quiet machine gives up after this long instead of measuring.
const MAX_WAIT_MS = Number(env.PT_BENCH_MAX_WAIT_MS || 20 * 60_000);
const MAX_DISCARDS = 10;
const REAL_PASTE = env.PT_BENCH_REAL_PASTE === "1";
// Pasted text only, for a build without the stage timings: it shows that adding
// them changed nothing a user gets.
const TEXT_ONLY = env.PT_BENCH_TEXT_ONLY === "1";
// "debug" writes the stage line; "info", the app's default, times the whole
// dictation only, which shows what debug logging itself costs.
const LOG_LEVEL = env.PT_BENCH_LOG_LEVEL || "debug";
const STAGE_LINES = LOG_LEVEL === "debug" && !TEXT_ONLY;
// The text every measured run must paste, pinned from an earlier clean run.
const EXPECT_TEXT = env.PT_BENCH_EXPECT_TEXT || "";

const execFileAsync = promisify(execFile);

type StageLine = Record<string, number | string | null>;

type GpuSample = { otherMaxSm: number; otherBusy: string[]; totalMaxSm: number };

function clipSeconds(file: string): number {
  const wav = fs.readFileSync(file);
  const dataAt = wav.indexOf(Buffer.from("data"), 12);
  const byteRate = wav.readUInt32LE(28);
  return wav.readUInt32LE(dataAt + 4) / byteRate;
}

/**
 * Per-process GPU load from `nvidia-smi pmon` while `fn` runs. The app under
 * test is left out by pid, its own GPU process and engine included; everything
 * else counts as another program.
 */
async function sampleGpuDuring<T>(
  ownPids: () => Promise<Set<number>>,
  fn: () => Promise<T>
): Promise<{ result: T; gpu: GpuSample }> {
  const rows: Array<{ pid: number; sm: number; name: string }> = [];
  let proc: ChildProcess | null = null;
  try {
    proc = spawn("nvidia-smi", ["pmon", "-s", "u", "-d", "1"], { windowsHide: true });
    // No NVIDIA driver: no samples, and the run is not gated on the GPU.
    proc.on("error", () => {});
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
  const own = await ownPids();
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

/** The highest whole-machine CPU load over QUIET_SECONDS one-second samples. */
async function quietCpu(): Promise<number> {
  let highest = 0;
  for (let second = 0; second < QUIET_SECONDS; second += 1) {
    highest = Math.max(highest, await cpuLoad(1000));
  }
  return highest;
}

type ProcessCpu = Map<number, { parent: number; name: string; cpuMs: number }>;

/**
 * CPU time so far of every process on the machine, from one CIM query, and
 * when it was read: the middle of the half second the query takes. It runs
 * without blocking, so it can go while the app records.
 */
async function processCpu(): Promise<{ processes: ProcessCpu; at: number; doneAt: number }> {
  const processes: ProcessCpu = new Map();
  const startedAt = Date.now();
  if (process.platform !== "win32") return { processes, at: startedAt, doneAt: startedAt };
  const { stdout } = await execFileAsync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId),$([uint64]$_.KernelModeTime + [uint64]$_.UserModeTime),$($_.Name)" }',
    ],
    { encoding: "utf8", windowsHide: true, timeout: 30_000 }
  );
  for (const line of stdout.split(/\r?\n/)) {
    const [pid, parent, time, ...name] = line.split(",");
    // Process 0 is the idle process: its time is idle time.
    if (!Number(pid)) continue;
    // Kernel and user time come in 100 ns units.
    processes.set(Number(pid), {
      parent: Number(parent),
      name: name.join(","),
      cpuMs: Number(time) / 1e4,
    });
  }
  const doneAt = Date.now();
  return { processes, at: Math.round((startedAt + doneAt) / 2), doneAt };
}

/**
 * The processes that are ours: the app under test, this test worker, everything
 * they started, and the node and cmd processes that run the worker.
 */
function ownProcesses(snapshots: ProcessCpu[], appPid: number): Set<number> {
  const after = snapshots.at(-1)!;
  const children = new Map<number, Set<number>>();
  for (const snapshot of snapshots) {
    for (const [pid, info] of snapshot) {
      const list = children.get(info.parent) ?? new Set<number>();
      list.add(pid);
      children.set(info.parent, list);
    }
  }
  const queue = [appPid, process.pid];
  for (let pid = after.get(process.pid)?.parent; pid;) {
    const info = after.get(pid);
    if (!info || !/^(node|cmd)\.exe$/i.test(info.name)) break;
    queue.push(pid);
    pid = info.parent;
  }
  const own = new Set<number>();
  while (queue.length) {
    const pid = queue.pop()!;
    if (own.has(pid)) continue;
    own.add(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return own;
}

/**
 * How much CPU other programs used between two snapshots, in percent of the
 * whole machine. A process that started in between counts with all its time.
 */
function otherCpu(
  before: ProcessCpu,
  after: ProcessCpu,
  appPid: number,
  wallMs: number
): { percent: number; top: string[] } {
  const own = ownProcesses([before, after], appPid);
  const byName = new Map<string, number>();
  let used = 0;
  for (const [pid, info] of after) {
    if (own.has(pid)) continue;
    const was = before.get(pid);
    const delta = info.cpuMs - (was && was.name === info.name ? was.cpuMs : 0);
    if (delta <= 0) continue;
    used += delta;
    byName.set(info.name, (byName.get(info.name) ?? 0) + delta);
  }
  const share = (ms: number) => Math.round((ms / (wallMs * os.cpus().length)) * 100);
  return {
    percent: share(used),
    top: [...byName]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([name, ms]) => `${name} ${share(ms)} %`),
  };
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

// The engine keeps only its last 20 requests, so the list is emptied before
// each run rather than counted from a start.
const clearInferenceRequests = (app: ElectronApplication) =>
  app.evaluate(() => {
    const server = (globalThis as any).__ptE2eLive?.whisperServer;
    if (server?.recentInferenceRequests) server.recentInferenceRequests.length = 0;
  });

/** The requests the engine got since the last clear, with the language sent. */
const readInferenceRequests = async (page: Page) => {
  const diagnostics = await page.evaluate(() =>
    (window as unknown as { electronAPI: any }).electronAPI.getAudioDiagnostics()
  );
  return (diagnostics?.recentInferenceRequests ?? []) as Array<{ language: string | null }>;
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
    appEnv: { PT_LOG_LEVEL: LOG_LEVEL },
    // The real-paste target window has to be visible and able to take focus.
    revealNewWindows: REAL_PASTE,
    // A trace takes screenshots and DOM snapshots while the app is timed.
    tracing: false,
  });

  test("times every stage from key release to paste", async ({ electronApp, overlayWindow }) => {
    // Every wait and every run has its own limit; this only backs them up.
    test.setTimeout((RUNS + 1 + MAX_DISCARDS) * (MAX_WAIT_MS + 150_000));
    const seconds = clipSeconds(CLIP);
    await tapStageLines(electronApp);
    if (REAL_PASTE) await openPasteTarget(electronApp);
    else await recordBenchPastes(electronApp);
    try {
      await measureClip(electronApp, overlayWindow, seconds);
    } finally {
      if (REAL_PASTE) await closePasteTarget(electronApp);
    }
  });
});

/**
 * Stand in for the paste helper: keep each pasted text with the time main got
 * it, and stub the clipboard so no fixture text reaches the real one. A run
 * arms one promise before it starts and awaits it once, so nothing polls the
 * app while it is being timed.
 */
async function recordBenchPastes(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ ipcMain }) => {
    const g = globalThis as any;
    ipcMain.removeHandler("paste-text");
    ipcMain.handle("paste-text", async (_event, text: string) => {
      const at = Date.now();
      g.__ptBenchResolve?.({ at, text });
      g.__ptBenchResolve = null;
      return { delivered: true, method: "e2e-recorder" };
    });
    ipcMain.removeHandler("write-clipboard");
    ipcMain.handle("write-clipboard", async () => true);
    ipcMain.removeHandler("read-clipboard");
    ipcMain.handle("read-clipboard", async () => "");
  });
}

const armDelivery = (app: ElectronApplication) =>
  app.evaluate(() => {
    const g = globalThis as any;
    g.__ptBenchNext = new Promise((resolve) => {
      g.__ptBenchResolve = resolve;
      setTimeout(() => resolve(null), 90_000);
    });
  });

/** When the text arrived, in epoch ms, and the text; null when nothing came. */
async function waitForDelivery(
  app: ElectronApplication
): Promise<{ at: number; text: string } | null> {
  if (!REAL_PASTE) {
    return app.evaluate(() => (globalThis as any).__ptBenchNext);
  }
  const landed = await awaitPasteTarget(app);
  if (!landed) return null;
  if (landed.refused) throw new Error("the paste target lost the focus; stopping");
  // The field fires input as Ctrl+V lands; give the rest of the text a moment.
  await new Promise((resolve) => setTimeout(resolve, 300));
  return { at: landed.at!, text: (await readPasteTarget(app)).text };
}

const textHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);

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

  const halo = recordingHalo(overlayWindow);
  const appPid = electronApp.process().pid!;
  const ownGpuPids = async () => ownProcesses([(await processCpu()).processes], appPid);
  const rows: Record<string, unknown>[] = [];
  const discardedRows: Record<string, unknown>[] = [];
  let waitingSince: number | null = null;

  // Rows collected so far are written even when a wait, a disturbed run or a
  // changed text stops the clip.
  try {
    for (let run = 0; rows.length < RUNS + 1; run += 1) {
      // Wait until neither another program's GPU use nor the CPU load is high.
      const before = await sampleGpuDuring(ownGpuPids, quietCpu);
      const cpuBefore = before.result;
      if ((!USE_CPU && before.gpu.otherMaxSm > GPU_BUSY_PERCENT) || cpuBefore > CPU_BUSY_PERCENT) {
        waitingSince ??= Date.now();
        const waited = Date.now() - waitingSince;
        const why = `GPU ${before.gpu.otherBusy.join(", ") || "-"} (${before.gpu.otherMaxSm} %), CPU ${cpuBefore} %`;
        if (waited > MAX_WAIT_MS) {
          throw new Error(
            `stopped without measuring: the machine stayed busy for ${Math.round(waited / 60_000)} min (${why})`
          );
        }
        console.log(`busy, waiting: ${why}`);
        await overlayWindow.waitForTimeout(10_000);
        continue;
      }
      waitingSince = null;

      // A fresh microphone stream plays the clip from the top.
      await overlayWindow.evaluate(() =>
        navigator.mediaDevices.dispatchEvent(new Event("devicechange"))
      );
      await overlayWindow.waitForTimeout(300);
      if (REAL_PASTE) {
        await focusPasteTarget(electronApp);
        await armPasteTarget(electronApp);
      } else {
        await armDelivery(electronApp);
      }
      const linesBefore = STAGE_LINES ? (await readStageLines(electronApp)).length : 0;
      await clearInferenceRequests(electronApp);

      const measured = await sampleGpuDuring(ownGpuPids, async () => {
        await toggleDictation(electronApp);
        await expect(halo).toHaveCount(1, { timeout: 30_000 });
        // The CPU readings start at key release rather than at the start of
        // the recording, so a short burst before the paste is not averaged away.
        // The process snapshot takes about half a second, so it starts a second
        // before release; a run whose snapshot ran past the release is thrown
        // away, since the snapshot itself then loaded the timed stretch.
        const recordMs = Math.round(seconds * 1000) + 200;
        await overlayWindow.waitForTimeout(Math.max(0, recordMs - 1000));
        const processesBefore = processCpu();
        await overlayWindow.waitForTimeout(Math.min(1000, recordMs));
        const releasedAt = Date.now();
        const cpuTimesBefore = os.cpus();
        await toggleDictation(electronApp);
        const delivered = await waitForDelivery(electronApp);
        const cpuTimesAfter = os.cpus();
        const snapshotBefore = await processesBefore;
        let idle = 0;
        let total = 0;
        cpuTimesAfter.forEach((cpu, index) => {
          const was = cpuTimesBefore[index].times;
          const all = Object.values(cpu.times).reduce((sum, value) => sum + value, 0);
          const allWas = Object.values(was).reduce((sum, value) => sum + value, 0);
          idle += cpu.times.idle - was.idle;
          total += all - allWas;
        });
        const after = await processCpu();
        const others = otherCpu(
          snapshotBefore.processes,
          after.processes,
          appPid,
          after.at - snapshotBefore.at
        );
        return {
          wallMs: delivered ? Math.round(delivered.at - releasedAt) : null,
          text: delivered?.text ?? null,
          cpuDuring: total > 0 ? Math.round((1 - idle / total) * 100) : null,
          cpuOther: others.percent,
          cpuOtherTop: others.top,
          snapshotLateMs: Math.max(0, snapshotBefore.doneAt - releasedAt),
        };
      });

      if (STAGE_LINES) {
        await expect
          .poll(async () => (await readStageLines(electronApp)).length, { timeout: 10_000 })
          .toBeGreaterThan(linesBefore);
      }
      const stage = STAGE_LINES ? (await readStageLines(electronApp)).at(-1)! : {};
      const requests = await readInferenceRequests(overlayWindow);
      const backend = await electronApp.evaluate(
        () => (globalThis as any).__ptE2eLive?.whisperServer?.observedBackend ?? null
      );

      if (measured.result.wallMs === null || measured.result.text === null) {
        throw new Error(`run ${run}: nothing was pasted within 90 s`);
      }

      const row = {
        warmup: rows.length === 0,
        logLevel: LOG_LEVEL,
        language: LANGUAGE,
        languageMode: LANGUAGE === "auto" ? "auto" : "set",
        // No language on the wire means whisper.cpp detects it.
        wireLanguages: [...new Set(requests.map((request) => request.language || "auto"))],
        model: MODEL,
        backend,
        wallMs: measured.result.wallMs,
        inferenceRequests: requests.length,
        cpuBefore,
        cpuDuring: measured.result.cpuDuring,
        cpuOther: measured.result.cpuOther,
        gpuOtherMaxSm: measured.gpu.otherMaxSm,
        gpuTotalMaxSm: measured.gpu.totalMaxSm,
        text: measured.result.text,
        textHash: textHash(measured.result.text),
        ...stage,
      } as Record<string, any>;

      // Another program used the GPU or the CPU while this run went, or the
      // snapshot ran into it: keep the row aside and run again.
      const disturbedBy = [
        !USE_CPU && measured.gpu.otherMaxSm > GPU_BUSY_PERCENT
          ? `GPU ${measured.gpu.otherBusy.join(", ")} (${measured.gpu.otherMaxSm} %)`
          : null,
        measured.result.cpuOther > CPU_DISTURBED_PERCENT
          ? `CPU ${measured.result.cpuOther} % (${measured.result.cpuOtherTop.join(", ")})`
          : null,
        measured.result.snapshotLateMs > 0
          ? `the process snapshot, which ended ${measured.result.snapshotLateMs} ms after key release`
          : null,
      ].filter(Boolean);
      if (disturbedBy.length > 0) {
        const reason = disturbedBy.join(" and ");
        discardedRows.push({ ...row, discarded: true, reason });
        console.log(
          `run ${run} discarded (total ${row.totalMs ?? "-"} ms, wall ${row.wallMs} ms): ${reason}`
        );
        if (discardedRows.length > MAX_DISCARDS) {
          throw new Error(`stopped: ${discardedRows.length} runs were disturbed`);
        }
        continue;
      }

      if (!USE_CPU && !TEXT_ONLY) {
        expect(backend, "the engine did not start on CUDA").toBe("cuda");
        if (STAGE_LINES) {
          expect(row.computeMode, "the dictation did not run on the GPU engine").toBe("cuda");
        }
      }
      if (STAGE_LINES) expect(row.model).toBe(MODEL);
      rows.push(row);
      console.log(
        `${row.warmup ? "warm-up" : `run ${rows.length - 1}/${RUNS}`}: total ${row.totalMs ?? "-"} ms, wall ${row.wallMs} ms, engine ${row.engineRequestMs ?? "-"} ms, requests ${requests.length}, other CPU ${row.cpuOther} %, text ${row.textHash}`
      );

      // The pasted text must be the same in every measured run, and the pinned
      // text when there is one, so a change that drops a word fails here.
      if (!row.warmup) {
        const first = rows.find((kept) => !kept.warmup)!;
        if (EXPECT_TEXT && row.text !== EXPECT_TEXT) {
          throw new Error(
            `the pasted text differs from the pinned text:\n  got      ${JSON.stringify(row.text)}\n  expected ${JSON.stringify(EXPECT_TEXT)}`
          );
        }
        if (row.text !== first.text) {
          throw new Error(
            `the pasted text changed between runs:\n  run 1 ${JSON.stringify(first.text)}\n  now   ${JSON.stringify(row.text)}`
          );
        }
      }
      await overlayWindow.waitForTimeout(1500);
    }
  } finally {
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
          logLevel: LOG_LEVEL,
          realPaste: REAL_PASTE,
          discards: discardedRows.length,
          rows,
          discardedRows,
        },
        null,
        2
      )
    );
  }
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

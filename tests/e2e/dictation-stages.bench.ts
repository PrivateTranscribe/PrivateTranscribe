import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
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
// A run starts once other programs, outside the app and outside Windows' own
// background work (WINDOWS_BACKGROUND), used at most this share of the whole
// machine's CPU in each of QUIET_SECONDS seconds.
const CPU_BUSY_PERCENT = Number(env.PT_BENCH_CPU_BUSY || 10);
// A run is set aside when those programs used more than this between key
// release and paste.
const CPU_DISTURBED_PERCENT = Number(env.PT_BENCH_CPU_DISTURBED || CPU_BUSY_PERCENT);
// A run is also set aside when Windows' own background processes
// (WINDOWS_BACKGROUND) used more than this between key release and paste: the
// run was disturbed, whoever made Windows that busy.
const WINDOWS_DISTURBED_PERCENT = Number(env.PT_BENCH_WINDOWS_DISTURBED || 10);
const QUIET_SECONDS = 3;
// The length of the CPU sample the script takes before it measures.
const SAMPLE_SECONDS = Number(env.PT_BENCH_SAMPLE_SECONDS || 60);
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

type MachineTimes = { idle: number; total: number };

/** Whole-machine CPU times, summed over every logical CPU. */
function machineTimes(): MachineTimes {
  return os.cpus().reduce(
    (acc, cpu) => {
      const total = Object.values(cpu.times).reduce((sum, value) => sum + value, 0);
      return { idle: acc.idle + cpu.times.idle, total: acc.total + total };
    },
    { idle: 0, total: 0 }
  );
}

/** Whole-machine CPU load in percent between two readings. */
function machinePercent(before: MachineTimes, after: MachineTimes): number {
  const total = after.total - before.total;
  return total > 0 ? Math.round((1 - (after.idle - before.idle) / total) * 100) : 0;
}

/**
 * Windows' own background work. It runs whatever else does, so its CPU is
 * printed for every run but neither makes a run wait nor sets it aside.
 * WmiPrvSE.exe answers this benchmark's own process queries, and dwm.exe and
 * audiodg.exe draw the overlay and carry the microphone, so part of their
 * load is the app's.
 */
const WINDOWS_BACKGROUND_INFO: Record<string, string> = {
  System: "Windows kernel",
  Registry: "registry store",
  "Memory Compression": "compresses memory under pressure",
  "Secure System": "virtualisation-based security",
  "smss.exe": "session manager",
  "csrss.exe": "Windows client/server runtime",
  "wininit.exe": "Windows start-up",
  "winlogon.exe": "sign-in",
  "services.exe": "service control manager",
  "lsass.exe": "local security authority",
  "LsaIso.exe": "isolated credential guard",
  "svchost.exe": "host for Windows services",
  "MsMpEng.exe": "Defender antivirus engine",
  "MpDefenderCoreService.exe": "Defender core service",
  "NisSrv.exe": "Defender network inspection",
  "SecurityHealthService.exe": "Windows Security health",
  "DefenderAiPlatformHost.exe": "Defender platform host",
  "SearchIndexer.exe": "Windows Search indexer",
  "SearchProtocolHost.exe": "Windows Search",
  "SearchFilterHost.exe": "Windows Search",
  "WmiPrvSE.exe": "WMI provider, answers this benchmark's own process queries",
  "dwm.exe": "desktop compositor, draws the overlay",
  "audiodg.exe": "audio engine, carries the microphone",
  "fontdrvhost.exe": "font driver host",
  "conhost.exe": "console host",
};
const WINDOWS_BACKGROUND_NAMES = env.PT_BENCH_WINDOWS_BACKGROUND
  ? env.PT_BENCH_WINDOWS_BACKGROUND.split(",")
      .map((name) => name.trim())
      .filter(Boolean)
  : Object.keys(WINDOWS_BACKGROUND_INFO);
const WINDOWS_BACKGROUND = new Set(WINDOWS_BACKGROUND_NAMES.map((name) => name.toLowerCase()));

// Every limit in force, for the rows file and the report header. overrides
// names the PT_BENCH_* variables that replaced a default, so a run whose
// limits differ from the frozen defaults says so.
const LIMITS = {
  overrides: [
    "PT_BENCH_GPU_BUSY",
    "PT_BENCH_CPU_BUSY",
    "PT_BENCH_CPU_DISTURBED",
    "PT_BENCH_WINDOWS_DISTURBED",
    "PT_BENCH_MAX_WAIT_MS",
    "PT_BENCH_WINDOWS_BACKGROUND",
  ].filter((name) => env[name]),
  gpuBusyPercent: GPU_BUSY_PERCENT,
  cpuBusyPercent: CPU_BUSY_PERCENT,
  cpuDisturbedPercent: CPU_DISTURBED_PERCENT,
  windowsDisturbedPercent: WINDOWS_DISTURBED_PERCENT,
  quietSeconds: QUIET_SECONDS,
  maxWaitMs: MAX_WAIT_MS,
  maxDiscards: MAX_DISCARDS,
  windowsBackground: WINDOWS_BACKGROUND_NAMES.map(
    (name) => `${name} (${WINDOWS_BACKGROUND_INFO[name] ?? "added by PT_BENCH_WINDOWS_BACKGROUND"})`
  ),
};

type ProcessCpu = Map<number, { parent: number; name: string; cpuMs: number }>;
type CpuSnapshot = { processes: ProcessCpu; at: number; doneAt: number };

/**
 * Per-process CPU time from one PowerShell that stays open, so a snapshot
 * takes about 150 ms instead of half a second. CIM, unlike Get-Process, also
 * reads protected processes such as Defender, svchost and the WSL VM.
 */
class CpuSampler {
  private ps: ChildProcess | null = null;
  private buffer = "";
  private waiters: Array<(text: string) => void> = [];

  async start(): Promise<void> {
    if (process.platform !== "win32") return;
    this.ps = spawn(
      "powershell.exe",
      ["-NoProfile", "-NoLogo", "-NonInteractive", "-Command", "-"],
      {
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      }
    );
    this.ps.on("error", () => {});
    this.ps.stdout!.on("data", (data) => {
      this.buffer += data.toString();
      let end: number;
      while ((end = this.buffer.indexOf("\n__END__")) >= 0) {
        const text = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(this.buffer.indexOf("\n", end + 1) + 1);
        this.waiters.shift()?.(text);
      }
    });
    // The first query loads CIM and takes a few seconds.
    await this.snap();
  }

  /** Every process's CPU time so far, and when it was read: the query's middle. */
  async snap(): Promise<CpuSnapshot> {
    const processes: ProcessCpu = new Map();
    const startedAt = Date.now();
    if (!this.ps) return { processes, at: startedAt, doneAt: startedAt };
    const text = await new Promise<string>((resolve) => {
      this.waiters.push(resolve);
      this.ps!.stdin!.write(
        "[Console]::Out.Write(((Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,KernelModeTime,UserModeTime | " +
          'ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId),$([uint64]$_.KernelModeTime + [uint64]$_.UserModeTime),$($_.Name)" }) -join "`n")); ' +
          '[Console]::Out.Write("`n__END__`n")\n'
      );
    });
    for (const line of text.split(/\r?\n/)) {
      const [pid, parent, time, ...name] = line.trim().split(",");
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

  stop(): void {
    this.ps?.stdin?.end();
    this.ps?.kill();
    this.ps = null;
  }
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

type CpuShare = { other: number; windows: number; top: string[]; windowsTop: string[] };

/**
 * CPU used between two snapshots by processes outside the app's tree, in
 * percent of the whole machine: `other` for programs, `windows` for the
 * WINDOWS_BACKGROUND list. A process that started in between counts with all
 * its time.
 */
function cpuBetween(before: CpuSnapshot, after: CpuSnapshot, appPid: number): CpuShare {
  const own = ownProcesses([before.processes, after.processes], appPid);
  const byName = new Map<string, number>();
  const windowsByName = new Map<string, number>();
  let other = 0;
  let windows = 0;
  for (const [pid, info] of after.processes) {
    if (own.has(pid)) continue;
    const was = before.processes.get(pid);
    const delta = info.cpuMs - (was && was.name === info.name ? was.cpuMs : 0);
    if (delta <= 0) continue;
    if (WINDOWS_BACKGROUND.has(info.name.toLowerCase())) {
      windows += delta;
      windowsByName.set(info.name, (windowsByName.get(info.name) ?? 0) + delta);
      continue;
    }
    other += delta;
    byName.set(info.name, (byName.get(info.name) ?? 0) + delta);
  }
  const capacity = Math.max(1, after.at - before.at) * os.cpus().length;
  const share = (ms: number) => Math.round((ms / capacity) * 100);
  return {
    other: share(other),
    windows: share(windows),
    windowsTop: [...windowsByName]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([name, ms]) => `${name} ${share(ms)} %`),
    top: [...byName]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([name, ms]) => `${name} ${share(ms)} %`),
  };
}

/**
 * The quiet check before a run: the highest one-second CPU share of other
 * programs over QUIET_SECONDS, with Windows' share and the whole machine's
 * load in the same seconds.
 */
async function quietCpu(
  sampler: CpuSampler,
  appPid: number
): Promise<{ other: number; windows: number; machine: number; top: string[] }> {
  const result = { other: 0, windows: 0, machine: 0, top: [] as string[] };
  let before = await sampler.snap();
  let times = machineTimes();
  for (let second = 0; second < QUIET_SECONDS; second += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const after = await sampler.snap();
    const timesAfter = machineTimes();
    const share = cpuBetween(before, after, appPid);
    if (share.other >= result.other) result.top = share.top;
    result.other = Math.max(result.other, share.other);
    result.windows = Math.max(result.windows, share.windows);
    result.machine = Math.max(result.machine, machinePercent(times, timesAfter));
    before = after;
    times = timesAfter;
  }
  return result;
}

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

/**
 * When the text arrived, in epoch ms, and the text; null when nothing came.
 * A real paste reads the field's text later, in readDelivered.
 */
async function waitForDelivery(
  app: ElectronApplication
): Promise<{ at: number; text?: string } | null> {
  if (!REAL_PASTE) {
    return app.evaluate(() => (globalThis as any).__ptBenchNext);
  }
  const landed = await awaitPasteTarget(app);
  if (!landed) return null;
  if (landed.refused) throw new Error("the paste target lost the focus; stopping");
  return { at: landed.at! };
}

async function readDelivered(app: ElectronApplication, delivered: { text?: string }) {
  if (delivered.text !== undefined) return delivered.text;
  // The field fires input as Ctrl+V lands; give the rest of the text a moment.
  await new Promise((resolve) => setTimeout(resolve, 300));
  return (await readPasteTarget(app)).text;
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
  const sampler = new CpuSampler();
  await sampler.start();
  const ownGpuPids = async () => ownProcesses([(await sampler.snap()).processes], appPid);
  const rows: Record<string, unknown>[] = [];
  const discardedRows: Record<string, unknown>[] = [];
  let waitingSince: number | null = null;

  // Rows collected so far are written even when a wait, a disturbed run or a
  // changed text stops the clip.
  try {
    for (let run = 0; rows.length < RUNS + 1; run += 1) {
      // Wait until neither another program's GPU use nor the CPU load is high.
      const before = await sampleGpuDuring(ownGpuPids, () => quietCpu(sampler, appPid));
      const cpuBefore = before.result;
      if (
        (!USE_CPU && before.gpu.otherMaxSm > GPU_BUSY_PERCENT) ||
        cpuBefore.other > CPU_BUSY_PERCENT
      ) {
        waitingSince ??= Date.now();
        const waited = Date.now() - waitingSince;
        const why = `GPU ${before.gpu.otherBusy.join(", ") || "-"} (${before.gpu.otherMaxSm} %), other programs' CPU ${cpuBefore.other} % (${cpuBefore.top.join(", ") || "-"}), Windows ${cpuBefore.windows} %, whole machine ${cpuBefore.machine} %`;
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
        // The CPU readings cover key release to paste. Process snapshots run
        // one after another from 2 s before release (from the start of a
        // shorter recording) until 0.6 s before it, and the last one done
        // before release starts the window, so a slow query under load still
        // leaves one. A snapshot still running at release loaded the timed
        // stretch, and the run is set aside.
        const recordMs = Math.round(seconds * 1000) + 200;
        const releaseTarget = Date.now() + recordMs;
        await overlayWindow.waitForTimeout(Math.max(0, recordMs - 2000));
        let snapshot: CpuSnapshot | null = null;
        let lastDoneAt = 0;
        const snapshots = (async () => {
          while (releaseTarget - Date.now() > 600) {
            const taken = await sampler.snap();
            lastDoneAt = taken.doneAt;
            if (taken.doneAt <= releaseTarget) snapshot = taken;
          }
        })();
        await overlayWindow.waitForTimeout(Math.max(0, releaseTarget - Date.now()));
        const releasedAt = Date.now();
        const timesBefore = machineTimes();
        await toggleDictation(electronApp);
        const delivered = await waitForDelivery(electronApp);
        const timesAfter = machineTimes();
        await snapshots;
        const snapshotAfter = await sampler.snap();
        const start = snapshot as CpuSnapshot | null;
        const share = start
          ? cpuBetween(start, snapshotAfter, appPid)
          : { other: 0, windows: 0, top: [] as string[], windowsTop: [] as string[] };
        return {
          wallMs: delivered ? Math.round(delivered.at - releasedAt) : null,
          text: delivered ? await readDelivered(electronApp, delivered) : null,
          cpuMachine: machinePercent(timesBefore, timesAfter),
          cpuOther: share.other,
          cpuWindows: share.windows,
          cpuOtherTop: share.top,
          cpuWindowsTop: share.windowsTop,
          cpuWindowMs: start ? snapshotAfter.at - start.at : null,
          cpuWindowLeadMs: start ? releasedAt - start.at : null,
          snapshotLateMs: start
            ? Math.max(0, lastDoneAt - releasedAt)
            : Math.max(1, lastDoneAt - releasedAt),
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
        // Before: the highest second of the quiet check. Then key release to
        // paste: other programs, Windows' background work, the whole machine.
        cpuOtherBefore: cpuBefore.other,
        cpuWindowsBefore: cpuBefore.windows,
        cpuMachineBefore: cpuBefore.machine,
        cpuOther: measured.result.cpuOther,
        cpuWindows: measured.result.cpuWindows,
        cpuMachine: measured.result.cpuMachine,
        cpuWindowMs: measured.result.cpuWindowMs,
        cpuWindowLeadMs: measured.result.cpuWindowLeadMs,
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
          ? `other programs' CPU ${measured.result.cpuOther} % (${measured.result.cpuOtherTop.join(", ")})`
          : null,
        measured.result.cpuWindows > WINDOWS_DISTURBED_PERCENT
          ? `Windows background CPU ${measured.result.cpuWindows} % (${measured.result.cpuWindowsTop.join(", ")})`
          : null,
        measured.result.snapshotLateMs > 0
          ? `snapshot late: the process snapshot ended ${measured.result.snapshotLateMs} ms after key release`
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
        `${row.warmup ? "warm-up" : `run ${rows.length - 1}/${RUNS}`}: total ${row.totalMs ?? "-"} ms, wall ${row.wallMs} ms, engine ${row.engineRequestMs ?? "-"} ms, requests ${requests.length}, CPU other ${row.cpuOther} % / Windows ${row.cpuWindows} % / machine ${row.cpuMachine} %, text ${row.textHash}`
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
    sampler.stop();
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
          limits: LIMITS,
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

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length / 2) - 1)] ?? 0;
};

test.describe("CPU sample of the PC", () => {
  test.skip(MODE !== "sample", "run through scripts/benchmark-dictation-stages.js");

  // No app: what the PC does on its own, read the same way as during a run.
  test("samples CPU per second", async () => {
    test.setTimeout((SAMPLE_SECONDS + 60) * 1000);
    const sampler = new CpuSampler();
    await sampler.start();
    const seconds: Array<{ other: number; windows: number; machine: number }> = [];
    const otherByName = new Map<string, number>();
    const windowsByName = new Map<string, number>();
    try {
      let before = await sampler.snap();
      let times = machineTimes();
      for (let second = 0; second < SAMPLE_SECONDS; second += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const after = await sampler.snap();
        const timesAfter = machineTimes();
        const share = cpuBetween(before, after, process.pid);
        seconds.push({
          other: share.other,
          windows: share.windows,
          machine: machinePercent(times, timesAfter),
        });
        for (const [map, top] of [
          [otherByName, share.top],
          [windowsByName, share.windowsTop],
        ] as const) {
          for (const entry of top) {
            const [, name, percent] = entry.match(/^(.*) (\d+) %$/) ?? [];
            if (name) map.set(name, (map.get(name) ?? 0) + Number(percent));
          }
        }
        before = after;
        times = timesAfter;
      }
    } finally {
      sampler.stop();
    }
    const summary = (key: "other" | "windows" | "machine") => {
      const values = seconds.map((second) => second[key]);
      return { median: median(values), max: Math.max(...values) };
    };
    const top = (map: Map<string, number>) =>
      [...map]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([name, sum]) => `${name} ${(sum / seconds.length).toFixed(1)} %`);
    fs.writeFileSync(
      OUT,
      JSON.stringify(
        {
          seconds: seconds.length,
          other: summary("other"),
          windows: summary("windows"),
          machine: summary("machine"),
          topOther: top(otherByName),
          topWindows: top(windowsByName),
          perSecond: seconds,
        },
        null,
        2
      )
    );
  });
});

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

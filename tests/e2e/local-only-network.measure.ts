import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import dns from "node:dns/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { expect, test as base } from "./fixtures/electron-app";
import { historyTexts, recordPastes, recordingHalo, toggleDictation } from "./fixtures/app-drive";
// Shared with the sampler, so both decide membership the same way.
const { keyOf, instanceAt, treeOf } = require("./fixtures/process-tree.cjs");

/**
 * Does the app reach the network while it dictates on a local engine?
 *
 * Launches the real app, dictates one sentence on local Whisper and one on
 * Parakeet, and records every network connection the app's whole process tree
 * holds, from launch to quit. A third run is the positive control: the app
 * makes two deliberate requests to example.com, and the run fails unless the
 * watcher sees them. Without it, "no connections" could just mean a broken
 * filter.
 *
 * No microphone, no clipboard, no internet switch. The fake microphone plays
 * tests/fixtures/dictation/banana.wav, the fixture gives the app a throwaway
 * profile, and the text goes to History only. Windows only (netstat).
 *
 *   npx playwright test --config playwright-measure.config.ts tests/e2e/local-only-network.measure.ts
 *
 * Results land in test-results/local-only-network. See local-only-network.md.
 */

const FIXTURE = path.resolve(__dirname, "..", "fixtures", "dictation", "banana.wav");
const MODEL_CACHE = path.join(os.homedir(), ".cache", "PrivateTranscribe");
const PARAKEET_MODEL = "parakeet-tdt-0.6b-v3";
const WHISPER_MODEL = "base";
const OUT_DIR = path.resolve(__dirname, "..", "..", "test-results", "local-only-network");
const SAMPLER = path.join(__dirname, "fixtures", "connection-sampler.cjs");
/** Longer than the 6 s sentence, so all of it is recorded. */
const RECORD_MS = 8000;
/** A gap this wide between two looks would be too wide to call watching. */
const MAX_GAP_MS = 250;
const CONTROL_URL = "https://example.com/";
/**
 * Startup settles before the dictation, as it does for anyone who opens the
 * app and then speaks. At startup the Dashboard asks our update server for the
 * GPU engine's newest version number (at most once an hour), and that
 * connection stays open for a few seconds. It is reported in the session
 * window, which covers launch to quit; the dictation window is the dictation
 * itself.
 */
const SETTLE_MS = 15_000;

type Row = { proto: string; local: string; remote: string; state: string; pid: number };
type Sample = { at: number; rows: Row[] };
type ProcInfo = {
  pid: number;
  ppid: number;
  created: number;
  name: string;
  firstSeen: number;
  lastSeen: number;
};
type Window = { from: number; to: number };

type Run = {
  kind: "whisper" | "parakeet" | "control";
  marks: Record<string, number>;
  meta: Record<string, unknown>;
};

function hostOf(address: string): string {
  return address
    .replace(/:[^:]*$/, "")
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
}

/** The whole 127/8 block, ::1 and the v4-mapped form never leave the machine. */
function classify(host: string): "listening" | "loopback" | "external" {
  if (host === "*" || host === "0.0.0.0" || host === "::" || host === "") return "listening";
  if (host === "::1" || /^127\./.test(host) || /^::ffff:127\./.test(host)) return "loopback";
  return "external";
}

function startSampler(rootPid: number, dir: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, [SAMPLER, String(rootPid), dir], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    windowsHide: true,
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("sampler did not start")), 30_000);
    child.once("message", (m) => {
      clearTimeout(timer);
      if (m === "ready") resolve(child);
      else reject(new Error(`sampler said ${String(m)}`));
    });
    child.once("exit", (code) => reject(new Error(`sampler exited with ${code}`)));
  });
}

function stopSampler(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    child.once("exit", () => resolve());
    child.send("stop");
  });
}

function analyse(dir: string, window: Window, hostOfIp: Map<string, string>) {
  const samples: Sample[] = fs
    .readFileSync(path.join(dir, "samples.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const procFile = JSON.parse(fs.readFileSync(path.join(dir, "processes.json"), "utf8"));
  const instances: ProcInfo[] = procFile.processes;

  // Built over every process any table showed during the run, including ones
  // that have exited since, so a helper that came and went still counts.
  const { tree, byPid } = treeOf(instances, procFile.rootPid, procFile.samplerPid);
  const ownerAt = (pid: number, at: number): ProcInfo | null => instanceAt(byPid, pid, at);

  const inWindow = samples.filter((s) => s.at >= window.from && s.at <= window.to);
  type Hit = {
    process: string;
    remote: string;
    state: string;
    host: string | null;
    pids: number[];
    samples: number;
    firstAtMs: number;
    lastAtMs: number;
  };
  const external = new Map<string, Hit>();
  const loopback = new Set<string>();
  const udpOpen = new Set<string>();
  const unattributedExternal = new Set<string>();
  for (const sample of inWindow) {
    for (const row of sample.rows) {
      const owner = ownerAt(row.pid, sample.at);
      if (!owner || !tree.has(keyOf(owner))) {
        // A pid no process table ever showed: it lived for less than one
        // table. Not counted as the app's, but never hidden either.
        if (!owner && row.proto === "TCP" && classify(hostOf(row.remote)) === "external") {
          unattributedExternal.add(`${row.remote} ${row.state}`);
        }
        continue;
      }
      if (row.proto === "UDP") {
        // netstat shows no destination for UDP. A socket bound beyond loopback
        // could send anywhere, so it is listed.
        if (classify(hostOf(row.local)) !== "loopback") udpOpen.add(`${owner.name} ${row.local}`);
        continue;
      }
      const kind = classify(hostOf(row.remote));
      if (kind === "external") {
        const key = `${owner.name} ${row.remote} ${row.state}`;
        const at = sample.at - window.from;
        const hit = external.get(key) ?? {
          process: owner.name,
          remote: row.remote,
          host: hostOfIp.get(hostOf(row.remote)) ?? null,
          state: row.state,
          pids: [],
          samples: 0,
          firstAtMs: at,
          lastAtMs: at,
        };
        hit.samples += 1;
        if (!hit.pids.includes(row.pid)) hit.pids.push(row.pid);
        hit.lastAtMs = at;
        external.set(key, hit);
      } else if (kind === "loopback" && row.state === "ESTABLISHED") {
        loopback.add(`${owner.name} ${row.proto} ${row.remote}`);
      }
    }
  }

  // Gaps are bounded by the window's edges, so a blind spot at either end
  // counts instead of hiding before the first sample.
  const edges = [window.from, ...inWindow.map((s) => s.at), window.to];
  const gaps = edges
    .slice(1)
    .map((t, i) => t - edges[i])
    .sort((a, b) => a - b);
  const pct = (p: number) => gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * p))] ?? 0;

  const members = instances.filter((p) => tree.has(keyOf(p)));
  const treeNames = members
    .filter((p) => p.lastSeen >= window.from && p.firstSeen <= window.to)
    .map((p) => p.name);
  const processCounts: Record<string, number> = {};
  for (const name of treeNames) processCounts[name] = (processCounts[name] ?? 0) + 1;

  return {
    durationMs: window.to - window.from,
    samples: inWindow.length,
    gapMs: { median: pct(0.5), p95: pct(0.95), max: gaps.at(-1) ?? 0 },
    external: [...external.values()],
    unattributedExternal: [...unattributedExternal],
    loopbackPeers: [...loopback].sort(),
    udpBeyondLoopback: [...udpOpen].sort(),
    processes: processCounts,
    processTables: procFile.snapshots as number,
    // When the app's first process started, relative to the window.
    appStartedAtMs:
      Math.min(
        ...members
          .filter((p) => /^(electron|PrivateTranscribe)\.exe$/i.test(p.name))
          .map((p) => p.created)
      ) - window.from,
  };
}

/**
 * Names for the addresses the app is known to use, so a record says
 * "updates.privatetranscribe.com" instead of a bare CDN address. Resolved at
 * the end of the run, when DNS answers the same way it did during it.
 */
async function knownHosts(): Promise<Map<string, string>> {
  const names = ["updates.privatetranscribe.com", "example.com"];
  const map = new Map<string, string>();
  for (const name of names) {
    for (const lookup of [dns.resolve4, dns.resolve6]) {
      const ips = await lookup(name).catch(() => [] as string[]);
      for (const ip of ips) map.set(ip.toLowerCase(), name);
    }
  }
  return map;
}

function osBuild(): string {
  try {
    const out = execFileSync(
      "powershell",
      ["-NoProfile", "-Command", "(Get-CimInstance Win32_OperatingSystem).Caption"],
      { encoding: "utf8", windowsHide: true }
    ).trim();
    return `${out}, build ${os.release().split(".").pop()}`;
  } catch {
    return `Windows build ${os.release().split(".").pop()}`;
  }
}

function gitCommit(): string {
  try {
    return execFileSync("git", ["rev-parse", "--short=8", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

const test = base.extend<{ run: Run }>({
  // Auto, so the watcher is running before the fixture launches the app and
  // is torn down after the app has quit: the session window covers launch,
  // dictation and quit.
  run: [
    async ({}, use, testInfo) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-local-only-"));
      // Rooted at this Playwright worker: the app is its child from the first
      // instant, before its pid is known.
      const sampler = await startSampler(process.pid, dir);
      const run: Run = { kind: "whisper", marks: { samplerReady: Date.now() }, meta: {} };

      await use(run);

      run.marks.sessionEnd = Date.now();
      await stopSampler(sampler);
      if (testInfo.status !== testInfo.expectedStatus) return;

      const hosts = await knownHosts();
      const session = analyse(
        dir,
        { from: run.marks.samplerReady, to: run.marks.sessionEnd },
        hosts
      );
      const focus =
        run.kind === "control"
          ? analyse(dir, { from: run.marks.controlStart, to: run.marks.controlEnd }, hosts)
          : analyse(dir, { from: run.marks.dictationStart, to: run.marks.dictationEnd }, hosts);

      // The app's first process must have started after the watcher was ready,
      // or the session window missed the launch.
      const watchingBeforeLaunch =
        Number.isFinite(session.appStartedAtMs) && session.appStartedAtMs > 0;

      const record = {
        kind: run.kind,
        verdict: "pending" as string,
        ranAt: new Date(run.marks.samplerReady).toISOString(),
        appVersion: JSON.parse(
          fs.readFileSync(path.resolve(__dirname, "..", "..", "package.json"), "utf8")
        ).version,
        commit: gitCommit(),
        build: process.env.PT_E2E_EXECUTABLE ? "packaged" : "source checkout",
        os: osBuild(),
        conditions: {
          microphone:
            "none: Chromium's fake capture device plays tests/fixtures/dictation/banana.wav",
          profile: "throwaway user-data folder from the e2e fixture",
          analytics: "denied before launch",
          apiKeys: "all blank",
          updater:
            "off: a build from source never checks for updates; an installed copy checks updates.privatetranscribe.com",
          aiCleanup: "off",
        },
        watchingBeforeLaunch,
        ...run.meta,
        [run.kind === "control" ? "control" : "dictation"]: focus,
        session,
      };

      const problems: string[] = [];
      if (!watchingBeforeLaunch)
        problems.push("the watcher was not running before the app started");
      if (focus.gapMs.max >= MAX_GAP_MS) problems.push(`largest gap ${focus.gapMs.max} ms`);
      if (run.kind === "control") {
        // One request from the main process, one from the network process.
        const seen = new Set(
          focus.external.filter((hit) => hit.host === "example.com").flatMap((hit) => hit.pids)
        ).size;
        if (seen < 2) problems.push(`example.com seen from ${seen} process(es), expected 2`);
      } else if (focus.external.length > 0) {
        problems.push(`${focus.external.length} external connection(s) during dictation`);
      }
      record.verdict = problems.length ? `fail: ${problems.join("; ")}` : "pass";

      fs.mkdirSync(OUT_DIR, { recursive: true });
      fs.writeFileSync(
        path.join(OUT_DIR, `${run.kind}.json`),
        `${JSON.stringify(record, null, 2)}\n`
      );
      console.log(`[${run.kind}] ${record.verdict}`);
      console.log(JSON.stringify(focus, null, 2));
      if (session.external.length) console.log(`[${run.kind}] session external:`, session.external);
      fs.rmSync(dir, { recursive: true, force: true });
      expect(problems, record.verdict).toEqual([]);
    },
    { auto: true },
  ],
});

test.use({
  fakeAudioCaptureFile: FIXTURE,
  appEnv: { WHISPER_FORCE_CPU: "true", PT_LOG_LEVEL: "debug" },
});

function readAppLog(userDataDir: string): string {
  const logsDir = path.join(userDataDir, "logs");
  if (!fs.existsSync(logsDir)) return "";
  return fs
    .readdirSync(logsDir)
    .filter((name) => name.endsWith(".log"))
    .map((name) => fs.readFileSync(path.join(logsDir, name), "utf8"))
    .join("\n");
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
        actionEngineEnabled: "false",
        enableCorrectionLearning: "false",
        enablePhraseCorrectionLearning: "false",
        customDictionary: "[]",
      };
      for (const [key, value] of Object.entries(settings)) localStorage.setItem(key, value);
      await (window as any).electronAPI.setWhisperForceCpu(true);
    },
    { provider, whisperModel: WHISPER_MODEL, parakeetModel: PARAKEET_MODEL }
  );
  await overlay.reload({ waitUntil: "load" });
  expect(await overlay.evaluate(() => localStorage.getItem("localTranscriptionProvider"))).toBe(
    provider
  );
}

async function dictateOnce(
  app: ElectronApplication,
  overlay: Page,
  controlPanel: Page,
  run: Run
): Promise<string> {
  const halo = recordingHalo(overlay);
  await overlay.waitForTimeout(SETTLE_MS);
  run.marks.dictationStart = Date.now();
  await toggleDictation(app);
  await expect(halo).toHaveCount(1, { timeout: 30_000 });
  await overlay.waitForTimeout(RECORD_MS);
  await toggleDictation(app);
  await expect(halo).toHaveCount(0, { timeout: 60_000 });
  await expect
    .poll(async () => (await historyTexts(controlPanel)).length, { timeout: 90_000 })
    .toBe(1);
  run.marks.dictationEnd = Date.now();
  return (await historyTexts(controlPanel))[0];
}

test.describe.configure({ mode: "serial" });

test("local Whisper dictation makes no connection off this PC", async ({
  run,
  electronApp,
  overlayWindow,
  controlPanel,
  userDataDir,
}) => {
  test.setTimeout(240_000);
  expect(fs.existsSync(path.join(MODEL_CACHE, "whisper-models", `ggml-${WHISPER_MODEL}.bin`))).toBe(
    true
  );
  run.kind = "whisper";
  await recordPastes(electronApp);
  await configure(overlayWindow, "whisper");

  const text = await dictateOnce(electronApp, overlayWindow, controlPanel, run);
  expect(text.toLowerCase()).toContain("banana");

  const log = readAppLog(userDataDir);
  expect(log).toContain("transcribe-local-whisper called");
  expect(log).not.toContain("transcribe-local-parakeet called");
  run.meta = {
    engine: "Whisper (whisper.cpp), on the CPU",
    model: WHISPER_MODEL,
    transcript: text,
    engineEvidence: "app log: transcribe-local-whisper called; Parakeet never called",
  };
});

test("local Parakeet dictation makes no connection off this PC", async ({
  run,
  electronApp,
  overlayWindow,
  controlPanel,
  userDataDir,
}) => {
  test.setTimeout(240_000);
  expect(
    fs.existsSync(path.join(MODEL_CACHE, "parakeet-models", PARAKEET_MODEL, "encoder.int8.onnx"))
  ).toBe(true);
  run.kind = "parakeet";
  await recordPastes(electronApp);
  await configure(overlayWindow, "nvidia");

  const text = await dictateOnce(electronApp, overlayWindow, controlPanel, run);
  expect(text.toLowerCase()).toContain("banana");

  const log = readAppLog(userDataDir);
  expect(log).toContain("transcribe-local-parakeet called");
  expect(log).toContain("Parakeet transcription complete");
  // A silent fallback to Whisper would otherwise be published as Parakeet.
  expect(log).not.toContain("retrying the same audio with local Whisper");
  run.meta = {
    engine: "NVIDIA Parakeet (sherpa-onnx), on the CPU",
    model: PARAKEET_MODEL,
    transcript: text,
    engineEvidence:
      "app log: transcribe-local-parakeet called, Parakeet transcription complete, no Whisper retry",
  };
});

test("positive control: the watcher sees requests the app makes", async ({ run, electronApp }) => {
  test.setTimeout(120_000);
  run.kind = "control";
  await electronApp.evaluate(async () => new Promise((r) => setTimeout(r, 3000)));

  run.marks.controlStart = Date.now();
  // One request from the main process and one through Chromium's network
  // service, a child process, so both kinds of member of the tree are tested.
  const statuses = await electronApp.evaluate(async ({ net }, url) => {
    const viaNet = new Promise<string>((resolve) => {
      const req = net.request(url);
      req.on("response", (res) => {
        res.on("data", () => {});
        res.on("end", () => resolve(`electron net ${res.statusCode}`));
      });
      req.on("error", (e) => resolve(`electron net error ${e.message}`));
      req.end();
    });
    const https = (process as any).getBuiltinModule("https");
    const viaNode = new Promise<string>((resolve) => {
      const req = https.get(url, { agent: new https.Agent({ keepAlive: true }) }, (res: any) => {
        res.on("data", () => {});
        res.on("end", () => resolve(`node https ${res.statusCode}`));
      });
      req.on("error", (e: Error) => resolve(`node https error ${e.message}`));
    });
    return Promise.all([viaNet, viaNode]);
  }, CONTROL_URL);
  // Keep-alive holds both sockets open, so the watcher has time to look.
  await new Promise((r) => setTimeout(r, 2000));
  run.marks.controlEnd = Date.now();
  run.meta = { requests: { url: CONTROL_URL, results: statuses } };
});

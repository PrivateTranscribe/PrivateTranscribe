#!/usr/bin/env node
/**
 * benchmark-dictation-stages.js
 *
 * Where a dictation's time goes, from key release to paste, in the real app:
 * the median and p90 of every stage in the "Dictation stage timings" log line,
 * for fixed clips of about 2, 6 and 20 seconds, plus how long after launch the
 * dictation key answers.
 *
 * It drives the Electron app through tests/e2e/dictation-stages.bench.ts with
 * a throwaway profile, the fake microphone and the paste recorder, so nothing
 * reaches the desktop, the clipboard or the installed app. The paste helper
 * therefore does not run, and the total ends when the paste is requested.
 *
 * Every clip runs twice: once at debug log level, which writes the stage line,
 * and once at the app's default info level, which times only the whole
 * dictation. The info pass is the headline; the gap shows what debug logging
 * costs. Both passes must paste the same text in every measured run.
 *
 * Before each run it waits until no other program uses the GPU above 10 % and
 * other programs used at most 10 % of the whole machine's CPU in each of three
 * seconds, and stops with a message after 20 minutes of waiting rather than
 * measure a busy machine. "Other programs" leaves out the app's own process
 * tree and a printed list of Windows' own background processes (Defender,
 * System, svchost and the like), which run whatever else does; their CPU and
 * the whole machine's are printed beside every run. From key release to paste
 * it reads the GPU load and every process's CPU time, and sets the run aside
 * and repeats it when other programs went past those limits. Each clip gets
 * one warm-up run, which the table leaves out.
 *
 * The 6 s clip runs twice by default: with the language on auto-detect, and
 * with English set, because a set language takes another path in the engine.
 *
 * Compare numbers only within one clip: the fixed cost per request makes any
 * speed ratio depend on the length.
 *
 * Usage:
 *   node scripts/benchmark-dictation-stages.js
 *   node scripts/benchmark-dictation-stages.js --clips 6s --runs 20
 *   node scripts/benchmark-dictation-stages.js --expect-texts <earlier run>/texts.json
 *
 * Options:
 *   --clips <list>         2s, 6s and 20s, each with an optional @<language>
 *                          (default 2s,6s,6s@en,20s)
 *   --runs <n>             measured runs per clip and pass after the warm-up
 *                          (default 10)
 *   --model <id>           Whisper model (default large)
 *   --cpu                  CPU engine instead of the installed CUDA engine
 *   --language <code>      language for clips without @ (default auto)
 *   --launch <n>           launches to time (default 5, 0 skips)
 *   --out <dir>            an empty or new folder for the clips, raw rows and
 *                          report (default a new folder in %TEMP% named after
 *                          the commit and the time)
 *   --expect-texts <file>  texts.json from an earlier run: each clip must paste
 *                          exactly that text, so a change that drops a word fails
 *   --no-info-pass         only the debug pass
 *   --cpu-sample <s>       seconds of CPU sampling before anything runs, printed
 *                          in the header as what "quiet" meant (default 60, 0
 *                          skips)
 *   --cpu-sample-only      take that sample, print it and stop
 *   --real-paste           paste for real into a window the app opens itself, so
 *                          the paste helper and Ctrl+V are timed too. It takes
 *                          the foreground and the clipboard for a moment each
 *                          run: run it only while nobody is using the PC. The
 *                          clipboard is put back at the end, and a paste is
 *                          refused unless that window has the focus.
 */

const { execFileSync, spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createPcm16WavBuffer, parseWavPcmInfo } = require("../src/helpers/wavPcm.js");

const ROOT = path.resolve(__dirname, "..");
const FIXTURES = path.join(ROOT, "tests", "fixtures");

// The table's rows in pipeline order. Depth 0 stages follow each other and add
// up to totalMs apart from unaccountedMs; depth 1 stages are parts of the depth
// 0 stage above them.
const STAGE_ROWS = [
  ["recorderStopMs", 0],
  ["finalDataWaitMs", 0],
  ["assemblyMs", 0],
  ["engineCallMs", 0],
  ["serverStartMs", 1],
  ["conversionMs", 1],
  ["speechDetectionMs", 1],
  ["speechNormalizeMs", 1],
  ["trimMs", 1],
  ["engineRequestMs", 1],
  ["engineIpcAndOtherMs", 1],
  ["textCleanupMs", 0],
  ["beforeDeliveryMs", 0],
  ["historySaveMs", 0],
  ["pasteCallMs", 0],
  ["snapshotMs", 1],
  ["clipboardWriteMs", 1],
  ["waitBeforeHelperMs", 1],
  ["helperToCtrlVMs", 1],
  ["helperExitMs", 1],
  ["restoreWaitMs", 1],
  ["unaccountedMs", 0],
];
const TOP_LEVEL = STAGE_ROWS.filter(([name, depth]) => depth === 0 && name !== "unaccountedMs").map(
  ([name]) => name
);

function parseArgs(argv) {
  const args = {
    clips: ["2s", "6s", "6s@en", "20s"],
    runs: 10,
    model: "large",
    cpu: false,
    language: "auto",
    launch: 5,
    realPaste: false,
    infoPass: true,
    expectTexts: null,
    cpuSample: 60,
    cpuSampleOnly: false,
    out: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (flag === "--clips" && value) args.clips = argv[++i].split(",");
    else if (flag === "--runs" && value) args.runs = Number(argv[++i]);
    else if (flag === "--model" && value) args.model = argv[++i];
    else if (flag === "--language" && value) args.language = argv[++i];
    else if (flag === "--launch" && value) args.launch = Number(argv[++i]);
    else if (flag === "--out" && value) args.out = path.resolve(argv[++i]);
    else if (flag === "--expect-texts" && value) args.expectTexts = path.resolve(argv[++i]);
    else if (flag === "--cpu-sample" && value) args.cpuSample = Number(argv[++i]);
    else if (flag === "--cpu-sample-only") args.cpuSampleOnly = true;
    else if (flag === "--cpu") args.cpu = true;
    else if (flag === "--real-paste") args.realPaste = true;
    else if (flag === "--no-info-pass") args.infoPass = false;
    else throw new Error(`unknown option ${flag}`);
  }
  return args;
}

/** A short phrase from the committed interview, with its own pauses around it. */
function writeShortClip(dest) {
  const wav = fs.readFileSync(path.join(FIXTURES, "multispeaker", "control.wav"));
  const info = parseWavPcmInfo(wav);
  const from = info.dataOffset + Math.round(15.7 * 16000) * 2;
  const to = info.dataOffset + Math.round(18.0 * 16000) * 2;
  fs.writeFileSync(dest, createPcm16WavBuffer(wav.subarray(from, to)));
}

function clipPath(name, outDir) {
  if (name === "2s") {
    const dest = path.join(outDir, "short-2s.wav");
    if (!fs.existsSync(dest)) writeShortClip(dest);
    return dest;
  }
  if (name === "6s") return path.join(FIXTURES, "dictation", "banana.wav");
  if (name === "20s") return path.join(FIXTURES, "dictation", "agent-ramble.wav");
  throw new Error(`unknown clip ${name}; use 2s, 6s or 20s`);
}

/** Nearest rank: p90 of 10 values is the 9th smallest. */
function percentile(values, p) {
  const sorted = values.filter((v) => typeof v === "number").sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))];
}

function range(rows, key) {
  const values = rows.map((row) => row[key]).filter((v) => typeof v === "number");
  return values.length ? `${Math.min(...values)}-${Math.max(...values)}` : "-";
}

/** The run's total minus its top-level stages: time no stage accounts for. */
function unaccounted(row) {
  if (typeof row.totalMs !== "number") return null;
  return TOP_LEVEL.reduce((left, name) => left - (row[name] ?? 0), row.totalMs);
}

function runPlaywright(env) {
  const result = spawnSync(
    process.platform === "win32" ? "npx.cmd" : "npx",
    ["playwright", "test", "-c", "playwright-bench.config.ts"],
    { cwd: ROOT, stdio: "inherit", env: { ...process.env, ...env }, shell: true }
  );
  if (result.status !== 0) throw new Error(`benchmark run failed (exit ${result.status})`);
}

function run(command, args) {
  try {
    return execFileSync(command, args, { cwd: ROOT, encoding: "utf8", windowsHide: true }).trim();
  } catch {
    return null;
  }
}

function sha256File(file) {
  if (!fs.existsSync(file)) return null;
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  const buffer = Buffer.alloc(8 * 1024 * 1024);
  try {
    for (let read; (read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0;) {
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

/** The PC, the GPU's state at the start, the commit and the exact binaries. */
function machine(args) {
  const commitSha = run("git", ["rev-parse", "--short", "HEAD"]) || "unknown";
  const dirty = run("git", ["status", "--porcelain", "--untracked-files=no"]);
  const gpu =
    run("nvidia-smi", [
      "--query-gpu=name,driver_version,memory.used,memory.total",
      "--format=csv,noheader",
    ]) || "none";
  const gpuApps =
    run("nvidia-smi", [
      "--query-compute-apps=pid,process_name,used_memory",
      "--format=csv,noheader",
    ]) || "";

  const appBin = path.join(process.env.APPDATA || "", "PrivateTranscribe", "bin");
  const engineFile = args.cpu
    ? path.join(ROOT, "resources", "bin", "whisper-server-win32-x64.exe")
    : path.join(appBin, "whisper-server-win32-x64-cuda.exe");
  const engineVersion = args.cpu
    ? "bundled CPU build"
    : fs.existsSync(path.join(appBin, "whisper-server-cuda-version.txt"))
      ? fs.readFileSync(path.join(appBin, "whisper-server-cuda-version.txt"), "utf8").trim()
      : "unknown";

  const registry = require("../src/models/modelRegistryData.json").whisperModels[args.model];
  const modelFile = registry
    ? path.join(os.homedir(), ".cache", "PrivateTranscribe", "whisper-models", registry.fileName)
    : null;
  const modelHash = modelFile ? sha256File(modelFile) : null;

  let ffmpeg = "unknown";
  try {
    ffmpeg = (run(require("ffmpeg-static"), ["-version"]) || "").split(/\r?\n/)[0] || "unknown";
  } catch {
    // ffmpeg-static not installed.
  }

  return {
    commit: `${commitSha}${dirty ? " (with uncommitted changes)" : ""}`,
    commitSha,
    cpu: `${os.cpus()[0]?.model.trim()} (${os.cpus().length} threads)`,
    gpu,
    // Windows lists every program with a window on the GPU and no memory
    // figure, so this is names and counts.
    gpuApps: Object.entries(
      gpuApps
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => path.win32.basename(line.split(",")[1]?.trim() || "?"))
        .reduce((counts, name) => ({ ...counts, [name]: (counts[name] || 0) + 1 }), {})
    ).map(([name, count]) => (count > 1 ? `${name} x${count}` : name)),
    engine: `${path.basename(engineFile)} ${engineVersion}, sha256 ${(sha256File(engineFile) || "missing").slice(0, 16)}`,
    model: modelFile
      ? `${path.basename(modelFile)}, sha256 ${(modelHash || "missing").slice(0, 16)}${
          registry.sha256
            ? modelHash === registry.sha256
              ? ", matches the registry"
              : ", DIFFERS from the registry"
            : ""
        }`
      : `${args.model} (not in the registry)`,
    ffmpeg,
  };
}

function rerunArgs(argv) {
  const kept = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out") i += 1;
    else kept.push(argv[i]);
  }
  return kept.join(" ");
}

function prepareOut(dir) {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) {
    throw new Error(
      `${dir} is not empty. Give --out a new folder, so an earlier run's results are never mixed in or overwritten.`
    );
  }
  fs.mkdirSync(dir, { recursive: true });
}

const kept = (data) => (data ? data.rows.filter((row) => !row.warmup) : []);
const textOf = (data) => kept(data)[0]?.text ?? null;
const short = (text) => (text.length > 60 ? `${text.slice(0, 60)}...` : text);
const hashOf = (text) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 12);

function passLine(label, data) {
  if (!data) return `- ${label}: not run.`;
  const rows = kept(data);
  const warm = data.rows.some((row) => row.warmup) ? " after one warm-up" : "";
  return `- ${label}: median **${
    percentile(
      rows.map((row) => row.wallMs),
      50
    ) ?? "-"
  } ms**, p90 ${
    percentile(
      rows.map((row) => row.wallMs),
      90
    ) ?? "-"
  } ms, ${rows.length} runs${warm}, ${data.discards} set aside.`;
}

function clipReport(spec, debug, info) {
  const any = debug || info;
  const language = any.language === "auto" ? "language auto" : `language set to ${any.language}`;
  const debugRows = kept(debug);
  const infoRows = kept(info);
  const lines = [`### ${any.clip} (${any.clipSeconds} s), ${language}`, ""];

  lines.push(
    "Key release to paste requested, wall clock:",
    "",
    passLine("Info log level, the app's default (headline)", info),
    passLine("Debug log level, with the stage line", debug)
  );
  const infoWall = infoRows.map((row) => row.wallMs);
  const debugWall = debugRows.map((row) => row.wallMs);
  if (infoWall.length > 0 && debugWall.length > 0) {
    const cost = percentile(debugWall, 50) - percentile(infoWall, 50);
    const spread = (values) => [Math.min(...values), Math.max(...values)];
    const [debugLow, debugHigh] = spread(debugWall);
    const [infoLow, infoHigh] = spread(infoWall);
    // Within noise when the difference is no bigger than either pass's spread.
    const noise = Math.abs(cost) <= Math.max(debugHigh - debugLow, infoHigh - infoLow);
    lines.push(
      `- Debug logging: ${cost} ms (debug median minus info median; debug runs ${debugLow}-${debugHigh} ms, info runs ${infoLow}-${infoHigh} ms)${noise ? ", within noise" : ""}. ${passOrder(debug)}`
    );
  }
  const text = textOf(debug) ?? textOf(info);
  if (text !== null) {
    lines.push(
      `- Pasted text, the same in every measured run of both passes: "${short(text)}" (${text.length} characters, sha256 ${hashOf(text)}).`
    );
  }
  lines.push(`- Recorded audio: ${range(debugRows, "audioDurationMs")} ms.`, "");

  if (debugRows.length > 0) {
    const withUnaccounted = debugRows.map((row) => ({ ...row, unaccountedMs: unaccounted(row) }));
    lines.push("| Stage (debug pass) | median ms | p90 ms |", "|---|---|---|");
    for (const [name, depth] of STAGE_ROWS) {
      const values = withUnaccounted.map((row) => row[name]);
      if (values.every((v) => v === null || v === undefined)) continue;
      const label = depth ? `&emsp;${name}` : name;
      lines.push(`| ${label} | ${percentile(values, 50)} | ${percentile(values, 90)} |`);
    }
    for (const name of ["toCtrlVMs", "totalMs", "wallMs"]) {
      const values = withUnaccounted.map((row) => row[name]);
      if (values.every((v) => v === null || v === undefined)) continue;
      lines.push(`| **${name}** | ${percentile(values, 50)} | ${percentile(values, 90)} |`);
    }
    lines.push(
      "",
      `Debug pass per run, totalMs (CPU % of other programs / Windows / whole machine, key release to paste): ${debugRows.map((row) => `${row.totalMs} (${row.cpuOther}/${row.cpuWindows}/${row.cpuMachine})`).join(", ")}.`
    );
  }
  if (infoRows.length > 0) {
    lines.push(
      `Info pass per run, wallMs (CPU % of other programs / Windows / whole machine, key release to paste): ${infoRows.map((row) => `${row.wallMs} (${row.cpuOther}/${row.cpuWindows}/${row.cpuMachine})`).join(", ")}.`
    );
  }

  const all = [...debugRows, ...infoRows];
  const set = (key) => [...new Set(all.map((row) => row[key]).filter((v) => v !== undefined))];
  lines.push(
    `Engine requests per run: ${set("inferenceRequests").join(", ")}. Speech mode: ${[...new Set(debugRows.map((row) => row.speechMode))].join(", ") || "-"}. Language sent to the engine: ${[...new Set(all.flatMap((row) => row.wireLanguages ?? []))].join(", ") || "-"}. Engine backend: ${set("backend").join(", ") || "-"}.`,
    `GPU load of other programs during runs: ${range(all, "gpuOtherMaxSm")} %. CPU in the quiet check before each run, highest second: other programs ${range(all, "cpuOtherBefore")} %, Windows ${range(all, "cpuWindowsBefore")} %, whole machine ${range(all, "cpuMachineBefore")} %. CPU read over ${range(all, "cpuWindowMs")} ms around key release to paste.`
  );
  const setAside = [...(debug?.discardedRows ?? []), ...(info?.discardedRows ?? [])];
  if (setAside.length > 0) {
    lines.push(
      `Set aside: ${setAside.map((row) => `${row.logLevel} wall ${row.wallMs} ms (${row.reason})`).join("; ")}.`
    );
  }
  return lines.concat("").join("\n");
}

function sampleLine(sample) {
  const part = (label, value) => `${label} median ${value.median} %, max ${value.max} %`;
  return `CPU sample of the PC before the runs, ${sample.seconds} one-second readings, no app running (share of the whole machine): ${part("other programs", sample.other)}; ${part("Windows background", sample.windows)}; ${part("whole machine", sample.machine)}. Top other programs: ${sample.topOther.join(", ") || "-"}. Top Windows: ${sample.topWindows.join(", ") || "-"}. Each top figure is the mean over the whole sample of the seconds the process was among the top three, so smaller users read low.`;
}

/** Which pass ran first, read from the rows files' write order. */
function passOrder(debug) {
  return debug.ranFirst ? "The debug pass ran first." : "The info pass ran first.";
}

function launchReport(launches) {
  const keys = ["hotkeyRegistered", "keyListenerStartTimer", "keyListenerReady"];
  const lines = [
    `### Launch until the dictation key answers, ${launches.length} launches`,
    "",
    "The test app runs with global shortcuts turned off, so hotkeyRegistered is marked where the diagnostics branch skips the registration, not after a real globalShortcut.register. The key listener runs for real, on F20.",
    "",
    "| Stage | median ms after process start | p90 ms |",
    "|---|---|---|",
  ];
  for (const key of keys) {
    const values = launches.map((launch) => launch[key]);
    lines.push(`| ${key} | ${percentile(values, 50)} | ${percentile(values, 90)} |`);
  }
  return lines.concat("").join("\n");
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const startInfo = machine(args);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const outDir =
    args.out || path.join(os.tmpdir(), `pt-stage-bench-${startInfo.commitSha}-${stamp}`);
  prepareOut(outDir);
  const pinned = args.expectTexts ? JSON.parse(fs.readFileSync(args.expectTexts, "utf8")) : {};

  // What the PC does with no app running, read the way the runs read it.
  let sample = null;
  if (args.cpuSample > 0 || args.cpuSampleOnly) {
    const out = path.join(outDir, "cpu-sample.json");
    runPlaywright({
      PT_BENCH_MODE: "sample",
      PT_BENCH_SAMPLE_SECONDS: String(args.cpuSample || 60),
      PT_BENCH_OUT: out,
      PT_E2E_SKIP_BUILD: "1",
    });
    sample = JSON.parse(fs.readFileSync(out, "utf8"));
    console.log(`\n${sampleLine(sample)}\n`);
    if (args.cpuSampleOnly) return;
  }

  const sections = [];
  const texts = {};
  let electronVersion = null;
  // The gate settings the bench ran with, from its rows file.
  let gates = null;
  // Build the renderer once, before anything is measured.
  let skipBuild = process.env.PT_E2E_SKIP_BUILD || "";
  let discards = 0;
  let lateSnapshots = 0;
  let windowsBusy = 0;
  // A clip that stops early (a busy PC, too many disturbed runs, a changed
  // text) still reports the rows it got, and the clips after it are skipped.
  let stopped = null;

  for (const spec of args.clips) {
    const [name, language = args.language] = spec.split("@");
    const clip = clipPath(name, outDir);
    const passes = {};
    // The pass order alternates per clip, so neither level always gets the
    // freshly started PC.
    const order = args.clips.indexOf(spec) % 2 === 0 ? ["debug", "info"] : ["info", "debug"];
    for (const logLevel of args.infoPass ? order : ["debug"]) {
      const out = path.join(outDir, `rows-${name}-${language}-${logLevel}.json`);
      try {
        runPlaywright({
          PT_BENCH_MODE: "dictation",
          PT_BENCH_CLIP: clip,
          PT_BENCH_RUNS: String(args.runs),
          PT_BENCH_MODEL: args.model,
          PT_BENCH_CPU: args.cpu ? "1" : "0",
          PT_BENCH_LANGUAGE: language,
          PT_BENCH_LOG_LEVEL: logLevel,
          // The pinned text, or the debug pass's own text for the info pass.
          PT_BENCH_EXPECT_TEXT: pinned[spec] || texts[spec] || "",
          PT_BENCH_OUT: out,
          PT_BENCH_REAL_PASTE: args.realPaste ? "1" : "0",
          PT_BENCH_TEXT_ONLY: process.env.PT_BENCH_TEXT_ONLY || "0",
          PT_E2E_SKIP_BUILD: skipBuild,
        });
      } catch (error) {
        stopped = `${spec} (${logLevel} pass): ${error.message}`;
      }
      skipBuild = "1";
      if (fs.existsSync(out)) {
        const data = JSON.parse(fs.readFileSync(out, "utf8"));
        electronVersion = data.electronVersion;
        gates = data.limits;
        discards += data.discards;
        lateSnapshots += data.discardedRows.filter((row) =>
          String(row.reason).includes("snapshot late")
        ).length;
        windowsBusy += data.discardedRows.filter((row) =>
          String(row.reason).includes("Windows background CPU")
        ).length;
        data.ranFirst = Object.keys(passes).length === 0;
        passes[logLevel] = data;
        if (!texts[spec] && textOf(data) !== null) texts[spec] = textOf(data);
      }
      if (stopped) break;
    }
    if (passes.debug || passes.info) sections.push(clipReport(spec, passes.debug, passes.info));
    if (stopped) break;
  }
  fs.writeFileSync(path.join(outDir, "texts.json"), JSON.stringify(texts, null, 2));

  if (args.launch > 0 && !stopped) {
    const out = path.join(outDir, "rows-launch.json");
    for (let i = 0; i < args.launch; i += 1) {
      runPlaywright({ PT_BENCH_MODE: "launch", PT_BENCH_OUT: out, PT_E2E_SKIP_BUILD: skipBuild });
      skipBuild = "1";
    }
    sections.push(launchReport(JSON.parse(fs.readFileSync(out, "utf8"))));
  }

  const overrides = gates?.overrides ?? [];
  const header = [
    ...(overrides.length
      ? [
          `**Limits differ from the frozen defaults** (set by ${overrides.join(", ")}): do not compare this run with the baselines.`,
          "",
        ]
      : []),
    "## Dictation stage benchmark",
    "",
    `- Commit: ${startInfo.commit}`,
    `- PC: ${startInfo.cpu}; GPU ${startInfo.gpu} (name, driver, memory used, memory total at the start)`,
    `- Programs on the GPU at the start: ${startInfo.gpuApps.join(", ") || "none listed by nvidia-smi"}`,
    `- Electron: ${electronVersion ?? "not read"}`,
    `- Engine: Whisper ${args.model} on ${args.cpu ? "CPU" : "CUDA"}, ${startInfo.engine}; model ${startInfo.model}; ${startInfo.ffmpeg}`,
    "- Spoken languages en and da; each clip names its language setting.",
    "- Where the clock starts: when the overlay gets the toggle message, which the dictation key's handler sends. Not measured: the keyboard hook, the 150 ms tap-or-hold window and main's hotkey handling. totalMs also leaves out the IPC from main to the overlay and the stop sound; wallMs is the test's own clock from sending the toggle and includes that IPC.",
    args.realPaste
      ? "- Real paste into the app's own window: totalMs ends when the paste call returns, wallMs when the text landed in the field."
      : "- Ends when the paste is requested: the e2e paste recorder stands in for the paste helper.",
    "- How this app differs from a real install: the key listener, tray and audio ducking are off; debug logging is on in the debug pass; the dictionary is empty, so Whisper gets no initial prompt, which changes the decode; history starts empty; AI cleanup, correction learning and feedback sounds are off; the app runs unpackaged from this checkout with Playwright attached, and Playwright tracing is off (its screenshots cost about 12 % of a core in main).",
    "- Reading the tables: p90 is the nearest-rank 90th percentile, so with 10 runs it is the 9th fastest. Stage medians do not add up to the median total. unaccountedMs is each run's totalMs minus its top-level stages (each stage is rounded on its own, so it can read a few ms below zero); the indented stages are parts of the stage above them.",
    `- Limits in force: a run waits while other programs use more than ${gates?.cpuBusyPercent ?? "-"} % of the whole machine's CPU in any of ${gates?.quietSeconds ?? "-"} seconds (CPU_BUSY), or another program's GPU SM load passes ${gates?.gpuBusyPercent ?? "-"} % (GPU_BUSY). It is set aside when, from key release to paste, other programs used more than ${gates?.cpuDisturbedPercent ?? "-"} % (CPU_DISTURBED), Windows' background processes more than ${gates?.windowsDisturbedPercent ?? "-"} % (WINDOWS_DISTURBED), or the GPU limit was passed. One wait gives up after ${gates ? Math.round(gates.maxWaitMs / 60000) : "-"} min (MAX_WAIT), and a pass stops after ${gates?.maxDiscards ?? "-"} runs set aside.`,
    `- Other programs are every process outside the app's own process tree and outside Windows' own background processes, whose CPU is printed beside every run and sets a run aside only above WINDOWS_DISTURBED: ${gates?.windowsBackground?.join("; ") ?? "-"}.`,
    "- The CPU window starts at the last process snapshot finished before key release (snapshots run from 2 s before release until 0.6 s before it) and ends at a snapshot just after the paste; each run's window is in the rows as cpuWindowMs and cpuWindowLeadMs.",
    `- Runs set aside: ${discards}, of which ${lateSnapshots} because a process snapshot was still running at key release ("snapshot late") and ${windowsBusy} because Windows' background processes passed WINDOWS_DISTURBED.`,
    `- ${sample ? sampleLine(sample) : "No CPU sample of the PC was taken before the runs."}`,
    ...(stopped ? [`- **Stopped early**, ${stopped}; see the run's output above for why`] : []),
    // --out is left out: a rerun needs a new folder.
    `- Rerun: node scripts/benchmark-dictation-stages.js ${rerunArgs(process.argv.slice(2))}`.trimEnd(),
    "",
  ].join("\n");
  const report = `${header}\n${sections.join("\n")}`;
  const reportPath = path.join(outDir, "report.md");
  fs.writeFileSync(reportPath, report);
  if (stopped) process.exitCode = 1;
  console.log(
    `\n${report}\nReport: ${reportPath}\nTexts to pin a later run: ${path.join(outDir, "texts.json")}`
  );
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

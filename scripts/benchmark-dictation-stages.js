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
 * Before and during every run it reads the GPU load per process and the CPU
 * load. A run waits while another program uses the GPU above 10 % or the CPU
 * above 25 %, and a run another program disturbed is thrown away and repeated.
 * Each clip gets one warm-up run, which the table leaves out.
 *
 * Compare numbers only within one clip: the fixed cost per request makes any
 * speed ratio depend on the length.
 *
 * Usage:
 *   node scripts/benchmark-dictation-stages.js
 *   node scripts/benchmark-dictation-stages.js --clips 6s --runs 20
 *   node scripts/benchmark-dictation-stages.js --model turbo --launch 0
 *
 * Options:
 *   --clips <list>     2s,6s,20s (default all three)
 *   --runs <n>         measured runs per clip after the warm-up (default 10)
 *   --model <id>       Whisper model (default large)
 *   --cpu              CPU engine instead of the installed CUDA engine
 *   --language <code>  preferredLanguage setting (default auto)
 *   --launch <n>       launches to time (default 5, 0 skips)
 *   --out <dir>        where the clips, raw rows and report go
 *   --real-paste       paste for real into a window the app opens itself, so
 *                      the paste helper and Ctrl+V are timed too. It takes the
 *                      foreground and the clipboard for a moment each run: run
 *                      it only while nobody is using the PC. The clipboard is
 *                      put back at the end, and a paste is refused unless that
 *                      window has the focus.
 */

const { execFileSync, spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createPcm16WavBuffer, parseWavPcmInfo } = require("../src/helpers/wavPcm.js");

const ROOT = path.resolve(__dirname, "..");
const FIXTURES = path.join(ROOT, "tests", "fixtures");

const STAGES = [
  "recorderStopMs",
  "finalDataWaitMs",
  "assemblyMs",
  "serverStartMs",
  "conversionMs",
  "speechDetectionMs",
  "speechNormalizeMs",
  "trimMs",
  "engineRequestMs",
  "engineIpcAndOtherMs",
  "textCleanupMs",
  "beforeDeliveryMs",
  "historySaveMs",
  "pasteCallMs",
  "toCtrlVMs",
  "totalMs",
  "wallMs",
];

function parseArgs(argv) {
  const args = {
    clips: ["2s", "6s", "20s"],
    runs: 10,
    model: "large",
    cpu: false,
    language: "auto",
    launch: 5,
    realPaste: false,
    out: path.join(os.tmpdir(), "pt-stage-bench"),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (flag === "--clips" && value) args.clips = argv[++i].split(",");
    else if (flag === "--runs" && value) args.runs = Number(argv[++i]);
    else if (flag === "--model" && value) args.model = argv[++i];
    else if (flag === "--language" && value) args.language = argv[++i];
    else if (flag === "--launch" && value) args.launch = Number(argv[++i]);
    else if (flag === "--out" && value) args.out = path.resolve(argv[++i]);
    else if (flag === "--cpu") args.cpu = true;
    else if (flag === "--real-paste") args.realPaste = true;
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
    writeShortClip(dest);
    return dest;
  }
  if (name === "6s") return path.join(FIXTURES, "dictation", "banana.wav");
  if (name === "20s") return path.join(FIXTURES, "dictation", "agent-ramble.wav");
  throw new Error(`unknown clip ${name}; use 2s, 6s or 20s`);
}

function percentile(values, p) {
  const sorted = values.filter((v) => typeof v === "number").sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))];
}

function runPlaywright(env) {
  const result = spawnSync(
    process.platform === "win32" ? "npx.cmd" : "npx",
    ["playwright", "test", "-c", "playwright-bench.config.ts"],
    { cwd: ROOT, stdio: "inherit", env: { ...process.env, ...env }, shell: true }
  );
  if (result.status !== 0) throw new Error(`benchmark run failed (exit ${result.status})`);
}

function machine() {
  let gpu = "none";
  try {
    gpu = execFileSync("nvidia-smi", ["--query-gpu=name,driver_version", "--format=csv,noheader"], {
      encoding: "utf8",
    }).trim();
  } catch {
    // No NVIDIA driver.
  }
  let commit = "unknown";
  try {
    commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" })
      .trim()
      .concat(
        execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
          cwd: ROOT,
          encoding: "utf8",
        }).trim()
          ? " (with uncommitted changes)"
          : ""
      );
  } catch {
    // Not a git checkout.
  }
  return { cpu: os.cpus()[0]?.model.trim(), threads: os.cpus().length, gpu, commit };
}

function clipReport(data) {
  const rows = data.rows.filter((row) => !row.warmup);
  const lines = [
    `### ${data.clip} (${data.clipSeconds} s), ${rows.length} runs after one warm-up, ${data.discards} thrown away`,
    "",
    "| Stage | median ms | p90 ms |",
    "|---|---|---|",
  ];
  for (const stage of STAGES) {
    const values = rows.map((row) => row[stage]);
    if (values.every((v) => v === null || v === undefined)) continue;
    lines.push(`| ${stage} | ${percentile(values, 50)} | ${percentile(values, 90)} |`);
  }
  const texts = new Set(rows.map((row) => row.text));
  const requests = new Set(rows.map((row) => row.inferenceRequests));
  const range = (key) => {
    const values = rows.map((row) => row[key]).filter((v) => typeof v === "number");
    return values.length ? `${Math.min(...values)}-${Math.max(...values)}` : "-";
  };
  lines.push(
    "",
    `Engine requests per run: ${[...requests].join(", ")}. Speech mode: ${[...new Set(rows.map((row) => row.speechMode))].join(", ")}.`,
    `Distinct pasted texts: ${texts.size}. Text length: ${range("outputTextLength")} characters.`,
    `GPU load of other programs during runs: ${range("gpuOtherMaxSm")} %. CPU before: ${range("cpuBefore")} %, during: ${range("cpuDuring")} %.`,
    ""
  );
  return lines.join("\n");
}

function launchReport(launches) {
  const keys = ["hotkeyRegistered", "keyListenerStartTimer", "keyListenerReady"];
  const lines = [
    `### Launch until the dictation key answers, ${launches.length} launches`,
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
  fs.mkdirSync(args.out, { recursive: true });
  const info = machine();
  const sections = [];
  let electronVersion = null;
  // Build the renderer once, before anything is measured.
  let skipBuild = process.env.PT_E2E_SKIP_BUILD || "";

  for (const name of args.clips) {
    const clip = clipPath(name, args.out);
    const out = path.join(args.out, `rows-${name}.json`);
    fs.rmSync(out, { force: true });
    runPlaywright({
      PT_BENCH_MODE: "dictation",
      PT_BENCH_CLIP: clip,
      PT_BENCH_RUNS: String(args.runs),
      PT_BENCH_MODEL: args.model,
      PT_BENCH_CPU: args.cpu ? "1" : "0",
      PT_BENCH_LANGUAGE: args.language,
      PT_BENCH_OUT: out,
      PT_BENCH_REAL_PASTE: args.realPaste ? "1" : "0",
      PT_BENCH_TEXT_ONLY: process.env.PT_BENCH_TEXT_ONLY || "0",
      PT_E2E_SKIP_BUILD: skipBuild,
    });
    skipBuild = "1";
    const data = JSON.parse(fs.readFileSync(out, "utf8"));
    electronVersion = data.electronVersion;
    sections.push(clipReport(data));
  }

  if (args.launch > 0) {
    const out = path.join(args.out, "rows-launch.json");
    fs.rmSync(out, { force: true });
    for (let i = 0; i < args.launch; i += 1) {
      runPlaywright({ PT_BENCH_MODE: "launch", PT_BENCH_OUT: out, PT_E2E_SKIP_BUILD: skipBuild });
      skipBuild = "1";
    }
    sections.push(launchReport(JSON.parse(fs.readFileSync(out, "utf8"))));
  }

  const header = [
    "## Dictation stage benchmark",
    "",
    `- Commit: ${info.commit}`,
    `- PC: ${info.cpu} (${info.threads} threads), ${info.gpu}`,
    `- Electron: ${electronVersion ?? "not read"}`,
    `- Engine: Whisper ${args.model} on ${args.cpu ? "CPU" : "CUDA"}, language ${args.language}, spoken languages en and da`,
    args.realPaste
      ? "- Real paste into the app's own window: totalMs ends when the paste call returns, wallMs when the text landed in the field."
      : "- Ends when the paste is requested: the e2e paste recorder stands in for the paste helper.",
    `- Rerun: node scripts/benchmark-dictation-stages.js${process.argv.slice(2).length ? ` ${process.argv.slice(2).join(" ")}` : ""}`,
    "",
  ].join("\n");
  const report = `${header}\n${sections.join("\n")}`;
  const reportPath = path.join(args.out, "report.md");
  fs.writeFileSync(reportPath, report);
  console.log(`\n${report}\nReport: ${reportPath}`);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

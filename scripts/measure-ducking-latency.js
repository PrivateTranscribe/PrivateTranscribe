#!/usr/bin/env node
/**
 * How long each ducker takes to lower the volume, and to put it back (#160).
 *
 *   node scripts/measure-ducking-latency.js [rounds]
 *
 * Drives the real Windows code path of both duckers: PowerShell, the C#
 * interop, the state file written before anything moves. It moves nothing you
 * can hear. The dictation duck runs at a level of 1 (100% of the current
 * volume) and the Read Aloud duck at a fraction of 1, so every volume is set
 * to the value it already has. Both state files go to a temp folder, never to
 * the app's own userData, which a running copy of the app shares.
 *
 * The first round includes any one-off start cost; the rest show the cost a
 * dictation or a read pays every time.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

if (process.platform !== "win32") {
  console.error("Windows only: both duckers use Windows Core Audio.");
  process.exit(1);
}

const { AudioDuckingManager } = require("../src/helpers/audioDuckingManager");
const { ReadAloudDucking } = require("../src/helpers/readAloudDucking");

const ROUNDS = Math.max(1, Number(process.argv[2]) || 8);
const OP_TIMEOUT_MS = 20000;

function bounded(label, promise) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${label} took over ${OP_TIMEOUT_MS} ms`)),
        OP_TIMEOUT_MS
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

async function timed(label, run) {
  const started = process.hrtime.bigint();
  await bounded(label, run());
  return Number(process.hrtime.bigint() - started) / 1e6;
}

const quietLogger = {
  debug() {},
  info() {},
  warn: (...args) => console.warn("  warn:", ...args),
  error: (...args) => console.error("  error:", ...args),
};

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return {
    first: Math.round(values[0]),
    median: Math.round(median),
    min: Math.round(sorted[0]),
    max: Math.round(sorted[sorted.length - 1]),
  };
}

async function measureDucker(name, ducker, duck, restore, stateFile) {
  const ducks = [];
  const restores = [];
  try {
    for (let round = 0; round < ROUNDS; round++) {
      ducks.push(await timed(`${name} duck`, duck));
      restores.push(await timed(`${name} restore`, restore));
    }
  } finally {
    // Whatever happened above, the volume goes back before this exits.
    await bounded(`${name} final restore`, restore()).catch((error) =>
      console.error(`  ${name}: final restore failed: ${error.message}`)
    );
    await ducker.dispose?.();
  }
  const leftover = fs.existsSync(stateFile);
  return {
    name,
    rounds: ROUNDS,
    duckMs: stats(ducks),
    restoreMs: stats(restores),
    ducks,
    restores,
    leftoverStateFile: leftover,
  };
}

async function main() {
  delete process.env.PRIVATETRANSCRIBE_DIAG_DISABLE_AUDIO_DUCKING;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-duck-measure-"));

  const dictationState = path.join(dir, "audio-ducking-state.json");
  const dictation = new AudioDuckingManager({ stateFilePath: dictationState, logger: quietLogger });
  const dictationResult = await measureDucker(
    "dictation duck (master volume)",
    dictation,
    () => dictation.duck({ mode: "duck", duckLevel: 1 }),
    () => dictation.restore(),
    dictationState
  );

  const readState = path.join(dir, "readaloud-ducking-state.txt");
  const readAloud = new ReadAloudDucking({
    stateFilePath: readState,
    duckFraction: 1,
    logger: quietLogger,
    getExcludedPids: () => [process.pid],
  });
  const readResult = await measureDucker(
    "Read Aloud duck (other apps)",
    readAloud,
    () => readAloud.duckOthers(),
    () => readAloud.restore(),
    readState
  );

  let commit = "unknown";
  try {
    commit = require("child_process")
      .execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" })
      .trim();
  } catch {
    // Not a checkout.
  }

  const report = {
    commit,
    node: process.version,
    takenAt: new Date().toISOString(),
    results: [dictationResult, readResult],
  };
  for (const r of report.results) {
    console.log(
      `${r.name}: duck first ${r.duckMs.first} ms, median ${r.duckMs.median} ms (${r.duckMs.min}-${r.duckMs.max}); ` +
        `restore first ${r.restoreMs.first} ms, median ${r.restoreMs.median} ms; leftover state file: ${r.leftoverStateFile}`
    );
  }
  const outDir = path.resolve("test-results", "e2e-measure");
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, `ducking-latency-${commit}.json`);
  fs.writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`commit ${commit}, written to ${out}`);
  fs.rmSync(dir, { recursive: true, force: true });
  // A warm worker left behind must not hold the script open.
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

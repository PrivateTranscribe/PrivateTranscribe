#!/usr/bin/env node
/**
 * Checks that an unpacked Linux build can load its native code.
 *
 * usage: node scripts/check-linux-package.js [dist/linux-unpacked]
 *
 * Two failures reached a Linux package without anyone seeing them, because no
 * workflow built one: the SQLite binding was filtered out, so the app stopped at
 * a startup error, and shared libraries ended up inside app.asar or were left
 * out, where the system loader cannot find them. This script fails on both:
 *
 * 1. Every native module the app requires at runtime has a Linux binary.
 * 2. Every ELF file in the package resolves its shared libraries (`ldd` reports
 *    no "not found"). Files in resources/bin are checked the way the app starts
 *    them, with that folder on LD_LIBRARY_PATH.
 * 3. The app is started by its launcher, a shell script that picks XWayland on
 *    GNOME, with the real binary beside it as privatetranscribe-app (#196).
 *
 * Whether the app then starts is the job of tests/e2e/app-launch.spec.ts with
 * PT_E2E_EXECUTABLE pointing at the packaged binary.
 */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const REQUIRED_NATIVE = [
  // The history database. Without it the app stops at a startup error.
  "node_modules/better-sqlite3/prebuilds/linux-x64.node",
  // Read Aloud's text splitter and Kokoro's tokenizer load sharp.
  "node_modules/@img/sharp-linux-x64/lib",
  "node_modules/@img/sharp-libvips-linux-x64/lib",
  // Parakeet.
  "node_modules/sherpa-onnx-linux-x64/sherpa-onnx.node",
  // Kokoro (Read Aloud).
  "node_modules/onnxruntime-node/bin/napi-v3/linux/x64/onnxruntime_binding.node",
];

function isElf(file) {
  try {
    const fd = fs.openSync(file, "r");
    const head = Buffer.alloc(4);
    fs.readSync(fd, head, 0, 4, 0);
    fs.closeSync(fd);
    return head.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  } catch {
    return false;
  }
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function missingLibraries(file, libraryPath) {
  const env = { ...process.env };
  if (libraryPath) env.LD_LIBRARY_PATH = libraryPath;
  let output;
  try {
    output = execFileSync("ldd", [file], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    // ldd exits non-zero for static binaries ("not a dynamic executable").
    output = `${error.stdout || ""}${error.stderr || ""}`;
  }
  return output
    .split("\n")
    .filter((line) => line.includes("not found"))
    .map((line) => line.trim().split(/\s+/)[0]);
}

function main() {
  if (process.platform !== "linux") {
    console.log("check-linux-package: skipped, this check runs on Linux only");
    return 0;
  }

  const root = path.resolve(process.argv[2] || "dist/linux-unpacked");
  const resources = path.join(root, "resources");
  const unpacked = path.join(resources, "app.asar.unpacked");
  const bin = path.join(resources, "bin");
  if (!fs.existsSync(resources)) {
    console.error(
      `check-linux-package: no resources folder in ${root}; build with --linux --dir first`
    );
    return 1;
  }

  const problems = [];

  for (const rel of REQUIRED_NATIVE) {
    if (!fs.existsSync(path.join(unpacked, rel))) {
      problems.push(`missing outside app.asar: ${rel}`);
    }
  }

  const launcher = path.join(root, "privatetranscribe");
  const realBinary = path.join(root, "privatetranscribe-app");
  if (!fs.existsSync(launcher) || isElf(launcher)) {
    problems.push("privatetranscribe is not the launcher script; afterPack did not wrap it");
  }
  if (!isElf(realBinary)) {
    problems.push("privatetranscribe-app, the binary the launcher starts, is missing");
  }

  const candidates = [realBinary];
  if (fs.existsSync(bin)) candidates.push(...walk(bin));
  if (fs.existsSync(unpacked)) candidates.push(...walk(unpacked));

  let checked = 0;
  for (const file of candidates) {
    if (!isElf(file)) continue;
    checked += 1;
    const libraryPath = path.dirname(file) === bin ? bin : null;
    for (const lib of missingLibraries(file, libraryPath)) {
      problems.push(`${path.relative(root, file)} cannot load ${lib}`);
    }
  }

  if (problems.length > 0) {
    console.error(`check-linux-package: ${problems.length} problem(s) in ${root}`);
    for (const problem of problems) console.error(`  - ${problem}`);
    return 1;
  }
  console.log(`check-linux-package: ${checked} native files load their libraries in ${root}`);
  return 0;
}

process.exitCode = main();

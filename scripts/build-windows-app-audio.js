#!/usr/bin/env node
/**
 * Compiles the helper that records one app's sound for call transcripts
 * (resources/windows-app-audio.cs).
 *
 * Uses the C# compiler that ships inside every .NET Framework 4 install, the
 * same approach as the fast paste helper, so contributors do not need Visual
 * Studio or any other toolchain.
 *
 * Missing the compiler is not fatal. Without this binary the Calls page says
 * that this build cannot record a call. Dictation and everything else work as
 * before.
 */

const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

if (process.platform !== "win32") {
  process.exit(0);
}

const projectRoot = path.resolve(__dirname, "..");
const sourcePath = path.join(projectRoot, "resources", "windows-app-audio.cs");
const outputDir = path.join(projectRoot, "resources", "bin");
const outputPath = path.join(outputDir, "windows-app-audio.exe");
const windowsDir = process.env.WINDIR || "C:\\Windows";

const compilerCandidates = [
  path.join(windowsDir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
  path.join(windowsDir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
];

function log(message) {
  console.log(`[windows-app-audio] ${message}`);
}

function isUpToDate() {
  if (!fs.existsSync(sourcePath) || !fs.existsSync(outputPath)) return false;
  return fs.statSync(outputPath).mtimeMs >= fs.statSync(sourcePath).mtimeMs;
}

if (!fs.existsSync(sourcePath)) {
  console.warn("[windows-app-audio] Source not found, skipping build");
  process.exit(0);
}

if (isUpToDate()) {
  log("Binary is up to date, skipping build");
  process.exit(0);
}

const compilerPath = compilerCandidates.find((candidate) => fs.existsSync(candidate));
if (!compilerPath) {
  fs.rmSync(outputPath, { force: true });
  console.warn("[windows-app-audio] .NET Framework C# compiler was not found.");
  console.warn("[windows-app-audio] Call transcripts will be unavailable.");
  process.exit(0);
}

fs.mkdirSync(outputDir, { recursive: true });

const result = spawnSync(
  compilerPath,
  ["/nologo", "/optimize+", "/target:exe", `/out:${outputPath}`, sourcePath],
  { cwd: projectRoot, stdio: "inherit", shell: false }
);

if (result.status !== 0 || !fs.existsSync(outputPath)) {
  fs.rmSync(outputPath, { force: true });
  console.warn("[windows-app-audio] Compilation failed.");
  console.warn("[windows-app-audio] Call transcripts will be unavailable.");
  process.exit(0);
}

log(`Built ${outputPath}`);

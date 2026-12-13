#!/usr/bin/env node
/**
 * Watches which network connections a process tree holds, for
 * tests/e2e/local-only-network.measure.ts. Windows only.
 *
 *   node connection-sampler.cjs <rootPid> <outDir>
 *
 * Runs as its own process so the app's work cannot starve it: an in-process
 * sampler once went blind for 1.3 s exactly while the Whisper engine started.
 *
 * Two loops:
 * - One long-lived PowerShell prints the whole process table (pid, parent,
 *   name) as fast as it can. Every pid ever seen is kept, so a process that
 *   came and went still counts as part of the tree afterwards.
 * - `netstat -ano` runs back to back. Each sample keeps the rows of every pid
 *   that is in the tree, or that the process table has not shown yet. That
 *   second set is what closes the lag: a just-started engine's connections are
 *   kept and attributed later, instead of being dropped because the process
 *   table had not caught up.
 *
 * The sampler and everything it starts are left out of the tree.
 * Told to stop (a "stop" message, or SIGINT), it writes samples.jsonl and
 * processes.json to <outDir> and exits. Process ids are reused, so the tree is
 * built from instances (pid plus start time); see process-tree.cjs.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { keyOf, instanceAt, treeOf } = require("./process-tree.cjs");

const [rootPid, outDir] = [Number(process.argv[2]), process.argv[3]];
if (!Number.isInteger(rootPid) || !outDir) {
  console.error("usage: connection-sampler.cjs <rootPid> <outDir>");
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true });

/** "pid@created" -> instance, for every process seen during the run. */
const processes = new Map();
/** The tree as of the newest process table; rebuilt when a table arrives. */
let current = { tree: new Set(), byPid: new Map() };
let latestPids = new Set();
let snapshots = 0;

const PS_LOOP =
  "$ErrorActionPreference='SilentlyContinue';" +
  "while ($true) {" +
  " $rows = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate |" +
  "  ForEach-Object { '{0},{1},{2},{3}' -f $_.ProcessId,$_.ParentProcessId,$(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }),$_.Name };" +
  " [Console]::Out.WriteLine('SNAP ' + ($rows -join '|'));" +
  " [Console]::Out.Flush()" +
  "}";

const ps = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", PS_LOOP], {
  stdio: ["ignore", "pipe", "ignore"],
  windowsHide: true,
});
let psBuffer = "";
ps.stdout.setEncoding("utf8");
ps.stdout.on("data", (chunk) => {
  psBuffer += chunk;
  let newline;
  while ((newline = psBuffer.indexOf("\n")) >= 0) {
    const line = psBuffer.slice(0, newline).trim();
    psBuffer = psBuffer.slice(newline + 1);
    if (!line.startsWith("SNAP ")) continue;
    const at = Date.now();
    const pids = new Set();
    for (const entry of line.slice(5).split("|")) {
      const [pid, ppid, fileTime, ...nameParts] = entry.split(",");
      const p = Number(pid);
      if (!Number.isInteger(p)) continue;
      pids.add(p);
      const instance = {
        pid: p,
        ppid: Number(ppid),
        // FILETIME counts 100 ns steps from 1601; this turns it into Unix ms.
        created: Math.round(Number(fileTime) / 10_000 - 11_644_473_600_000),
        name: nameParts.join(","),
        firstSeen: at,
        lastSeen: at,
      };
      const known = processes.get(keyOf(instance));
      if (known) known.lastSeen = at;
      else processes.set(keyOf(instance), instance);
    }
    latestPids = pids;
    current = treeOf([...processes.values()], rootPid, process.pid);
    snapshots += 1;
  }
});

/**
 * A busy engine competes with the watcher for the CPU, and every millisecond
 * netstat waits is a millisecond nobody is looking. The watcher and each
 * netstat run at high priority, which Windows allows without elevation.
 */
function raisePriority(pid) {
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_HIGH);
  } catch {
    // Not allowed on this machine: the gaps in the record will show it.
  }
}

function runNetstat() {
  return new Promise((resolve, reject) => {
    const child = spawn("netstat", ["-ano"], { windowsHide: true });
    if (child.pid) raisePriority(child.pid);
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(Buffer.concat(chunks).toString("utf8"))
        : reject(new Error(`netstat ${code}`))
    );
  });
}

async function sampleConnections() {
  const raw = await runNetstat();
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts[0] !== "TCP" && parts[0] !== "UDP") continue;
    const pid = Number(parts[parts.length - 1]);
    if (!Number.isInteger(pid)) continue;
    rows.push({
      proto: parts[0],
      local: parts[1],
      remote: parts[2],
      // TCP rows carry a state column before the pid; UDP rows do not.
      state: parts[0] === "TCP" ? parts[3] : "",
      pid,
    });
  }
  return rows;
}

const samples = fs.createWriteStream(path.join(outDir, "samples.jsonl"));
let running = true;
const stop = () => {
  running = false;
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
// The parent ends this process with a message on Windows, where SIGTERM from
// child.kill() is a hard kill that would lose the files.
process.on("message", (m) => m === "stop" && stop());

async function main() {
  raisePriority(process.pid);
  // Wait for the first process table, so the very first sample can be filtered.
  const deadline = Date.now() + 20_000;
  while (snapshots === 0) {
    if (Date.now() > deadline) throw new Error("process table never arrived");
    await new Promise((r) => setTimeout(r, 20));
  }
  process.send?.("ready");

  while (running) {
    const at = Date.now();
    let rows;
    try {
      rows = await sampleConnections();
    } catch {
      await new Promise((r) => setImmediate(r));
      continue;
    }
    const { tree, byPid } = current;
    const kept = rows.filter((row) => {
      const instance = instanceAt(byPid, row.pid, at);
      return (instance && tree.has(keyOf(instance))) || !latestPids.has(row.pid);
    });
    samples.write(`${JSON.stringify({ at, rows: kept })}\n`);
    // Let the PowerShell output in between samples.
    await new Promise((r) => setImmediate(r));
  }

  ps.kill();
  await new Promise((r) => samples.end(r));
  fs.writeFileSync(
    path.join(outDir, "processes.json"),
    JSON.stringify({
      rootPid,
      samplerPid: process.pid,
      snapshots,
      processes: [...processes.values()],
    })
  );
  process.exit(0);
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});

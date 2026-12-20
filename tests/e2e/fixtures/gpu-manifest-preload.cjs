/**
 * Loaded into the app's main process before main.js (Electron's -r switch),
 * so it sees the very first request of a launch.
 *
 * - Counts every request for the GPU engine's version file and answers it
 *   here, so no run reaches the update server.
 * - Answers the hardware detector's commands as a PC with or without an NVIDIA
 *   card would (PT_E2E_GPU), so the machine running the test decides nothing.
 */
const childProcess = require("node:child_process");

const realFetch = globalThis.fetch;
globalThis.__ptManifestRequests = 0;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input?.url || String(input);
  if (!url.includes("latest-cuda.json")) return realFetch(input, init);
  globalThis.__ptManifestRequests += 1;
  return new Response(JSON.stringify({ version: process.env.PT_E2E_MANIFEST_VERSION }));
};

const nvidia = process.env.PT_E2E_GPU === "nvidia";
const card = nvidia ? "NVIDIA GeForce RTX 3060" : "AMD Radeon(TM) Graphics";
const ANSWERS = [
  ["nvidia-smi", nvidia ? `${card}, 12288 MiB, 566.36` : null],
  ["rocm-smi", null],
  ["win32_VideoController", `Node,AdapterRAM,DriverVersion,Name\r\nPC,4293918720,32.0,${card}`],
  ["lspci", `01:00.0 VGA compatible controller: ${card}`],
];

const realExec = childProcess.exec;
childProcess.exec = (command, options, callback) => {
  const answer = ANSWERS.find(([part]) => String(command).includes(part));
  if (!answer) return realExec(command, options, callback);
  const done = typeof options === "function" ? options : callback;
  setImmediate(() =>
    answer[1] === null ? done(new Error(`${answer[0]} not found`), "", "") : done(null, answer[1], "")
  );
  return undefined;
};

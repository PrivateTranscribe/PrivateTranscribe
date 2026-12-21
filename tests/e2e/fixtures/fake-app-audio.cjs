// A stand-in for windows-app-audio.exe in the call specs: writes a WAV file to
// stdout at the speed of real sound, the way the helper writes what an app plays.
//
//   node fake-app-audio.cjs <file.wav> <endMs> <closedFile>
//
// The file comes up to `endMs`, then silence until `closedFile` exists, which is
// the app being closed. Nothing is played.

const fs = require("node:fs");
const { parseWavPcmInfo } = require("../../../src/helpers/wavPcm");

const BYTES_PER_MS = 32;
const [wav, endMs, closedFile] = process.argv.slice(2);

const file = fs.readFileSync(wav);
const { sampleRate, channels, dataOffset } = parseWavPcmInfo(file);
if (sampleRate !== 16000 || channels !== 1) throw new Error(`${wav} is not 16 kHz mono`);
const sound = file.subarray(dataOffset, dataOffset + endMs * BYTES_PER_MS);

const status = (message, done) => process.stderr.write(`${JSON.stringify(message)}\n`, done);
const startedAt = performance.now();
let sent = 0;
status({ event: "started", pid: process.pid });
setInterval(() => {
  if (fs.existsSync(closedFile)) {
    status({ event: "ended", reason: "app-closed" }, () => process.exit(0));
    return;
  }
  const due = Math.floor(performance.now() - startedAt) * BYTES_PER_MS;
  const piece = Buffer.alloc(due - sent);
  sound.copy(piece, 0, sent, due);
  sent = due;
  process.stdout.write(piece);
}, 20);
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));

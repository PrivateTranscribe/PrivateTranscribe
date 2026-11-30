import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";

/**
 * A download whose bytes had all arrived but that never reached its rename,
 * because it was cancelled or the app quit while the finished file was being
 * checked against its SHA-256, kept a complete .tmp for resume. The next
 * attempt asked for the bytes after its end, the host answered 416 (Hugging
 * Face and its CDN both do), and the download failed with "HTTP 416" after
 * deleting the finished file.
 */

vi.mock("../../../src/helpers/debugLogger", () => ({
  default: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
  info: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
}));

const CONTENT = Buffer.from("a finished model file, every byte of it");
const SHA256 = crypto.createHash("sha256").update(CONTENT).digest("hex");

let server: http.Server | null = null;
let tmpDir: string;
let downloadFile: (...args: any[]) => Promise<string>;

beforeEach(() => {
  vi.resetModules();
  downloadFile = require("../../../src/helpers/downloadUtils").downloadFile;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-dl-complete-"));
});

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/**
 * Serves CONTENT with Range support. A range that starts at or past the end
 * gets 416, with Content-Range unless `bareRangeError` (the CDN behind
 * Hugging Face sends none).
 */
function startHost({ bareRangeError = false } = {}): Promise<{ port: number; gets: string[] }> {
  const gets: string[] = [];
  server = http.createServer((req, res) => {
    const range = req.headers["range"];
    if (req.method === "GET") gets.push(range ? String(range) : "full");
    if (!range) {
      res.writeHead(200, { "content-length": String(CONTENT.length) });
      res.end(req.method === "HEAD" ? undefined : CONTENT);
      return;
    }
    const offset = parseInt(String(range).replace(/^bytes=/, ""), 10);
    if (offset >= CONTENT.length) {
      res.writeHead(
        416,
        bareRangeError ? {} : { "content-range": `bytes */${CONTENT.length}` }
      );
      res.end();
      return;
    }
    const slice = CONTENT.subarray(offset);
    res.writeHead(206, {
      "content-range": `bytes ${offset}-${CONTENT.length - 1}/${CONTENT.length}`,
      "content-length": String(slice.length),
    });
    res.end(slice);
  });
  return new Promise((resolve) => {
    server!.listen(0, "127.0.0.1", () => {
      resolve({ port: (server!.address() as { port: number }).port, gets });
    });
  });
}

describe("download resumed from a .tmp that already holds every byte", () => {
  it("finishes from the .tmp when the host answers 416 with its size", async () => {
    const { port } = await startHost();
    const destPath = path.join(tmpDir, "model.bin");
    fs.writeFileSync(`${destPath}.tmp`, CONTENT);

    await downloadFile(`http://127.0.0.1:${port}/file`, destPath, {
      sha256: SHA256,
      maxRetries: 0,
    });

    expect(fs.readFileSync(destPath)).toEqual(CONTENT);
    expect(fs.existsSync(`${destPath}.tmp`)).toBe(false);
  });

  it("finishes from the .tmp when the 416 carries no size but the HEAD did", async () => {
    const { port, gets } = await startHost({ bareRangeError: true });
    const destPath = path.join(tmpDir, "model.bin");
    fs.writeFileSync(`${destPath}.tmp`, CONTENT);

    await downloadFile(`http://127.0.0.1:${port}/file`, destPath, { maxRetries: 0 });

    expect(fs.readFileSync(destPath)).toEqual(CONTENT);
    expect(gets).toEqual([`bytes=${CONTENT.length}-`]);
  });

  it("downloads again from the start when the .tmp is longer than the file", async () => {
    const { port, gets } = await startHost();
    const destPath = path.join(tmpDir, "model.bin");
    fs.writeFileSync(`${destPath}.tmp`, Buffer.concat([CONTENT, Buffer.from("junk")]));

    await downloadFile(`http://127.0.0.1:${port}/file`, destPath, {
      sha256: SHA256,
      maxRetries: 0,
    });

    expect(fs.readFileSync(destPath)).toEqual(CONTENT);
    expect(gets).toEqual([`bytes=${CONTENT.length + 4}-`, "full"]);
  });

  it("still deletes a complete .tmp that fails its checksum", async () => {
    const { port } = await startHost();
    const destPath = path.join(tmpDir, "model.bin");
    fs.writeFileSync(`${destPath}.tmp`, CONTENT);

    await expect(
      downloadFile(`http://127.0.0.1:${port}/file`, destPath, {
        sha256: "0".repeat(64),
        maxRetries: 0,
      })
    ).rejects.toMatchObject({ code: "CHECKSUM_MISMATCH" });

    expect(fs.existsSync(destPath)).toBe(false);
    expect(fs.existsSync(`${destPath}.tmp`)).toBe(false);
  });
});

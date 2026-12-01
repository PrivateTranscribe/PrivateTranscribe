/**
 * The Parakeet model arrives as four files pinned to one Hugging Face commit.
 * Each is checked for size and SHA-256, they land in a staging folder, and only
 * a complete, verified set is moved to the model folder the engine loads.
 * Real files and a local HTTP server; nothing leaves the machine.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import * as http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getPath: () => os.tmpdir(), isReady: () => false },
}));

const ParakeetManager = require("../../../src/helpers/parakeet");
const { REQUIRED_MODEL_FILES } = require("../../../src/helpers/parakeetClient");
const registry = require("../../../src/models/modelRegistryData.json");

const MODEL = "parakeet-tdt-0.6b-v3";
// The August 2025 export that the old sherpa-onnx archive held. Its successor
// ed5d7456 is a re-export with different weights and must not be pinned.
const PINNED_REVISION = "2bda32ec70b097a55adaa07d9a7173915b43cc78";
const SHA256 = /^[a-f0-9]{64}$/;

const sha256Of = (data: Buffer) => createHash("sha256").update(data).digest("hex");

type Behaviour = "serve" | "tampered" | "hang" | "missing";
type FixtureFile = { relPath: string; url: string; bytes: number; sha256: string };

const CONTENT: Record<string, Buffer> = Object.fromEntries(
  REQUIRED_MODEL_FILES.map((name: string, index: number) => [
    name,
    Buffer.alloc(2048 * (index + 1), `${name} weights `),
  ])
);

let tmpDir: string;
let server: http.Server | null = null;
let behaviour: Record<string, Behaviour> = {};
let getRequests: string[] = [];
let hungResponses: http.ServerResponse[] = [];
let onHang: (() => void) | null = null;

async function startServer(): Promise<string> {
  server = http.createServer((req, res) => {
    const name = decodeURIComponent((req.url || "/").slice(1));
    const content = CONTENT[name];
    const mode = behaviour[name] ?? "serve";
    if (req.method === "GET") getRequests.push(name);
    if (!content || mode === "missing") {
      res.writeHead(404);
      res.end();
      return;
    }
    const body = mode === "tampered" ? Buffer.alloc(content.length, "tampered ") : content;
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-length": String(body.length) });
      res.end();
      return;
    }
    if (mode === "hang") {
      // Half the file, then silence, so the download is in flight when it is cancelled.
      res.writeHead(200, { "content-length": String(body.length) });
      res.write(body.subarray(0, body.length / 2));
      hungResponses.push(res);
      onHang?.();
      return;
    }
    const range = /bytes=(\d+)-/.exec(String(req.headers.range || ""));
    if (range) {
      const offset = Number(range[1]);
      res.writeHead(206, {
        "content-range": `bytes ${offset}-${body.length - 1}/${body.length}`,
        "content-length": String(body.length - offset),
      });
      res.end(body.subarray(offset));
      return;
    }
    res.writeHead(200, { "content-length": String(body.length) });
    res.end(body);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server!.address() as { port: number };
  return `http://127.0.0.1:${port}`;
}

/** A manager that installs into `tmpDir` from the local server instead of Hugging Face. */
async function makeManager(overrides: Partial<Record<string, Partial<FixtureFile>>> = {}) {
  const base = await startServer();
  const files: FixtureFile[] = REQUIRED_MODEL_FILES.map((relPath: string) => ({
    relPath,
    url: `${base}/${relPath}`,
    bytes: CONTENT[relPath].length,
    sha256: sha256Of(CONTENT[relPath]),
    ...overrides[relPath],
  }));
  const manager = new ParakeetManager();
  manager.getModelsDir = () => tmpDir;
  manager.getModelFiles = () => files;
  return { manager, files };
}

const modelDir = () => path.join(tmpDir, MODEL);
const leftovers = () => (fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir) : []);

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-parakeet-download-"));
  behaviour = {};
  getRequests = [];
  hungResponses = [];
  onHang = null;
});

afterEach(async () => {
  for (const res of hungResponses) res.destroy();
  if (server) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("the Parakeet registry entry", () => {
  const entry = registry.parakeetModels[MODEL];

  it("pins one Hugging Face commit of the August 2025 export", () => {
    expect(entry.hfRepo).toBe("csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8");
    expect(entry.hfRevision).toBe(PINNED_REVISION);
  });

  it("lists exactly the files the engine needs, each with its commit URL, size and hash", () => {
    expect(entry.files.map((file: FixtureFile) => file.relPath).sort()).toEqual(
      [...REQUIRED_MODEL_FILES].sort()
    );
    for (const file of entry.files as FixtureFile[]) {
      expect(file.url).toBe(
        `https://huggingface.co/${entry.hfRepo}/resolve/${entry.hfRevision}/${file.relPath}`
      );
      expect(Number.isSafeInteger(file.bytes) && file.bytes > 0).toBe(true);
      expect(file.sha256).toMatch(SHA256);
    }
  });

  it("no longer carries the archive fields", () => {
    expect(entry).not.toHaveProperty("downloadUrl");
    expect(entry).not.toHaveProperty("sha256");
    expect(entry).not.toHaveProperty("extractDir");
  });

  it("is what the manager downloads", () => {
    expect(new ParakeetManager().getModelFiles(MODEL)).toEqual(entry.files);
  });
});

describe("downloadParakeetModel", () => {
  it("installs every verified file into the model folder and leaves nothing else", async () => {
    const { manager, files } = await makeManager();
    // A partial download from the archive this replaced.
    fs.writeFileSync(path.join(tmpDir, `${MODEL}.tar.bz2.tmp`), "half an archive");
    const events: Array<{ type: string; downloaded_bytes?: number; total_bytes?: number }> = [];

    const result = await manager.downloadParakeetModel(MODEL, (event: (typeof events)[0]) =>
      events.push(event)
    );

    expect(result).toMatchObject({ model: MODEL, downloaded: true, success: true });
    for (const file of files) {
      expect(fs.readFileSync(path.join(modelDir(), file.relPath))).toEqual(CONTENT[file.relPath]);
    }
    expect(manager.isModelDownloaded(MODEL)).toBe(true);
    expect(leftovers()).toEqual([MODEL]);
    expect(fs.readdirSync(modelDir()).sort()).toEqual([...REQUIRED_MODEL_FILES].sort());

    // One bar across all four files.
    const total = files.reduce((sum, file) => sum + file.bytes, 0);
    const progress = events.filter((event) => event.type === "progress");
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.every((event) => event.total_bytes === total)).toBe(true);
    expect(progress.at(-1)!.downloaded_bytes).toBe(total);
    expect(events.at(-1)!.type).toBe("complete");
  });

  it.each(["Søren", "Ωmega", "李雷"])("installs under a user folder named %s", async (name) => {
    // The archive went through tar.exe, which lost such names; plain Node file calls keep them.
    const { manager } = await makeManager();
    const models = path.join(
      tmpDir,
      "Users",
      name,
      ".cache",
      "PrivateTranscribe",
      "parakeet-models"
    );
    manager.getModelsDir = () => models;

    await manager.downloadParakeetModel(MODEL);

    expect(manager.isModelDownloaded(MODEL)).toBe(true);
    expect(fs.readdirSync(models)).toEqual([MODEL]);
  });

  it("refuses a file whose SHA-256 does not match its pin and installs nothing", async () => {
    const { manager } = await makeManager();
    behaviour["decoder.int8.onnx"] = "tampered";

    await expect(manager.downloadParakeetModel(MODEL)).rejects.toMatchObject({
      code: "CHECKSUM_MISMATCH",
    });

    expect(fs.existsSync(modelDir())).toBe(false);
    expect(manager.isModelDownloaded(MODEL)).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it("refuses a file whose size does not match its pin, even when the hash does", async () => {
    // A registry typo in bytes must stop the install, not slip past it.
    const { manager } = await makeManager({
      "joiner.int8.onnx": { bytes: CONTENT["joiner.int8.onnx"].length + 1 },
    });

    await expect(manager.downloadParakeetModel(MODEL)).rejects.toMatchObject({
      code: "SIZE_MISMATCH",
    });

    expect(fs.existsSync(modelDir())).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it("installs nothing when a file cannot be fetched", async () => {
    const { manager } = await makeManager();
    behaviour["tokens.txt"] = "missing";

    await expect(manager.downloadParakeetModel(MODEL)).rejects.toMatchObject({ statusCode: 404 });

    expect(fs.existsSync(modelDir())).toBe(false);
    expect(manager.isModelDownloaded(MODEL)).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it("leaves no model folder after a cancel, and the next try resumes and completes", async () => {
    const { manager } = await makeManager();
    behaviour["decoder.int8.onnx"] = "hang";
    onHang = () => manager.cancelDownload();

    await expect(manager.downloadParakeetModel(MODEL)).rejects.toThrow(
      "Download interrupted by user"
    );

    expect(fs.existsSync(modelDir())).toBe(false);
    expect(manager.isModelDownloaded(MODEL)).toBe(false);
    // Only the staging folder stays, so a retry need not fetch the finished files again.
    expect(leftovers()).toEqual([`temp-download-${MODEL}`]);

    behaviour = {};
    const before = getRequests.length;
    await manager.downloadParakeetModel(MODEL);

    expect(manager.isModelDownloaded(MODEL)).toBe(true);
    expect(leftovers()).toEqual([MODEL]);
    const fetchedAgain = getRequests.slice(before);
    expect(fetchedAgain).not.toContain(REQUIRED_MODEL_FILES[0]);
    expect(fetchedAgain).toContain("decoder.int8.onnx");
  });

  it("checks a file left in staging again before it is used", async () => {
    const { manager } = await makeManager();
    const staging = path.join(tmpDir, `temp-download-${MODEL}`);
    fs.mkdirSync(staging);
    // Right size, wrong bytes: a leftover must not skip the hash check.
    fs.writeFileSync(
      path.join(staging, "encoder.int8.onnx"),
      Buffer.alloc(CONTENT["encoder.int8.onnx"].length, "stale ")
    );

    await manager.downloadParakeetModel(MODEL);

    expect(getRequests).toContain("encoder.int8.onnx");
    expect(fs.readFileSync(path.join(modelDir(), "encoder.int8.onnx"))).toEqual(
      CONTENT["encoder.int8.onnx"]
    );
  });

  it("never downloads over a model that is already installed", async () => {
    const { manager } = await makeManager();
    fs.mkdirSync(modelDir());
    for (const name of REQUIRED_MODEL_FILES) {
      fs.writeFileSync(path.join(modelDir(), name), "installed from the old archive");
    }

    const result = await manager.downloadParakeetModel(MODEL);

    expect(result).toMatchObject({ downloaded: true, success: true });
    expect(getRequests).toEqual([]);
    expect(fs.readFileSync(path.join(modelDir(), "tokens.txt"), "utf8")).toBe(
      "installed from the old archive"
    );
  });

  it("replaces an incomplete model folder with the verified set", async () => {
    const { manager } = await makeManager();
    fs.mkdirSync(modelDir());
    fs.writeFileSync(path.join(modelDir(), "tokens.txt"), "half an install");

    await manager.downloadParakeetModel(MODEL);

    expect(fs.readFileSync(path.join(modelDir(), "tokens.txt"))).toEqual(CONTENT["tokens.txt"]);
    expect(manager.isModelDownloaded(MODEL)).toBe(true);
  });
});

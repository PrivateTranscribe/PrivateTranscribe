import { execFileSync } from "child_process";
import { createHash } from "crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { createServer } from "http";
import type { AddressInfo } from "net";
import { tmpdir } from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: {
    getPath: () => tmpdir(),
    isReady: () => false,
  },
}));

const GpuBinaryManager = require("../../../src/helpers/gpuBinaryManager");

const ENGINE = "whisper-server-win32-x64-cuda.exe";
const JULSGAARD = "CN=Julsgaard Products, O=Julsgaard Products, L=Aalborg, C=DK";
const MICROSOFT = "CN=Microsoft Windows, O=Microsoft Corporation, L=Redmond, S=Washington, C=US";

type Signature = { status: string; subject: string | null };

const realPlatform = process.platform;
const setPlatform = (value: string) => {
  Object.defineProperty(process, "platform", { value, configurable: true });
};

/** Answers each file by name, the way Windows would, and counts the calls. */
function stubSignatures(manager: any, byName: (name: string) => Signature) {
  const read = vi.fn(async (files: string[]) => files.map((file) => byName(path.basename(file))));
  manager.readAuthenticodeSignatures = read;
  return read;
}

describe("GpuBinaryManager engine signature check", () => {
  let tempDir: string;
  let binDir: string;
  let bundledDir: string;
  let enginePath: string;

  beforeEach(() => {
    setPlatform("win32");
    GpuBinaryManager._resetSignatureStateForTests();
    tempDir = mkdtempSync(path.join(tmpdir(), "pt-engine-sig-"));
    binDir = path.join(tempDir, "bin");
    mkdirSync(binDir);
    // The app's own runtime copies; empty unless a test puts one there.
    bundledDir = path.join(tempDir, "resources-bin");
    mkdirSync(bundledDir);
    vi.spyOn(GpuBinaryManager.prototype, "getBundledBinDir").mockReturnValue(bundledDir);
    enginePath = path.join(binDir, ENGINE);
    writeFileSync(enginePath, "engine");
    writeFileSync(path.join(binDir, "ggml-cuda.dll"), "ggml");
    writeFileSync(path.join(binDir, "msvcp140.dll"), "runtime");
    writeFileSync(path.join(binDir, "whisper-server-cuda-version.txt"), "v0.0.10");
  });

  afterEach(() => {
    setPlatform(realPlatform);
    vi.restoreAllMocks();
    GpuBinaryManager._resetSignatureStateForTests();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("accepts an engine signed by its publisher beside Microsoft's runtime", async () => {
    const manager = new GpuBinaryManager();
    const read = stubSignatures(manager, (name) => ({
      status: "Valid",
      subject: name === "msvcp140.dll" ? MICROSOFT : JULSGAARD,
    }));

    await expect(manager.verifyCudaEngine(enginePath)).resolves.toEqual({ ok: true });
    // The exe and every DLL Windows could load beside it, nothing else.
    expect(read.mock.calls[0][0].map((file: string) => path.basename(file))).toEqual([
      ENGINE,
      "ggml-cuda.dll",
      "msvcp140.dll",
    ]);
  });

  it("refuses an engine with an unsigned library beside it", async () => {
    const manager = new GpuBinaryManager();
    stubSignatures(manager, (name) =>
      name === "ggml-cuda.dll"
        ? { status: "NotSigned", subject: null }
        : { status: "Valid", subject: name === "msvcp140.dll" ? MICROSOFT : JULSGAARD }
    );

    const verdict = await manager.verifyCudaEngine(enginePath);

    expect(verdict).toMatchObject({ ok: false, kind: "unsigned_engine" });
    expect(verdict.file).toBe(path.join(binDir, "ggml-cuda.dll"));
    expect(verdict.message).toMatch(/ggml-cuda\.dll has no valid signature \(NotSigned\)/);
  });

  it("refuses an engine validly signed by someone else", async () => {
    const manager = new GpuBinaryManager();
    stubSignatures(manager, (name) => ({
      status: "Valid",
      subject:
        name === ENGINE
          ? "CN=Julsgaard Products Ltd, O=Someone"
          : name === "msvcp140.dll"
            ? MICROSOFT
            : JULSGAARD,
    }));

    const verdict = await manager.verifyCudaEngine(enginePath);

    expect(verdict).toMatchObject({ ok: false, kind: "unsigned_engine", file: enginePath });
    expect(verdict.message).toMatch(/signed by Julsgaard Products Ltd, not Julsgaard Products/);
  });

  it("holds the runtime to Microsoft's signature, not the engine's", async () => {
    const manager = new GpuBinaryManager();
    stubSignatures(manager, () => ({ status: "Valid", subject: JULSGAARD }));

    await expect(manager.verifyCudaEngine(enginePath)).resolves.toMatchObject({
      ok: false,
      kind: "unsigned_engine",
      file: path.join(binDir, "msvcp140.dll"),
    });
  });

  it("trusts a runtime file identical to the app's own copy without asking Windows", async () => {
    // A dev build without Visual Studio ships System32's runtime, which only a
    // Windows catalog signs; an update can drop that catalog entry.
    writeFileSync(path.join(bundledDir, "msvcp140.dll"), "runtime");
    const manager = new GpuBinaryManager();
    const read = stubSignatures(manager, (name) =>
      name === "msvcp140.dll"
        ? { status: "NotSigned", subject: null }
        : { status: "Valid", subject: JULSGAARD }
    );

    await expect(manager.verifyCudaEngine(enginePath)).resolves.toEqual({ ok: true });
    expect(read.mock.calls[0][0].map((file: string) => path.basename(file))).toEqual([
      ENGINE,
      "ggml-cuda.dll",
    ]);
  });

  it("still asks Windows about a runtime file that differs from the app's copy", async () => {
    writeFileSync(path.join(bundledDir, "msvcp140.dll"), "the app's runtime");
    const manager = new GpuBinaryManager();
    stubSignatures(manager, (name) =>
      name === "msvcp140.dll"
        ? { status: "NotSigned", subject: null }
        : { status: "Valid", subject: JULSGAARD }
    );

    await expect(manager.verifyCudaEngine(enginePath)).resolves.toMatchObject({
      ok: false,
      kind: "unsigned_engine",
      file: path.join(binDir, "msvcp140.dll"),
    });
  });

  it("keeps a verdict until a file in the engine folder changes", async () => {
    const manager = new GpuBinaryManager();
    const read = stubSignatures(manager, (name) => ({
      status: "Valid",
      subject: name === "msvcp140.dll" ? MICROSOFT : JULSGAARD,
    }));

    await manager.verifyCudaEngine(enginePath);
    // A second instance (Settings and the server each hold one) shares it.
    const other = new GpuBinaryManager();
    other.readAuthenticodeSignatures = read;
    await other.verifyCudaEngine(enginePath);
    expect(read).toHaveBeenCalledTimes(1);

    const later = new Date(Date.now() + 5_000);
    utimesSync(path.join(binDir, "ggml-cuda.dll"), later, later);
    await manager.verifyCudaEngine(enginePath);
    expect(read).toHaveBeenCalledTimes(2);

    writeFileSync(path.join(binDir, "planted.dll"), "planted");
    await manager.verifyCudaEngine(enginePath);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("shares one check between starts that ask at the same time", async () => {
    const manager = new GpuBinaryManager();
    const read = stubSignatures(manager, (name) => ({
      status: "Valid",
      subject: name === "msvcp140.dll" ? MICROSOFT : JULSGAARD,
    }));

    const results = await Promise.all([
      manager.verifyCudaEngine(enginePath),
      manager.verifyCudaEngine(enginePath),
    ]);

    expect(results).toEqual([{ ok: true }, { ok: true }]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("reports a check Windows could not run, and asks again next time", async () => {
    const manager = new GpuBinaryManager();
    manager.readAuthenticodeSignatures = vi
      .fn()
      .mockRejectedValueOnce(new Error("spawn powershell.exe ENOENT"))
      .mockImplementation(async (files: string[]) =>
        files.map((file) => ({
          status: "Valid",
          subject: path.basename(file) === "msvcp140.dll" ? MICROSOFT : JULSGAARD,
        }))
      );

    await expect(manager.verifyCudaEngine(enginePath)).resolves.toMatchObject({
      ok: false,
      kind: "engine_check_failed",
    });
    await expect(manager.verifyCudaEngine(enginePath)).resolves.toEqual({ ok: true });
  });

  it("skips the check where Authenticode does not exist", async () => {
    setPlatform("linux");
    const manager = new GpuBinaryManager();
    const read = stubSignatures(manager, () => ({ status: "NotSigned", subject: null }));

    await expect(manager.verifyCudaEngine(enginePath)).resolves.toMatchObject({ ok: true });
    expect(read).not.toHaveBeenCalled();
  });
});

describe("GpuBinaryManager engine install signature check", () => {
  let tempDir: string;
  let binDir: string;
  let server: ReturnType<typeof createServer> | null = null;

  beforeEach(() => {
    setPlatform("win32");
    GpuBinaryManager._resetSignatureStateForTests();
    tempDir = mkdtempSync(path.join(tmpdir(), "pt-engine-install-"));
    binDir = path.join(tempDir, "bin");
    mkdirSync(binDir);
  });

  afterEach(async () => {
    setPlatform(realPlatform);
    vi.restoreAllMocks();
    GpuBinaryManager._resetSignatureStateForTests();
    if (server) await new Promise((resolve) => server!.close(resolve));
    server = null;
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** A package big enough to pass the size checks, served with its real hash pinned. */
  async function servePackage(manager: any) {
    const files: Array<{ name: string; content: Buffer }> = [
      { name: ENGINE, content: Buffer.alloc(200_000, 1) },
      { name: "ggml-cuda.dll", content: Buffer.alloc(11_000_000, 2) },
    ];
    const zip = buildStoreOnlyZip(files);
    server = createServer((_req, res) => {
      res.writeHead(200, { "content-length": zip.length });
      res.end(zip);
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    manager.getBinDir = () => binDir;
    return {
      ...GpuBinaryManager.CUDA_BINARIES["win32-x64"],
      remoteUrl: `http://127.0.0.1:${port}/${ENGINE}.zip`,
      sha256: createHash("sha256").update(zip).digest("hex"),
    };
  }

  it("does not install a package whose files fail the signature check", async () => {
    const manager = new GpuBinaryManager();
    const spec = await servePackage(manager);
    stubSignatures(manager, () => ({ status: "HashMismatch", subject: JULSGAARD }));

    const result = await manager._runCudaDownload(spec);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/signature check/);
    expect(readdirSync(binDir)).toEqual([]);
  });

  it("removes libraries an older engine left behind, keeping the app's runtime", async () => {
    writeFileSync(path.join(binDir, "ggml-old-backend.dll"), "from v0.0.9");
    writeFileSync(path.join(binDir, "msvcp140.dll"), "runtime");
    const manager = new GpuBinaryManager();
    const spec = await servePackage(manager);
    const read = stubSignatures(manager, (name) => ({
      status: "Valid",
      subject: name === "msvcp140.dll" ? MICROSOFT : JULSGAARD,
    }));

    const result = await manager._runCudaDownload(spec);

    expect(result).toEqual({ success: true, binaryPath: path.join(binDir, ENGINE) });
    expect(existsSync(path.join(binDir, "ggml-old-backend.dll"))).toBe(false);
    expect(existsSync(path.join(binDir, "msvcp140.dll"))).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    // The verdict from the install serves the first start.
    await expect(manager.verifyCudaEngine(path.join(binDir, ENGINE))).resolves.toEqual({
      ok: true,
    });
    expect(read).toHaveBeenCalledTimes(1);
  });
});

// Real PowerShell, real Authenticode: only where Windows can answer.
describe.runIf(realPlatform === "win32")(
  "GpuBinaryManager engine signature check on Windows",
  () => {
    let tempDir: string;

    beforeEach(() => {
      GpuBinaryManager._resetSignatureStateForTests();
      // A user folder outside ASCII or with a quote must reach the cmdlet intact.
      tempDir = mkdtempSync(path.join(tmpdir(), "pt-sig-Søren's "));
    });

    afterEach(() => {
      GpuBinaryManager._resetSignatureStateForTests();
      rmSync(tempDir, { recursive: true, force: true });
    });

    it("refuses an unsigned engine", async () => {
      const enginePath = path.join(tempDir, ENGINE);
      writeFileSync(enginePath, "MZ not really an engine");

      const verdict = await new GpuBinaryManager().verifyCudaEngine(enginePath);

      expect(verdict).toMatchObject({ ok: false, kind: "unsigned_engine", file: enginePath });
      // Windows answers UnknownError for a file that is not a real PE image.
      expect(verdict.message).toMatch(/no valid signature \((NotSigned|UnknownError)\)/);
    }, 60_000);

    it("refuses an exe that Windows trusts but another publisher signed", async () => {
      const enginePath = path.join(tempDir, ENGINE);
      copyFileSync(
        path.join(
          process.env.SystemRoot || "C:\\Windows",
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe"
        ),
        enginePath
      );

      const verdict = await new GpuBinaryManager().verifyCudaEngine(enginePath);

      expect(verdict).toMatchObject({ ok: false, kind: "unsigned_engine", file: enginePath });
      expect(verdict.message).toMatch(/signed by Microsoft Windows, not Julsgaard Products/);
    }, 60_000);

    it("answers under PowerShell's Constrained Language Mode", () => {
      // WDAC and AppLocker PCs run PowerShell locked down: no .NET property
      // setters, method calls or type casts outside the core types.
      const unsigned = path.join(tempDir, "unsigned.dll");
      writeFileSync(unsigned, "MZ not really a library");
      const powershell = path.join(
        process.env.SystemRoot || "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe"
      );
      const script =
        "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'; " +
        GpuBinaryManager.SIGNATURE_SCRIPT;

      const stdout = execFileSync(
        powershell,
        ["-NoProfile", "-NonInteractive", "-Command", script],
        {
          env: { ...process.env, PT_ENGINE_FILES: JSON.stringify([unsigned, powershell]) },
          encoding: "utf8",
          windowsHide: true,
        }
      );

      const results = stdout
        .split(/\r?\n/)
        .filter((line) => line.trim())
        .map((line) => GpuBinaryManager.readSignatureLine(line));
      expect(results).toHaveLength(2);
      expect(results[0].status).toMatch(/^(NotSigned|UnknownError)$/);
      expect(results[1]).toMatchObject({ status: "Valid" });
      expect(results[1].subject).toContain("O=Microsoft Corporation");
    }, 60_000);
  }
);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1)
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[i] = value >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let value = 0xffffffff;
  for (const byte of buffer) value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

function buildStoreOnlyZip(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const { name, content } of entries) {
    const nameBuffer = Buffer.from(name);
    const checksum = crc32(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(content.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(content.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuffer, content);
    centrals.push(central, nameBuffer);
    offset += local.length + nameBuffer.length + content.length;
  }
  const centralSize = centrals.reduce((total, chunk) => total + chunk.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

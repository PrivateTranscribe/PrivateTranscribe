import childProcess from "child_process";
import { createHash } from "crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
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
// Subjects and issuers as authenticodeSigner's describeCertificate writes them.
const JULSGAARD = {
  subject: "C=DK\nL=Aalborg\nO=Julsgaard Products\nCN=Julsgaard Products",
  issuer: "C=US\nO=Microsoft Corporation\nCN=Microsoft ID Verified CS AOC CA 03",
};
const MICROSOFT = {
  subject: "C=US\nST=Washington\nL=Redmond\nO=Microsoft Corporation\nCN=Microsoft Windows",
  issuer:
    "C=US\nST=Washington\nL=Redmond\nO=Microsoft Corporation\nCN=Microsoft Windows Production PCA 2011",
};
const UNSIGNED = { status: "NotSigned", subject: null, issuer: null };

type Signature = { status: string; subject: string | null; issuer: string | null };

const valid = (signer: { subject: string; issuer: string }): Signature => ({
  status: "Valid",
  ...signer,
});
/** What Windows says about a genuine engine folder. */
const genuine = (name: string) => valid(name === "msvcp140.dll" ? MICROSOFT : JULSGAARD);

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
    const read = stubSignatures(manager, genuine);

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
    stubSignatures(manager, (name) => (name === "ggml-cuda.dll" ? UNSIGNED : genuine(name)));

    const verdict = await manager.verifyCudaEngine(enginePath);

    expect(verdict).toMatchObject({ ok: false, kind: "unsigned_engine" });
    expect(verdict.file).toBe(path.join(binDir, "ggml-cuda.dll"));
    expect(verdict.message).toMatch(/ggml-cuda\.dll has no valid signature \(NotSigned\)/);
  });

  it("refuses an engine validly signed by someone else", async () => {
    const manager = new GpuBinaryManager();
    stubSignatures(manager, (name) =>
      name === ENGINE
        ? valid({ ...JULSGAARD, subject: "C=DK\nO=Someone\nCN=Julsgaard Products Ltd" })
        : genuine(name)
    );

    const verdict = await manager.verifyCudaEngine(enginePath);

    expect(verdict).toMatchObject({ ok: false, kind: "unsigned_engine", file: enginePath });
    expect(verdict.message).toMatch(/signed by Julsgaard Products Ltd, not Julsgaard Products/);
  });

  it("holds the runtime to Microsoft's signature, not the engine's", async () => {
    const manager = new GpuBinaryManager();
    stubSignatures(manager, () => valid(JULSGAARD));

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
      name === "msvcp140.dll" ? UNSIGNED : valid(JULSGAARD)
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
    stubSignatures(manager, (name) => (name === "msvcp140.dll" ? UNSIGNED : valid(JULSGAARD)));

    await expect(manager.verifyCudaEngine(enginePath)).resolves.toMatchObject({
      ok: false,
      kind: "unsigned_engine",
      file: path.join(binDir, "msvcp140.dll"),
    });
  });

  it("keeps a verdict until a file in the engine folder changes", async () => {
    const manager = new GpuBinaryManager();
    const read = stubSignatures(manager, genuine);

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
    const read = stubSignatures(manager, genuine);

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
      // What readAuthenticodeSignatures rejects with when PowerShell started
      // and then ran past its timeout.
      .mockRejectedValueOnce(
        Object.assign(new Error("Command failed: powershell.exe -NoProfile"), { blocked: false })
      )
      .mockImplementation(async (files: string[]) =>
        files.map((file) => genuine(path.basename(file)))
      );

    await expect(manager.verifyCudaEngine(enginePath)).resolves.toMatchObject({
      ok: false,
      kind: "engine_check_failed",
    });
    await expect(manager.verifyCudaEngine(enginePath)).resolves.toEqual({ ok: true });
  });

  it("calls a chain Windows could not verify a failed check, not an unsigned engine", async () => {
    // An offline or managed PC without the signing root answers NotTrusted for
    // a genuine engine. The engine still does not start, and the next start
    // asks again.
    const manager = new GpuBinaryManager();
    const read = stubSignatures(manager, (name) =>
      name === ENGINE ? { ...valid(JULSGAARD), status: "NotTrusted" } : genuine(name)
    );

    await expect(manager.verifyCudaEngine(enginePath)).resolves.toEqual({
      ok: false,
      kind: "engine_check_failed",
      file: enginePath,
      message: `${ENGINE} could not be checked by Windows (NotTrusted)`,
    });
    await manager.verifyCudaEngine(enginePath);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("lets an unsigned file decide the verdict over one Windows could not check", async () => {
    const manager = new GpuBinaryManager();
    stubSignatures(manager, (name) =>
      name === ENGINE
        ? { ...valid(JULSGAARD), status: "UnknownError" }
        : name === "ggml-cuda.dll"
          ? UNSIGNED
          : genuine(name)
    );

    await expect(manager.verifyCudaEngine(enginePath)).resolves.toMatchObject({
      ok: false,
      kind: "unsigned_engine",
      file: path.join(binDir, "ggml-cuda.dll"),
    });
  });

  it("says so when this PC will not run PowerShell at all", async () => {
    // AppLocker or WDAC refuse the process before it starts.
    const execFile = vi.spyOn(childProcess, "execFile").mockImplementation(((
      _file: string,
      _args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void
    ) => {
      callback(Object.assign(new Error("spawn UNKNOWN"), { code: "UNKNOWN" }), "", "");
    }) as any);
    const manager = new GpuBinaryManager();

    await expect(manager.verifyCudaEngine(enginePath)).resolves.toMatchObject({
      ok: false,
      kind: "engine_check_blocked",
    });

    // A PowerShell that started and failed may work next time. Its message is
    // translated, so it is never read for a reason, policy text included.
    execFile.mockImplementation(((
      _file: string,
      _args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void
    ) => {
      callback(
        Object.assign(new Error("Command failed"), { code: 1 }),
        "",
        "This program is blocked by group policy. For more information, contact your system administrator."
      );
    }) as any);
    await expect(manager.verifyCudaEngine(enginePath)).resolves.toMatchObject({
      kind: "engine_check_failed",
    });
  });

  it("calls a PowerShell that cannot be found blocked, from a real spawn", async () => {
    // A real spawn of a missing program, as on a PC whose Windows PowerShell
    // feature was removed: Node reports ENOENT in every language.
    const manager = new GpuBinaryManager();
    const realCommand = manager.signatureCommand.bind(manager);
    manager.signatureCommand = (files: string[]) => ({
      ...realCommand(files),
      file: path.join(tempDir, "no-such-powershell.exe"),
    });

    const error = await manager
      .readAuthenticodeSignatures([enginePath])
      .catch((caught: any) => caught);
    expect(error).toMatchObject({ blocked: true });
    expect(error.message).toMatch(/ENOENT/);
    await expect(manager.verifyCudaEngine(enginePath)).resolves.toMatchObject({
      ok: false,
      kind: "engine_check_blocked",
    });
  });

  it("checks a library that is a symbolic link, since Windows loads it", async (context) => {
    const target = path.join(tempDir, "elsewhere.dll");
    writeFileSync(target, "planted");
    try {
      symlinkSync(target, path.join(binDir, "linked.dll"), "file");
    } catch {
      // Creating a symbolic link needs Developer Mode or admin rights on Windows.
      context.skip();
    }
    const manager = new GpuBinaryManager();
    const read = stubSignatures(manager, (name) =>
      name === "linked.dll" ? UNSIGNED : genuine(name)
    );

    await expect(manager.verifyCudaEngine(enginePath)).resolves.toMatchObject({
      ok: false,
      kind: "unsigned_engine",
      file: path.join(binDir, "linked.dll"),
    });
    expect(read.mock.calls[0][0].map((file: string) => path.basename(file))).toContain(
      "linked.dll"
    );
  });

  it("skips the check where Authenticode does not exist", async () => {
    setPlatform("linux");
    const manager = new GpuBinaryManager();
    const read = stubSignatures(manager, () => UNSIGNED);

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
    stubSignatures(manager, () => ({ ...valid(JULSGAARD), status: "HashMismatch" }));

    const result = await manager._runCudaDownload(spec);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/signature check/);
    expect(readdirSync(binDir)).toEqual([]);
  });

  it("keeps a package its pinned hash proved when Windows could not finish the check", async () => {
    const manager = new GpuBinaryManager();
    const spec = await servePackage(manager);
    stubSignatures(manager, (name) =>
      name === ENGINE ? { ...valid(JULSGAARD), status: "NotTrusted" } : genuine(name)
    );

    const result = await manager._runCudaDownload(spec);

    expect(result).toEqual({ success: true, binaryPath: path.join(binDir, ENGINE) });
    expect(existsSync(path.join(binDir, ENGINE))).toBe(true);
    // It still starts only once a check passes.
    await expect(manager.verifyCudaEngine(path.join(binDir, ENGINE))).resolves.toMatchObject({
      ok: false,
      kind: "engine_check_failed",
    });
  });

  it("removes libraries an older engine left behind, keeping the app's runtime", async () => {
    writeFileSync(path.join(binDir, "ggml-old-backend.dll"), "from v0.0.9");
    writeFileSync(path.join(binDir, "msvcp140.dll"), "runtime");
    const manager = new GpuBinaryManager();
    const spec = await servePackage(manager);
    const read = stubSignatures(manager, genuine);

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
const WINDOWS_POWERSHELL = path.join(
  process.env.SystemRoot || "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe"
);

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

    it("refuses an engine with one byte changed", async () => {
      const enginePath = path.join(tempDir, ENGINE);
      const bytes = readFileSync(WINDOWS_POWERSHELL);
      const middle = Math.floor(bytes.length / 2);
      bytes[middle] = bytes[middle] ^ 0xff;
      writeFileSync(enginePath, bytes);

      const verdict = await new GpuBinaryManager().verifyCudaEngine(enginePath);

      expect(verdict).toMatchObject({ ok: false, kind: "unsigned_engine", file: enginePath });
      expect(verdict.message).toMatch(/no valid signature \((NotSigned|HashMismatch)\)/);
    }, 60_000);

    it("never starts a file Windows cannot read as signed code", async () => {
      const enginePath = path.join(tempDir, ENGINE);
      writeFileSync(enginePath, "MZ not really an engine");

      const verdict = await new GpuBinaryManager().verifyCudaEngine(enginePath);

      // Windows answers UnknownError for a file that is not a real PE image.
      expect(verdict).toMatchObject({ ok: false, file: enginePath });
      expect(["unsigned_engine", "engine_check_failed"]).toContain(verdict.kind);
    }, 60_000);

    it("refuses an exe that Windows trusts but another publisher signed", async () => {
      const enginePath = path.join(tempDir, ENGINE);
      copyFileSync(WINDOWS_POWERSHELL, enginePath);

      const verdict = await new GpuBinaryManager().verifyCudaEngine(enginePath);

      expect(verdict).toMatchObject({ ok: false, kind: "unsigned_engine", file: enginePath });
      expect(verdict.message).toMatch(/signed by Microsoft Windows, not Julsgaard Products/);
    }, 60_000);

    it("answers under PowerShell's Constrained Language Mode", async () => {
      // WDAC and AppLocker PCs run PowerShell locked down: no .NET property
      // setters, method calls or type casts outside the core types. The app's
      // own command, with the lock switched on first.
      const unsigned = path.join(tempDir, "unsigned.dll");
      writeFileSync(unsigned, "MZ not really a library");
      const manager = new GpuBinaryManager();
      const command = manager.signatureCommand.bind(manager);
      manager.signatureCommand = (files: string[]) => {
        const { file, args, options } = command(files);
        const script = args[args.length - 1];
        return {
          file,
          args: [
            ...args.slice(0, -1),
            `$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'; ${script}`,
          ],
          options,
        };
      };

      const results = await manager.readAuthenticodeSignatures([unsigned, WINDOWS_POWERSHELL]);

      expect(results).toHaveLength(2);
      expect(results[0]).toMatchObject({ subject: null });
      expect(results[0].status).toMatch(/^(NotSigned|UnknownError)$/);
      expect(results[1]).toMatchObject({ status: "Valid" });
      expect(results[1].subject).toContain("O=Microsoft Corporation");
      expect(results[1].issuer).toContain("O=Microsoft Corporation");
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

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

const { hasEmbeddedSignature } = require("../../../scripts/lib/pe-file");
const {
  findUnsignedLibraries,
  signBundledLibraries,
} = require("../../../scripts/lib/sign-bundled-libraries");
const {
  findSignatureProblems,
  readSignatures,
} = require("../../../scripts/check-package-signatures");

// onnxruntime-node ships every platform's files on every OS, so these also run
// on Linux CI: its own DLL is unsigned, the other two carry Microsoft's signature.
const ortBin = path.join(
  path.dirname(require.resolve("onnxruntime-node/package.json")),
  "bin",
  "napi-v3"
);
const UNSIGNED_DLL = path.join(ortBin, "win32", "x64", "onnxruntime.dll");
const MICROSOFT_DLL = path.join(ortBin, "win32", "x64", "DirectML.dll");
const MICROSOFT_NODE = path.join(ortBin, "win32", "x64", "onnxruntime_binding.node");
const MAC_NODE = path.join(ortBin, "darwin", "arm64", "onnxruntime_binding.node");
const LINUX_NODE = path.join(ortBin, "linux", "x64", "onnxruntime_binding.node");

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** An unpacked app folder: each path maps to the file to copy there. */
function unpackedApp(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-signatures-"));
  tempDirs.push(dir);
  for (const [relativePath, source] of Object.entries(files)) {
    const target = path.join(dir, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
  return dir;
}

/** A PE header and nothing else, with or without an entry for a signature. */
function peHeader({ is64, signed }: { is64: boolean; signed: boolean }): Buffer {
  const header = Buffer.alloc(512);
  header.writeUInt16LE(0x5a4d, 0);
  header.writeUInt32LE(0x80, 0x3c);
  header.writeUInt32LE(0x4550, 0x80);
  const optionalHeader = 0x80 + 24;
  header.writeUInt16LE(is64 ? 0x20b : 0x10b, optionalHeader);
  const directoryCount = optionalHeader + (is64 ? 108 : 92);
  header.writeUInt32LE(16, directoryCount);
  if (signed) {
    header.writeUInt32LE(0x1000, directoryCount + 4 + 4 * 8);
    header.writeUInt32LE(15616, directoryCount + 4 + 4 * 8 + 4);
  }
  return header;
}

describe("hasEmbeddedSignature", () => {
  test("tells a signed library from an unsigned one", () => {
    expect(hasEmbeddedSignature(fs.readFileSync(MICROSOFT_DLL))).toBe(true);
    expect(hasEmbeddedSignature(fs.readFileSync(MICROSOFT_NODE))).toBe(true);
    expect(hasEmbeddedSignature(fs.readFileSync(UNSIGNED_DLL))).toBe(false);
  });

  // The paste and hotkey helpers can be 32-bit, whose header is laid out differently.
  test.each([true, false])("reads 64-bit (%s) and 32-bit headers", (is64) => {
    expect(hasEmbeddedSignature(peHeader({ is64, signed: true }))).toBe(true);
    expect(hasEmbeddedSignature(peHeader({ is64, signed: false }))).toBe(false);
  });

  test("returns null for a macOS or Linux library", () => {
    expect(hasEmbeddedSignature(fs.readFileSync(MAC_NODE))).toBeNull();
    expect(hasEmbeddedSignature(fs.readFileSync(LINUX_NODE))).toBeNull();
  });
});

describe("signing the bundled libraries", () => {
  const app = () =>
    unpackedApp({
      "PrivateTranscribe.exe": UNSIGNED_DLL,
      "ffmpeg.dll": UNSIGNED_DLL,
      "resources/bin/vcruntime140.dll": MICROSOFT_DLL,
      "resources/app.asar.unpacked/a/binding.node": UNSIGNED_DLL,
      "resources/app.asar.unpacked/a/microsoft.node": MICROSOFT_NODE,
      "resources/app.asar.unpacked/a/linux.node": LINUX_NODE,
    });

  const packagerWith = (options: object, signIf: (file: string) => Promise<boolean>) => ({
    platformSpecificBuildOptions: {
      signAndEditExecutable: true,
      signExecutable: true,
      ...options,
    },
    signIf: vi.fn(signIf),
  });

  // electron-builder signs the .exe files itself. Microsoft's files must keep
  // Microsoft's signature: gpuBinaryManager.js refuses a Visual C++ runtime without it.
  test("picks unsigned .dll and .node files, never an .exe or a signed file", () => {
    expect(findUnsignedLibraries(app())).toEqual([
      "ffmpeg.dll",
      "resources/app.asar.unpacked/a/binding.node",
    ]);
  });

  test("signs each of them through electron-builder", async () => {
    const dir = app();
    const packager = packagerWith({}, async () => true);

    expect(await signBundledLibraries(packager, dir)).toBe(2);
    expect(packager.signIf.mock.calls.map(([file]) => file)).toEqual([
      path.join(dir, "ffmpeg.dll"),
      path.join(dir, "resources/app.asar.unpacked/a/binding.node"),
    ]);
  });

  test.each([{ signAndEditExecutable: false }, { signExecutable: false }])(
    "signs nothing in a local build (%o)",
    async (options) => {
      const packager = packagerWith(options, async () => true);

      expect(await signBundledLibraries(packager, app())).toBe(0);
      expect(packager.signIf).not.toHaveBeenCalled();
    }
  );

  test("stops the build when a file could not be signed", async () => {
    const packager = packagerWith({}, async () => false);

    await expect(signBundledLibraries(packager, app())).rejects.toThrow(/ffmpeg\.dll/);
  });

  // signIf is not documented, so an electron-builder update could change it. A
  // release would be the first to notice.
  test("electron-builder's signIf still signs a library it is given", async () => {
    // The package's index first: winPackager.js cannot be loaded on its own.
    require("app-builder-lib");
    const { WinPackager } = require("app-builder-lib/out/winPackager");
    const signed: string[] = [];
    const packager = Object.assign(Object.create(WinPackager.prototype), {
      platformSpecificBuildOptions: { signAndEditExecutable: true, signExecutable: true },
      signingQueue: Promise.resolve(true),
      _sign: async (file: string) => {
        signed.push(path.basename(file));
        return true;
      },
    });

    expect(await signBundledLibraries(packager, app())).toBe(2);
    expect(signed).toEqual(["ffmpeg.dll", "binding.node"]);
  });
});

describe("check-package-signatures", () => {
  const good = { status: "Valid", signer: "CN=Julsgaard Products", timestamped: true };
  const check = (files: Record<string, string>, answer: object = good) =>
    findSignatureProblems(unpackedApp(files), (paths: string[]) => paths.map(() => answer));

  test("passes when every file carries a valid, timestamped signature", () => {
    const { count, problems } = check({ "a.dll": MICROSOFT_DLL, "b/c.node": MICROSOFT_NODE });

    expect(count).toBe(2);
    expect(problems).toEqual([]);
  });

  test("names a file that carries no signature", () => {
    expect(check({ "a.dll": MICROSOFT_DLL, "b/c.dll": UNSIGNED_DLL }).problems).toEqual([
      "b/c.dll is not signed",
    ]);
  });

  // Windows on the build machine can vouch for a file from its own catalogs. A
  // user's PC may not have that catalog, so the file must carry its own signature.
  test("does not accept Windows' word for a file with no signature of its own", () => {
    expect(check({ "a.dll": UNSIGNED_DLL }, good).problems).toEqual(["a.dll is not signed"]);
  });

  test("finds Windows code whatever the file is called", () => {
    expect(check({ "plugin.bin": UNSIGNED_DLL }).problems).toEqual(["plugin.bin is not signed"]);
  });

  test("names a signature Windows does not accept", () => {
    const answer = { ...good, status: "HashMismatch" };
    expect(check({ "a.dll": MICROSOFT_DLL }, answer).problems).toEqual([
      "a.dll has a signature Windows does not accept (HashMismatch)",
    ]);
  });

  test("names a signature without a timestamp, which ends with its certificate", () => {
    const answer = { ...good, timestamped: false };
    expect(check({ "a.dll": MICROSOFT_DLL }, answer).problems).toEqual([
      "a.dll has a signature without a timestamp",
    ]);
  });

  test("names a macOS or Linux library, which Windows cannot check at all", () => {
    expect(check({ "a.dll": MICROSOFT_DLL, "mac.node": MAC_NODE }).problems).toEqual([
      "mac.node is not a Windows file and does not belong in this package",
    ]);
  });

  test("fails on a folder with nothing to check", () => {
    expect(check({ "readme.txt": __filename }).problems).toEqual(["found no files to check"]);
  });

  // The real question to Windows, also from a PowerShell 7 step as on GitHub's
  // runners, whose module path breaks Windows PowerShell.
  test.skipIf(process.platform !== "win32")("asks Windows about real files", () => {
    const before = process.env.PSModulePath;
    process.env.PSModulePath = "C:\\Program Files\\PowerShell\\7\\Modules";
    try {
      const [signed, unsigned] = readSignatures([MICROSOFT_DLL, UNSIGNED_DLL]);
      expect(signed).toMatchObject({ status: "Valid", timestamped: true });
      expect(signed.signer).toContain("O=Microsoft Corporation");
      expect(unsigned).toMatchObject({ status: "NotSigned", timestamped: false });
    } finally {
      process.env.PSModulePath = before;
    }
  }, 60_000);
});

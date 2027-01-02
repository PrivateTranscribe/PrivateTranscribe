/**
 * How well a saved API key is protected on this PC.
 * @module tests/unit/helpers/environmentKeyProtection
 *
 * On a Linux session with no keyring password, such as one that signs in
 * automatically, Chromium still encrypts with its fixed fallback key. The file
 * then starts "v10" (a keyring key writes "v11"), and the key is only
 * obfuscated. The API key field says so.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const EnvironmentManager = require("../../../src/helpers/environment");

let userDataDir = "";
let encryptionAvailable = true;
let prefix = "v11";
const realPlatform = process.platform;

const runtime = () => ({
  app: { getPath: () => userDataDir },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => encryptionAvailable,
    encryptStringAsync: async (plain: string) => Buffer.from(`${prefix}${plain}`, "utf8"),
    decryptStringAsync: async (buf: Buffer) => ({
      shouldReEncrypt: false,
      result: buf.toString("utf8").slice(3),
    }),
  },
});

const setPlatform = (value: string) =>
  Object.defineProperty(process, "platform", { value, configurable: true });

describe("EnvironmentManager key protection", () => {
  beforeEach(() => {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-key-protection-"));
    encryptionAvailable = true;
    prefix = "v11";
    setPlatform("linux");
    delete process.env.OPENAI_API_KEY;
  });

  afterEach(() => {
    setPlatform(realPlatform);
    fs.rmSync(userDataDir, { recursive: true, force: true });
    delete process.env.OPENAI_API_KEY;
  });

  it("is none while no key is saved", async () => {
    const manager = new EnvironmentManager(runtime());
    expect(await manager.getKeyProtection()).toBe("none");
  });

  it("is protected when the keyring encrypted the key", async () => {
    const manager = new EnvironmentManager(runtime());
    await manager.saveOpenAIKey("sk-test-only-protected");
    expect(await manager.getKeyProtection()).toBe("protected");
  });

  it("is obfuscated when Chromium's fallback key encrypted it", async () => {
    prefix = "v10";
    const manager = new EnvironmentManager(runtime());
    await manager.saveOpenAIKey("sk-test-only-fallback");
    expect(await manager.getKeyProtection()).toBe("obfuscated");
  });

  it("is obfuscated for a fallback store found at start", async () => {
    prefix = "v10";
    await new EnvironmentManager(runtime()).saveOpenAIKey("sk-test-only-fallback");
    const restarted = new EnvironmentManager(runtime());
    expect(await restarted.getOpenAIKey()).toBe("sk-test-only-fallback");
    expect(await restarted.getKeyProtection()).toBe("obfuscated");
  });

  it("is plain when no encryption was available", async () => {
    encryptionAvailable = false;
    const manager = new EnvironmentManager(runtime());
    await manager.saveOpenAIKey("sk-test-only-plain");
    expect(await manager.getKeyProtection()).toBe("plain");
  });

  it.each(["win32", "linux"])(
    "is plain on %s when encryption is gone and an older encrypted store is still there",
    async (platform) => {
      setPlatform(platform);
      await new EnvironmentManager(runtime()).saveOpenAIKey("sk-test-only-old");
      const store = path.join(userDataDir, "keys.enc");
      const before = fs.readFileSync(store);

      encryptionAvailable = false;
      const manager = new EnvironmentManager(runtime());
      expect(await manager.saveGroqKey("gsk-test-only-new")).toEqual({ success: true });

      const plain = fs.readFileSync(path.join(userDataDir, ".env"), "utf8");
      expect(plain).toContain("gsk-test-only-new");
      expect(fs.readFileSync(store)).toEqual(before);
      expect(await manager.getKeyProtection()).toBe("plain");
    }
  );

  it("is protected on Windows, where every store starts v10", async () => {
    setPlatform("win32");
    prefix = "v10";
    const manager = new EnvironmentManager(runtime());
    await manager.saveOpenAIKey("sk-test-only-windows");
    expect(await manager.getKeyProtection()).toBe("protected");
  });
});

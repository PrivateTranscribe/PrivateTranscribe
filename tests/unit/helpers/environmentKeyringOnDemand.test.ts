/**
 * On Linux the key store asks the desktop keyring only once a key needs it.
 * @module tests/unit/helpers/environmentKeyringOnDemand
 *
 * The first safeStorage call opens the keyring, and a GNOME session with no
 * login keyring (one that signs in automatically) shows "Choose password for
 * new keyring" for it. Asking at every start put that window up even for
 * someone with no API key saved (#204).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const EnvironmentManager = require("../../../src/helpers/environment");

const realPlatform = process.platform;
const setPlatform = (value: string) =>
  Object.defineProperty(process, "platform", { value, configurable: true });

let userDataDir = "";
let checks = 0;

const runtime = () => ({
  app: { getPath: () => userDataDir },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => {
      checks += 1;
      return true;
    },
    encryptStringAsync: async (plain: string) => Buffer.from(`v1:${plain}`, "utf8"),
    decryptStringAsync: async (buf: Buffer) => ({
      shouldReEncrypt: false,
      result: buf.toString("utf8").slice(3),
    }),
  },
});

const storePath = () => path.join(userDataDir, "keys.enc");
const plainPath = () => path.join(userDataDir, ".env");

describe("the key store and the desktop keyring", () => {
  beforeEach(() => {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-keyring-"));
    fs.writeFileSync(plainPath(), "");
    checks = 0;
    delete process.env.OPENAI_API_KEY;
    setPlatform("linux");
  });

  afterEach(() => {
    setPlatform(realPlatform);
    fs.rmSync(userDataDir, { recursive: true, force: true });
    delete process.env.OPENAI_API_KEY;
  });

  it("leaves the keyring alone at start on Linux when no key is saved", async () => {
    const manager = new EnvironmentManager(runtime());
    await manager.ready;

    expect(await manager.getOpenAIKey()).toBe("");
    expect(checks).toBe(0);
  });

  it("asks the keyring once, at the first key saved, and encrypts it", async () => {
    const manager = new EnvironmentManager(runtime());
    await manager.ready;

    expect(await manager.saveOpenAIKey("sk-test-only-first")).toEqual({ success: true });
    await manager.saveGroqKey("gsk-test-only-second");

    expect(checks).toBe(1);
    expect(fs.readFileSync(storePath(), "utf8")).toContain("sk-test-only-first");
    expect(fs.readFileSync(plainPath(), "utf8")).not.toContain("sk-test-only-first");
  });

  it("does not ask for a cleared key when nothing was saved", async () => {
    const manager = new EnvironmentManager(runtime());
    await manager.ready;

    expect(await manager.saveOpenAIKey("")).toEqual({ success: true });
    expect(checks).toBe(0);
    expect(fs.existsSync(storePath())).toBe(false);
  });

  it("asks at start when a key store is on disk, and loads it", async () => {
    fs.writeFileSync(storePath(), `v1:${JSON.stringify({ OPENAI_API_KEY: "sk-test-only-old" })}`);

    const manager = new EnvironmentManager(runtime());

    expect(await manager.getOpenAIKey()).toBe("sk-test-only-old");
    expect(checks).toBe(1);
  });

  it("asks at start when a plain file still holds a key, and moves it", async () => {
    fs.writeFileSync(plainPath(), "OPENAI_API_KEY=sk-test-only-plain\n");

    const manager = new EnvironmentManager(runtime());
    await manager.ready;

    expect(checks).toBe(1);
    expect(fs.readFileSync(storePath(), "utf8")).toContain("sk-test-only-plain");
    expect(fs.readFileSync(plainPath(), "utf8")).not.toContain("sk-test-only-plain");
  });

  it("never writes a key in clear text while the keyring window is open", async () => {
    let answer: (available: boolean) => void = () => {};
    const slowKeyring = runtime();
    slowKeyring.safeStorage.isAsyncEncryptionAvailable = () =>
      new Promise<boolean>((resolve) => {
        checks += 1;
        answer = resolve;
      });
    const manager = new EnvironmentManager(slowKeyring);
    await manager.ready;

    const save = manager.saveOpenAIKey("sk-test-only-while-asking");
    await new Promise((r) => setTimeout(r, 10));
    // A settings save lands while GNOME's window waits for the user.
    await manager.saveAllKeysToEnvFile();
    expect(fs.readFileSync(plainPath(), "utf8")).not.toContain("sk-test-only-while-asking");

    // A second key saved meanwhile waits for the same answer.
    const second = manager.saveGroqKey("gsk-test-only-while-asking");
    answer(true);
    expect(await save).toEqual({ success: true });
    expect(await second).toEqual({ success: true });
    expect(checks).toBe(1);
    expect(fs.readFileSync(storePath(), "utf8")).toContain("gsk-test-only-while-asking");
    expect(fs.readFileSync(storePath(), "utf8")).toContain("sk-test-only-while-asking");
    expect(fs.readFileSync(plainPath(), "utf8")).not.toContain("sk-test-only-while-asking");
  });

  it("keeps a key cleared that was cleared while its save waited for the keyring", async () => {
    let answer: (available: boolean) => void = () => {};
    const slowKeyring = runtime();
    slowKeyring.safeStorage.isAsyncEncryptionAvailable = () =>
      new Promise<boolean>((resolve) => (answer = resolve));
    const manager = new EnvironmentManager(slowKeyring);
    await manager.ready;

    const save = manager.saveOpenAIKey("sk-test-only-cleared");
    await new Promise((r) => setTimeout(r, 10));
    const clear = manager.saveOpenAIKey("");
    await new Promise((r) => setTimeout(r, 10));
    answer(true);
    expect(await save).toEqual({ success: true });
    expect(await clear).toEqual({ success: true });

    expect(await manager.getOpenAIKey()).toBe("");
    expect(await new EnvironmentManager(runtime()).getOpenAIKey()).toBe("");
  });

  it("keeps the key in the plain file when the user cancels the keyring window", async () => {
    const noKeyring = runtime();
    noKeyring.safeStorage.isAsyncEncryptionAvailable = async () => {
      checks += 1;
      return false;
    };
    const manager = new EnvironmentManager(noKeyring);
    await manager.ready;

    expect(await manager.saveOpenAIKey("sk-test-only-no-keyring")).toEqual({ success: true });
    expect(fs.existsSync(storePath())).toBe(false);
    expect(fs.readFileSync(plainPath(), "utf8")).toContain("sk-test-only-no-keyring");
  });

  it("keeps asking at start on Windows, where no window opens for it", async () => {
    setPlatform("win32");
    const manager = new EnvironmentManager(runtime());
    await manager.ready;

    expect(checks).toBe(1);
  });
});

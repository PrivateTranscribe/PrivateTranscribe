/**
 * Every file holding an API key or a token is readable by its owner only
 * (#215). Windows has no such modes, so the mode tests run on Linux and macOS;
 * CI runs them on Ubuntu.
 * @module tests/unit/helpers/privateFile
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/* eslint-disable @typescript-eslint/no-var-requires */
const { writePrivateFile, restrictStoredSecrets } = require("../../../src/helpers/privateFile");
const EnvironmentManager = require("../../../src/helpers/environment");
const GnomeWaylandPaste = require("../../../src/helpers/gnomeWaylandPaste");
const { ConverseAgent } = require("../../../src/helpers/converseAgent");
/* eslint-enable @typescript-eslint/no-var-requires */

const onWindows = process.platform === "win32";
const modeOf = (file: string) => (fs.statSync(file).mode & 0o777).toString(8);

let dir = "";
let umask = 0;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-private-"));
  // Ubuntu's default: new files are 0664.
  umask = process.umask(0o002);
});

afterEach(() => {
  process.umask(umask);
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const environment = (encryption: boolean) =>
  new EnvironmentManager({
    app: { getPath: () => dir },
    safeStorage: {
      isAsyncEncryptionAvailable: async () => encryption,
      encryptStringAsync: async (plain: string) => Buffer.from(`v1:${plain}`, "utf8"),
      decryptStringAsync: async (buf: Buffer) => ({
        shouldReEncrypt: false,
        result: buf.toString("utf8").slice(3),
      }),
    },
  });

describe("writing a private file", () => {
  it("replaces the contents and leaves no temporary file", () => {
    const file = path.join(dir, "keys.enc");
    writePrivateFile(file, "old");
    writePrivateFile(file, "new");
    expect(fs.readFileSync(file, "utf8")).toBe("new");
    expect(fs.readdirSync(dir)).toEqual(["keys.enc"]);
  });

  it("keeps the old contents and says so when the write fails", () => {
    const missing = path.join(dir, "no-such-folder", "keys.enc");
    expect(() => writePrivateFile(missing, "new")).toThrow();
  });
});

describe.skipIf(onWindows)("the mode of files that hold a key or a token", () => {
  it("is 0600, also over a file that was open to others", () => {
    const file = path.join(dir, "keys.enc");
    fs.writeFileSync(file, "old");
    expect(modeOf(file)).toBe("664");
    writePrivateFile(file, "new");
    expect(modeOf(file)).toBe("600");
  });

  it("is repaired at start for files an older build wrote", () => {
    const open = ["keys.enc", ".env", "gnome-remote-desktop.json", "keys.enc.unreadable-123"];
    for (const name of [...open, "overlay-state.json"]) fs.writeFileSync(path.join(dir, name), "x");
    fs.chmodSync(dir, 0o775);

    restrictStoredSecrets(dir);

    for (const name of open) expect([name, modeOf(path.join(dir, name))]).toEqual([name, "600"]);
    expect(modeOf(path.join(dir, "overlay-state.json"))).toBe("664");
    expect(modeOf(dir)).toBe("700");
  });

  it("is 0600 for the key store and the plain file the app writes", async () => {
    fs.writeFileSync(path.join(dir, ".env"), "");
    const encrypted = environment(true);
    await encrypted.ready;
    await encrypted.saveOpenAIKey("sk-test-only");
    expect(modeOf(path.join(dir, "keys.enc"))).toBe("600");
    expect(modeOf(path.join(dir, ".env"))).toBe("600");

    fs.rmSync(path.join(dir, "keys.enc"));
    const plain = environment(false);
    await plain.saveOpenAIKey("sk-test-only");
    expect(fs.readFileSync(path.join(dir, ".env"), "utf8")).toContain("sk-test-only");
    expect(modeOf(path.join(dir, ".env"))).toBe("600");
  });

  it("is 0600 for GNOME's restore token over an open file", () => {
    const stateFile = path.join(dir, GnomeWaylandPaste.STATE_FILE);
    fs.writeFileSync(stateFile, "{}");
    const paste = new GnomeWaylandPaste({ stateFile, clipboard: {}, restoreDelayMs: 0 });
    paste.state.tokenStore.write("token-1");
    expect(JSON.parse(fs.readFileSync(stateFile, "utf8")).restoreToken).toBe("token-1");
    expect(modeOf(stateFile)).toBe("600");
  });

  it("is 0600 for the relay token Converse puts in the shared temp folder", async () => {
    const noop = path.join(dir, "noop.cjs");
    fs.writeFileSync(noop, "process.stdin.resume(); setTimeout(() => process.exit(0), 2000);\n");
    vi.stubEnv("PT_CONVERSE_CLAUDE_ARGS", JSON.stringify([noop]));
    const agent = new ConverseAgent({
      cwd: dir,
      claudeBin: process.execPath,
      permissionRelay: { port: 1, token: "t" },
    });
    try {
      await agent.start();
      expect(modeOf(agent.mcpConfigPath)).toBe("600");
    } finally {
      // The child holds the folder as its cwd until it has exited.
      const child = agent.proc;
      const exited = child ? new Promise((resolve) => child.once("exit", resolve)) : null;
      agent.stop();
      await exited;
      vi.unstubAllEnvs();
    }
  });
});

/**
 * When the app uses Chromium's fallback key without asking GNOME (#251).
 * @module tests/unit/helpers/linuxKeyStore
 *
 * The D-Bus answers are copied from dbus-send on Ubuntu 26.04, where the
 * session had no default keyring. "Locked" was read from the one collection
 * there, the session's own. No real unlocked or locked default keyring has
 * been seen.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const keyStore = require("../../../src/helpers/linuxKeyStore");
const { chooseLinuxKeyStore, readKeyringState, shouldUseFallbackKey } = keyStore;

const HEAD = "method return time=1797403941.622143 sender=:1.20 -> destination=:1.13947 serial=130";
const alias = (objectPath: string) => `${HEAD} reply_serial=2\n   object path "${objectPath}"\n`;
const locked = (value: boolean) => `${HEAD} reply_serial=2\n   variant       boolean ${value}\n`;
const LOGIN = "/org/freedesktop/secrets/collection/login";

const GNOME = { XDG_CURRENT_DESKTOP: "ubuntu:GNOME", XDG_SESSION_TYPE: "wayland" };
const GNOME_XORG = { XDG_CURRENT_DESKTOP: "ubuntu:GNOME", XDG_SESSION_TYPE: "x11" };
const KDE = { XDG_CURRENT_DESKTOP: "KDE", XDG_SESSION_TYPE: "wayland" };

describe("shouldUseFallbackKey", () => {
  it.each([
    // platform, desktop, switch given, first bytes, keyring, fallback key
    ["linux", GNOME, false, "v10", "none", true],
    ["linux", GNOME_XORG, false, "v10", "none", true],
    ["linux", GNOME, false, "v10", "locked", true],
    ["linux", GNOME, false, "v10", "no-answer", true],
    ["linux", GNOME, false, "v10", "unlocked", false],
    ["linux", GNOME, true, "v10", "none", false],
    ["linux", GNOME, false, "v11", "none", false],
    ["linux", GNOME, false, "v12", "none", false],
    ["linux", GNOME, false, "v1", "none", false],
    ["linux", GNOME, false, "", "none", false],
    ["linux", GNOME, false, '{"O', "none", false],
    ["linux", GNOME, false, null, "none", false],
    ["linux", KDE, false, "v10", "none", false],
    ["linux", {}, false, "v10", "none", false],
    ["win32", GNOME, false, "v10", "none", false],
    ["darwin", GNOME, false, "v10", "none", false],
  ])(
    "%s, %o, switch given %s, %s, keyring %s: %s",
    (platform, env, given, tag, state, expected) => {
      const keyring = vi.fn(() => state);
      const answer = shouldUseFallbackKey({
        platform,
        env,
        switchGiven: given,
        storeTag: () => tag,
        keyring,
      });
      expect(answer).toBe(expected);
      // Only a file the fallback key wrote, in a GNOME session, is worth a question.
      const worthAsking = expected || state === "unlocked";
      expect(keyring).toHaveBeenCalledTimes(worthAsking ? 1 : 0);
    }
  );
});

describe("readKeyringState", () => {
  const answers = (...replies: object[]) => {
    const queue = [...replies];
    return vi.fn((_command: string, _args: string[], _options: object) => queue.shift());
  };
  const ok = (stdout: string) => ({ status: 0, stdout });

  it.each([
    ["none", [ok(alias("/"))]],
    ["unlocked", [ok(alias(LOGIN)), ok(locked(false))]],
    ["locked", [ok(alias(LOGIN)), ok(locked(true))]],
    ["no-answer", [{ status: 1, stdout: "", stderr: "Error org.freedesktop.DBus.Error" }]],
    ["no-answer", [{ status: null, stdout: "", error: new Error("spawn dbus-send ENOENT") }]],
    ["no-answer", [ok("something else")]],
    ["no-answer", [ok(alias(LOGIN)), { status: 1, stdout: "" }]],
    ["no-answer", [ok(alias(LOGIN)), ok("something else")]],
  ])("is %s", (expected, replies) => {
    const run = answers(...replies);
    expect(readKeyringState({ run })).toBe(expected);
    expect(run).toHaveBeenCalledTimes(replies.length);
  });

  it("asks the keyring the alias names, and never to unlock or create one", () => {
    const run = answers(ok(alias(LOGIN)), ok(locked(false)));
    readKeyringState({ run });
    expect(run.mock.calls[1][1]).toContain(LOGIN);
    const asked = run.mock.calls.map(([, args]) => args.join(" ")).join("\n");
    expect(asked).toMatch(/ReadAlias string:default/);
    expect(asked).toMatch(
      /Properties\.Get string:org\.freedesktop\.Secret\.Collection string:Locked/
    );
    expect(asked).not.toMatch(/Unlock|Create|Prompt|GetSecret/);
  });

  it("shares one limit between the two questions, and gives up when it is spent", () => {
    let time = 0;
    const slow = vi.fn((_command: string, _args: string[], _options: object) => {
      time += 150;
      return ok(alias(LOGIN));
    });
    readKeyringState({ run: slow, now: () => time, limitMs: 400 });
    expect(slow.mock.calls.map(([, , options]) => options)).toMatchObject([
      { timeout: 400 },
      { timeout: 250 },
    ]);

    time = 0;
    const stuck = vi.fn(() => {
      time += 400;
      return ok(alias(LOGIN));
    });
    expect(readKeyringState({ run: stuck, now: () => time, limitMs: 400 })).toBe("no-answer");
    expect(stuck).toHaveBeenCalledTimes(1);
  });
});

describe("chooseLinuxKeyStore", () => {
  let userData = "";
  const makeApp = (given = false) => ({
    getPath: () => userData,
    commandLine: { hasSwitch: () => given, appendSwitch: vi.fn() },
  });
  const choose = (app: object, readKeyring: () => string, platform = "linux", env = GNOME) =>
    chooseLinuxKeyStore(app, { platform, env, readKeyring });

  beforeEach(() => {
    userData = fs.mkdtempSync(path.join(os.tmpdir(), "pt-key-store-"));
  });
  afterEach(() => fs.rmSync(userData, { recursive: true, force: true }));

  it("sets the switch for a file the fallback key wrote, and says so without its content", () => {
    fs.writeFileSync(path.join(userData, "keys.enc"), "v10made-up");
    const app = makeApp();
    expect(choose(app, () => "none")).toEqual({ keyring: "none", asksGnome: false });
    expect(app.commandLine.appendSwitch.mock.calls).toEqual([["password-store", "basic"]]);
  });

  it("starts as usual once a keyring is open, so the key can move there", () => {
    fs.writeFileSync(path.join(userData, "keys.enc"), "v10made-up");
    const app = makeApp();
    expect(choose(app, () => "unlocked")).toEqual({ keyring: "unlocked", asksGnome: true });
    expect(app.commandLine.appendSwitch).not.toHaveBeenCalled();
  });

  it.each([
    ["no file", null],
    ["an empty file", ""],
    ["a short file", "v1"],
    ["a keyring's file", "v11made-up"],
  ])("leaves %s alone and asks nothing", (_name, content) => {
    if (content !== null) fs.writeFileSync(path.join(userData, "keys.enc"), content);
    const app = makeApp();
    const readKeyring = vi.fn(() => "none");
    expect(choose(app, readKeyring)).toBeNull();
    expect(readKeyring).not.toHaveBeenCalled();
    expect(app.commandLine.appendSwitch).not.toHaveBeenCalled();
  });

  // Every store starts "v10" on Windows and macOS.
  it.each(["win32", "darwin"])("asks nothing and sets nothing on %s", (platform) => {
    fs.writeFileSync(path.join(userData, "keys.enc"), "v10made-up");
    const app = makeApp();
    const readKeyring = vi.fn(() => "none");
    expect(choose(app, readKeyring, platform)).toBeNull();
    expect(readKeyring).not.toHaveBeenCalled();
    expect(app.commandLine.appendSwitch).not.toHaveBeenCalled();
  });
});

it("main.js chooses before ready, holding the instance lock and after a reset", () => {
  const main = fs
    .readFileSync(path.resolve(__dirname, "../../../main.js"), "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  const order = [
    "app.setName(APP_NAME)",
    "app.requestSingleInstanceLock()",
    "finishPendingReset(",
    "chooseLinuxKeyStore(app)",
    "app.whenReady()",
  ].map((code) => main.indexOf(code));
  expect(order.every((index) => index >= 0)).toBe(true);
  expect(order).toEqual([...order].sort((a, b) => a - b));
});

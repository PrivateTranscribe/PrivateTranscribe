import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const {
  CONVERSE_TEST_FLAG,
  resolveConverseStartOptions,
  assertConverseTestHooks,
} = require("../../../src/helpers/converseStartGuard");

const TEST_RUN = { [CONVERSE_TEST_FLAG]: "1" };
const USER_RUN = {};

/**
 * converse-start and converse-permission-auto-answer are reachable from the
 * renderer. Two of their options only exist for the e2e specs: a --settings
 * file (which can carry hooks that run commands) and a standing "allow" for
 * every permission question. Outside a test run they are refused.
 */
describe("converse start guard", () => {
  let folder: string;

  beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "pt-converse-guard-"));
  });

  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  it("passes what the Converse page sends: a project folder", () => {
    expect(resolveConverseStartOptions({ cwd: folder }, { env: USER_RUN })).toEqual({
      cwd: folder,
      settingsFile: null,
    });
    expect(resolveConverseStartOptions({ mock: true, model: "haiku" }, { env: USER_RUN })).toEqual({
      mock: true,
      model: "haiku",
      cwd: undefined,
      settingsFile: null,
    });
  });

  it("refuses a settings file outside a test run", () => {
    const settingsFile = path.join(folder, "settings.json");
    writeFileSync(settingsFile, "{}");
    expect(() =>
      resolveConverseStartOptions({ cwd: folder, settingsFile }, { env: USER_RUN })
    ).toThrow(expect.objectContaining({ code: "converse-test-only" }));
  });

  it("accepts a settings file in a test run", () => {
    const settingsFile = path.join(folder, "settings.json");
    expect(
      resolveConverseStartOptions({ cwd: folder, settingsFile }, { env: TEST_RUN }).settingsFile
    ).toBe(settingsFile);
  });

  it("refuses a folder that is relative, missing or a file", () => {
    const file = path.join(folder, "note.txt");
    writeFileSync(file, "x");
    for (const cwd of ["projects", path.join(folder, "missing"), file, 42]) {
      expect(() => resolveConverseStartOptions({ cwd }, { env: TEST_RUN })).toThrow(
        expect.objectContaining({ code: "converse-bad-cwd" })
      );
    }
  });

  it("refuses a standing permission answer outside a test run", () => {
    expect(() => assertConverseTestHooks(USER_RUN)).toThrow(
      expect.objectContaining({ code: "converse-test-only" })
    );
    expect(() => assertConverseTestHooks({ [CONVERSE_TEST_FLAG]: "true" })).toThrow();
    expect(() => assertConverseTestHooks(TEST_RUN)).not.toThrow();
  });
});

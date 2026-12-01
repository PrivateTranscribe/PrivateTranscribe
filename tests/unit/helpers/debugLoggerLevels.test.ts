import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Which lines the app logs, and how, is decided here: the level comes from
 * `--log-level` or PT_LOG_LEVEL, lower levels are dropped, and each line goes to
 * the console call that matches its severity. The logger is a singleton read
 * at load, so each test loads a fresh copy under the settings it needs. No app
 * is ready in a unit test, so no log file is ever opened.
 */

const nodeRequire = createRequire(import.meta.url);
const LOGGER_PATH = nodeRequire.resolve("../../../src/helpers/debugLogger.js");
const originalArgv = process.argv;

function loadLogger({ argv = [] as string[], level = "" } = {}) {
  process.argv = [originalArgv[0], originalArgv[1], ...argv];
  vi.stubEnv("PT_LOG_LEVEL", level);
  vi.stubEnv("LOG_LEVEL", "");
  delete nodeRequire.cache[LOGGER_PATH];
  try {
    return nodeRequire(LOGGER_PATH);
  } finally {
    process.argv = originalArgv;
  }
}

let log: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  error = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  process.argv = originalArgv;
  vi.unstubAllEnvs();
  delete nodeRequire.cache[LOGGER_PATH];
});

describe("log level", () => {
  it("defaults to info and drops debug lines", () => {
    const logger = loadLogger();
    expect(logger.getLevel()).toBe("info");
    expect(logger.isEnabled()).toBe(false);

    logger.debug("hidden");
    logger.log("hidden", { too: true });
    logger.info("shown");
    expect(log.mock.calls).toEqual([["%s", "[INFO] shown"]]);
  });

  it("takes the level from the command line, in either spelling", () => {
    expect(loadLogger({ argv: ["--log-level", "debug"] }).getLevel()).toBe("debug");
    expect(loadLogger({ argv: ["--log-level=WARN"] }).getLevel()).toBe("warn");
    // An unknown level falls through to the environment.
    expect(loadLogger({ argv: ["--log-level=loud"], level: "error" }).getLevel()).toBe("error");
    expect(loadLogger({ level: "nonsense" }).getLevel()).toBe("info");
  });

  it("follows a level changed at run time", () => {
    const logger = loadLogger();
    vi.stubEnv("PT_LOG_LEVEL", "warn");
    logger.refreshLogLevel();
    expect(logger.getLevel()).toBe("warn");

    logger.info("dropped");
    logger.warn("kept");
    expect(log).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("%s", "[WARN] kept");

    // Same level again changes nothing.
    logger.refreshLogLevel();
    expect(logger.getLevel()).toBe("warn");
  });
});

describe("log lines", () => {
  it("sends each severity to the matching console call, tagged", () => {
    const logger = loadLogger({ level: "trace" });

    logger.trace("t");
    logger.debug("d", { a: 1 }, "scope", "source");
    logger.warn("w");
    logger.error("boom", { code: 7 });
    logger.fatal("dead");

    expect(log).toHaveBeenCalledWith("%s", "[TRACE] t");
    expect(log).toHaveBeenCalledWith("%s", "[DEBUG][scope][source] d", { a: 1 });
    expect(warn).toHaveBeenCalledWith("%s", "[WARN] w");
    expect(error).toHaveBeenCalledWith("%s", '[ERROR] ERROR: boom {\n  "code": 7\n}');
    expect(error).toHaveBeenCalledWith("%s", "[FATAL] FATAL: dead");
  });

  it("formats arguments and metadata that JSON cannot", () => {
    const logger = loadLogger();
    const circular: any = {};
    circular.self = circular;

    expect(logger.formatArgs(["a", 1, { b: 2 }])).toBe('a 1 {\n  "b": 2\n}');
    expect(logger.formatArgs([circular])).toBe("[object Object]");
    expect(logger.formatMeta(undefined)).toBe("");
    expect(logger.formatMeta("plain")).toBe("plain");
    expect(logger.formatMeta(circular)).toBe("[object Object]");
  });

  it("logs renderer entries under their own scope and level", () => {
    const logger = loadLogger();

    logger.logEntry(null);
    logger.logEntry({ level: "warn", message: "from page", scope: "audio", meta: { x: 1 } });
    logger.logEntry({ level: "shout", message: 42 });

    expect(warn).toHaveBeenCalledWith("%s", "[WARN][audio][renderer] from page", { x: 1 });
    expect(log).toHaveBeenCalledWith("%s", "[INFO][renderer] 42");
  });
});

describe("debug-only helpers", () => {
  it("stay silent unless debug logging is on", () => {
    const logger = loadLogger();
    logger.logAudioData("ctx", new ArrayBuffer(4));
    logger.logProcessStart("ffmpeg", []);
    logger.logProcessOutput("ffmpeg", "stderr", "x");
    logger.logWhisperPipeline("stage", {});
    logger.logSTTPipeline("stage", {});
    logger.logFFmpegDebug("ctx", null);
    expect(log).not.toHaveBeenCalled();
  });

  it("describe audio, processes and pipeline stages when it is", () => {
    const logger = loadLogger({ level: "debug" });

    logger.logAudioData("buffer", new Uint8Array([0x52, 0x49, 0x46, 0x46]).buffer);
    logger.logAudioData("bytes", new Uint8Array([1, 255]));
    logger.logAudioData("nothing", null);
    logger.logProcessStart("ffmpeg", ["-i", "a.wav"], { cwd: "/work", env: { PATH: "/bin" } });
    logger.logProcessOutput("ffmpeg", "stderr", Buffer.from("  done  "));
    logger.logProcessOutput("ffmpeg", "stderr", "   ");
    logger.logWhisperPipeline("decode", { ms: 5 });
    logger.logSTTPipeline("send", { ms: 6 });
    logger.logReasoning("cleanup", { ok: true });

    const lines = log.mock.calls.map((call) => call[1]);
    expect(lines).toEqual([
      "[DEBUG][audio] Audio Data Debug",
      "[DEBUG][audio] Audio Data Debug",
      "[DEBUG][audio] Audio Data Debug",
      "[DEBUG][process] Starting process",
      "[DEBUG][process] ffmpeg stderr",
      "[DEBUG][whisper] Whisper Pipeline - decode",
      "[DEBUG][stt] STT Pipeline - send",
      "[DEBUG][reasoning] cleanup",
    ]);
    expect(log.mock.calls[0][2]).toMatchObject({ byteLength: 4, firstBytes: "52 49 46 46" });
    expect(log.mock.calls[1][2]).toMatchObject({ byteLength: 2, firstBytes: "01 ff" });
    expect(log.mock.calls[2][2]).toMatchObject({ type: "unknown", size: 0 });
    expect(log.mock.calls[4][2]).toBe("done");
    expect(logger.getLogPath()).toBeNull();
  });

  it("checks where FFmpeg could be", () => {
    const logger = loadLogger({ level: "debug" });

    logger.logFFmpegDebug("probe", process.execPath, { extra: true });
    const info = log.mock.calls[0][2];
    expect(info).toMatchObject({ context: "probe", exists: true, extra: true, dirReadable: true });
    expect(info.fileInfo.isFile).toBe(true);
    expect(info.pathChecks[0]).toMatchObject({ path: process.execPath, exists: true });
  });
});

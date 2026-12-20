import { afterEach, describe, expect, it, vi } from "vitest";
import WhisperServerManager from "../../../src/helpers/whisperServer";

afterEach(() => {
  vi.restoreAllMocks();
});

const manager = () => {
  const server: any = new WhisperServerManager();
  server._scheduleIdleCheck = vi.fn();
  return server;
};

describe("a phrase of a live call on whisper-server", () => {
  it("keeps the server from being stopped while it is written", async () => {
    const server = manager();
    server.ready = true;
    server.process = {};
    server._postInference = vi.fn(async () => {
      expect(server.activeTranscriptions).toBe(1);
      throw new Error("server gone");
    });
    await expect(
      server.transcribeCallPiece(Buffer.from("wav"), { language: "da", durationSeconds: 2 })
    ).rejects.toThrow("server gone");
    expect(server.activeTranscriptions).toBe(0);
    // Not a file: a file run on another model makes dictation wait for it.
    expect(server._postInference.mock.calls[0][1]).toEqual({
      language: "da",
      durationSeconds: 2,
      longSessionChunk: true,
      detectLanguage: false,
    });
  });

  it("asks which language it heard when the call has none", async () => {
    const server = manager();
    server.ready = true;
    server.process = {};
    server._postInference = vi.fn(async () => ({ text: "hej", language: "danish" }));
    await server.transcribeCallPiece(Buffer.from("wav"), { language: "auto", durationSeconds: 4 });
    expect(server._postInference.mock.calls[0][1]).toMatchObject({
      language: "auto",
      detectLanguage: true,
    });
  });

  it("says when no server runs", async () => {
    await expect(manager().transcribeCallPiece(Buffer.from("wav"))).rejects.toThrow("not running");
  });
});

describe("whether Whisper runs on the graphics card", () => {
  it("believes the running server over the name of the engine that was started", () => {
    const server = manager();
    server.ready = true;
    server.activeServerBinaryPath = "whisper-server-cuda.exe";
    const resolve = vi.spyOn(server, "resolveEffectiveEngine").mockReturnValue("cpu");
    expect(server.usesGraphicsCard()).toBe(false);
    resolve.mockReturnValue("cuda");
    expect(server.usesGraphicsCard()).toBe(true);
  });

  it("is no when the user chose the processor", () => {
    const server = manager();
    server.forceCpu = true;
    vi.spyOn(server, "getServerBinaryPath").mockReturnValue("cuda.exe");
    vi.spyOn(server, "isCudaServerBinaryPath").mockReturnValue(true);
    expect(server.usesGraphicsCard()).toBe(false);
    server.forceCpu = false;
    expect(server.usesGraphicsCard()).toBe(true);
  });
});

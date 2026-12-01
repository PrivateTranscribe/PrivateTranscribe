import { describe, expect, it, vi } from "vitest";

import processUtils from "../../../src/utils/process.js";

const { runCommand, killProcess, TIMEOUTS } = processUtils as any;

/**
 * runCommand is the guarded way the main process runs a helper binary. These
 * tests run real child processes (the Node binary running the test) so the
 * success, failure, refusal and timeout paths are each the ones a helper hits.
 * The inline scripts avoid `;`, `>` and friends: runCommand refuses them.
 */

const NODE = process.execPath;

describe("runCommand", () => {
  it("resolves with stdout when the command exits 0", async () => {
    await expect(
      runCommand(NODE, ["-e", "process.stdout.write('hello')"], { timeout: 10000 })
    ).resolves.toEqual({ success: true, output: "hello" });
  });

  it("rejects with stderr when the command fails", async () => {
    await expect(
      runCommand(NODE, ["-e", "process.stderr.write('broken'), process.exit(3)"], {
        timeout: 10000,
      })
    ).rejects.toThrow("broken");
  });

  it("names the exit code when a failing command printed nothing", async () => {
    await expect(runCommand(NODE, ["-e", "process.exit(4)"], { timeout: 10000 })).rejects.toThrow(
      "Command failed with code 4"
    );
  });

  it("rejects when the binary does not exist", async () => {
    await expect(
      runCommand("pt-no-such-binary-for-tests", [], { timeout: 10000 })
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("stops a command that runs past its timeout", async () => {
    await expect(
      runCommand(NODE, ["-e", "setTimeout(function () {}, 20000)"], { timeout: 300 })
    ).rejects.toThrow("Command timed out after 300ms");
  });

  it("refuses a shell for commands outside the allow list", async () => {
    await expect(runCommand("node", ["-v"], { shell: true })).rejects.toThrow(
      "Shell execution not allowed for command: node"
    );
  });

  it("refuses arguments that carry shell metacharacters", async () => {
    for (const arg of ["a;b", "a&b", "a|b", "a`b", "$HOME", "a<b", "a>b"]) {
      await expect(runCommand(NODE, [arg])).rejects.toThrow(
        "Command arguments contain potentially dangerous characters"
      );
    }
  });

  it("keeps the documented timeout budgets", () => {
    expect(TIMEOUTS.COMMAND).toBe(30000);
    expect(TIMEOUTS.TRANSCRIPTION).toBeGreaterThan(TIMEOUTS.DOWNLOAD);
  });
});

describe("killProcess", () => {
  const withPlatform = (platform: NodeJS.Platform, fn: () => void) => {
    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    try {
      fn();
    } finally {
      Object.defineProperty(process, "platform", original);
    }
  };

  it("leaves a missing or already exited process alone", () => {
    const proc = { exitCode: 0, kill: vi.fn() };
    killProcess(null);
    killProcess(proc, "SIGKILL");
    expect(proc.kill).not.toHaveBeenCalled();
  });

  it("passes the signal through on macOS and Linux", () => {
    const proc = { exitCode: null, kill: vi.fn() };
    withPlatform("linux", () => killProcess(proc, "SIGKILL"));
    expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("uses a plain kill for SIGTERM on Windows", () => {
    const proc = { exitCode: null, kill: vi.fn() };
    withPlatform("win32", () => killProcess(proc));
    expect(proc.kill).toHaveBeenCalledWith();
  });

  it("swallows a kill on a process that is already gone", () => {
    const proc = {
      exitCode: null,
      kill: vi.fn(() => {
        throw new Error("ESRCH");
      }),
    };
    expect(() => withPlatform("linux", () => killProcess(proc))).not.toThrow();
  });
});

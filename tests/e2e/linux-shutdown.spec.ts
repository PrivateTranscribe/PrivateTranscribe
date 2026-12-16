import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { expect, test } from "./fixtures/electron-app";

/**
 * Ubuntu kills all the app's processes at once when it restarts, and the app
 * used to crash on the way down (#241). It now quits when the restart is
 * announced. A real restart needs a PC; this sends the announcement itself.
 */
test.skip(process.platform !== "linux", "Only Linux announces a shutdown to the app this way");

/** The "shutdown" locks held by a process, or null where no login service runs. */
function shutdownLocks(pid: number): string[] | null {
  const list = spawnSync("systemd-inhibit", ["--list", "--no-legend", "--no-pager"], {
    encoding: "utf8",
  });
  if (list.status !== 0) return null;
  return list.stdout
    .split("\n")
    .filter((line) => line.split(/\s+/).includes(String(pid)) && /\bshutdown\b/.test(line));
}

test("Ubuntu waits for the app before it restarts", async ({ electronApp }) => {
  const pid = await electronApp.evaluate(() => process.pid);
  test.skip(shutdownLocks(pid) === null, "This PC has no login service to ask");
  await expect.poll(() => shutdownLocks(pid)?.length, { timeout: 10_000 }).toBe(1);
  expect(shutdownLocks(pid)?.[0]).toContain("delay");
});

test.describe("when the restart is announced", () => {
  // The test ends the app itself, so there is nothing left to save a trace from.
  test.use({ tracing: false });

  test("the app holds the restart back and quits the normal way", async ({ electronApp }) => {
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
      electronApp.process().once("exit", (code, signal) => resolve({ code, signal }))
    );
    const held = await electronApp.evaluate(({ powerMonitor }) => {
      let prevented = false;
      powerMonitor.emit("shutdown", { preventDefault: () => (prevented = true) });
      return prevented;
    });

    expect(held).toBe(true);
    expect(await exited).toEqual({ code: 0, signal: null });
  });
});

/** Chromium's zygotes, drawing and graphics processes: what GNOME ends at a log-out. */
function helperProcesses(pid: number): number[] {
  const children = spawnSync("ps", ["-o", "pid=", "--ppid", String(pid)], { encoding: "utf8" })
    .stdout.split("\n")
    .map(Number)
    .filter(Boolean);
  return children.flatMap((child) => {
    const below = helperProcesses(child);
    let command = "";
    try {
      command = fs.readFileSync(`/proc/${child}/cmdline`, "utf8");
    } catch {
      // It ended in the meantime.
    }
    return /--type=(zygote|renderer|gpu-process)/.test(command) ? [child, ...below] : below;
  });
}

test.describe("when the user logs out", () => {
  test.use({ tracing: false });

  test("the app quits the normal way instead of crashing", async ({ electronApp }) => {
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
      electronApp.process().once("exit", (code, signal) => resolve({ code, signal }))
    );
    const helpers = helperProcesses(await electronApp.evaluate(() => process.pid));
    expect(helpers.length).toBeGreaterThan(2);
    for (const helper of helpers) {
      try {
        process.kill(helper, "SIGTERM");
      } catch {
        // It went with the one before it.
      }
    }
    expect(await exited).toEqual({ code: 0, signal: null });
  });
});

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
function helperProcesses(pid: number, kind = /--type=(zygote|renderer|gpu-process)/): number[] {
  const children = spawnSync("ps", ["-o", "pid=", "--ppid", String(pid)], { encoding: "utf8" })
    .stdout.split("\n")
    .map(Number)
    .filter(Boolean);
  return children.flatMap((child) => {
    const below = helperProcesses(child, kind);
    let command = "";
    try {
      command = fs.readFileSync(`/proc/${child}/cmdline`, "utf8");
    } catch {
      // It ended in the meantime.
    }
    return kind.test(command) ? [child, ...below] : below;
  });
}

test.describe("when the user logs out", () => {
  test.use({ tracing: false });

  for (const crashedBefore of [false, true]) {
    const after = crashedBefore ? ", also after its graphics process crashed once" : "";
    test(`the app quits the normal way instead of crashing${after}`, async ({
      electronApp,
      controlPanel,
      overlayWindow,
    }) => {
      const pid = await electronApp.evaluate(() => process.pid);
      if (crashedBefore) {
        const graphics = () => helperProcesses(pid, /--type=gpu-process/)[0];
        await expect.poll(graphics).toBeTruthy();
        const crashed = graphics();
        process.kill(crashed, "SIGSEGV");
        await expect.poll(() => graphics() ?? crashed).not.toBe(crashed);
      }
      // With its windows open, so that a quit which waits for one of them shows.
      await controlPanel.getByRole("button", { name: "Settings", exact: true }).first().click();
      await overlayWindow.getByRole("button", { name: "Dictation overlay" }).waitFor();
      const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
        electronApp.process().once("exit", (code, signal) => resolve({ code, signal }))
      );
      const helpers = helperProcesses(pid);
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
  }
});

/**
 * A PC whose graphics card crashes the process that draws. After three times
 * Chromium draws without the card, and the app's own handling of a log-out must
 * not take that away. Mesa's software driver stands in for the card.
 */
test.describe("with a broken graphics card", () => {
  test.use({
    tracing: false,
    appEnv: { LIBGL_ALWAYS_SOFTWARE: "1" },
    appArgs: ["--ozone-platform=x11", "--ignore-gpu-blocklist", "--use-gl=angle", "--use-angle=gl"],
  });

  for (const signal of ["SIGSEGV", "SIGKILL"] as const) {
    test(`the app ends up drawing without the card (${signal})`, async ({
      electronApp,
      controlPanel,
    }) => {
      test.setTimeout(90_000);
      const drawing = () =>
        electronApp.evaluate(({ app }) => app.getGPUFeatureStatus().gpu_compositing);
      test.skip((await drawing()) !== "enabled", "This PC has no Mesa driver to stand in");

      const pid = await electronApp.evaluate(() => process.pid);
      const onTheCard = () =>
        helperProcesses(pid).find((helper) => {
          try {
            const command = fs.readFileSync(`/proc/${helper}/cmdline`, "utf8");
            return command.includes("--type=gpu-process") && !command.includes("--use-gl=disabled");
          } catch {
            return false;
          }
        });

      const ended = new Set<number>();
      await expect
        .poll(
          async () => {
            const helper = onTheCard();
            if (helper && !ended.has(helper) && ended.size < 10) {
              // After a kill the app waits a second to see if it was a log-out.
              await new Promise((resolve) => setTimeout(resolve, 1200));
              ended.add(helper);
              process.kill(helper, signal);
            }
            return drawing();
          },
          { timeout: 60_000, intervals: [100] }
        )
        .toBe("disabled_software");
      expect(ended.size).toBe(3);

      await controlPanel.getByRole("button", { name: "Settings", exact: true }).first().click();
      const picture = await electronApp.evaluate(async ({ BrowserWindow }) => {
        const panel = BrowserWindow.getAllWindows().find((win) =>
          win.webContents.getURL().includes("panel=true")
        );
        return (await panel!.webContents.capturePage()).toPNG().length;
      });
      expect(picture, "the page is still drawn").toBeGreaterThan(50_000);
    });
  }
});

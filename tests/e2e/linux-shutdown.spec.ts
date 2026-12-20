import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, test } from "./fixtures/electron-app";

// The app's own D-Bus library, which has no types.
const dbus = createRequire(__filename)("@homebridge/dbus-native");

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
 * GNOME asks every app that signed up to finish before it takes the screen away.
 * The test plays GNOME's part, on a D-Bus of its own.
 */
test.describe("when GNOME ends the session", () => {
  const APP = "privatetranscribe";
  const CLIENT = `/org/gnome/SessionManager/${APP}`;
  const CLIENT_INTERFACE = "org.gnome.SessionManager.ClientPrivate";
  type Gnome = {
    signedUp: string[];
    answers: unknown[][];
    /** Ends the session for the app that signed up as number `nth`. */
    send: (signal: string, nth?: number) => void;
    onSignUp?: (nth: number) => void;
  };
  let gnome: Gnome;
  test.use({
    tracing: false,
    appEnv: async ({}, use) => {
      const daemon = spawn("dbus-daemon", ["--session", "--nofork", "--print-address=3"], {
        stdio: ["ignore", "ignore", "ignore", "pipe"],
      });
      const busAddress = await new Promise<string>((resolve, reject) => {
        daemon.once("error", reject);
        daemon.stdio[3]!.once("data", (line) => resolve(String(line).trim()));
      });
      const bus = dbus.sessionBus({ busAddress });
      await new Promise((resolve) => bus.requestName("org.gnome.SessionManager", 0, resolve));
      gnome = {
        signedUp: [],
        answers: [],
        send: (signal, nth = 1) =>
          bus.sendSignal(`${CLIENT}${nth}`, CLIENT_INTERFACE, signal, "u", [0]),
      };
      bus.exportInterface(
        {
          // Services the app needs sign up here too.
          RegisterClient: (id: string) => {
            gnome.signedUp.push(id);
            if (id !== APP) return "/org/gnome/SessionManager/Other";
            const nth = gnome.signedUp.filter((name) => name === APP).length;
            gnome.onSignUp?.(nth);
            return `${CLIENT}${nth}`;
          },
        },
        "/org/gnome/SessionManager",
        { name: "org.gnome.SessionManager", methods: { RegisterClient: ["ss", "o"] } }
      );
      bus.exportInterface(
        {
          EndSessionResponse: (ok: boolean, reason: string) =>
            void gnome.answers.push([ok, reason]),
        },
        `${CLIENT}1`,
        { name: CLIENT_INTERFACE, methods: { EndSessionResponse: ["bs", ""] } }
      );
      await use({ DBUS_SESSION_BUS_ADDRESS: busAddress });
      // A call that comes in late would be answered on the closed connection.
      bus.connection.on("error", () => {});
      bus.connection.end();
      daemon.kill();
    },
  });

  test("the app agrees when asked and quits the normal way when told", async ({ electronApp }) => {
    await expect.poll(() => gnome.signedUp).toContain(APP);
    gnome.send("QueryEndSession");
    await expect.poll(() => gnome.answers).toEqual([[true, ""]]);

    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
      electronApp.process().once("exit", (code, signal) => resolve({ code, signal }))
    );
    gnome.send("EndSession");
    expect(await exited).toEqual({ code: 0, signal: null });
  });

  // The quit closed the windows there were, and the start then made one more.
  for (const afterMs of [0, 110, 300]) {
    test(`an app that is still starting quits too, ${afterMs} ms after it signed up`, async ({
      electronApp,
    }, testInfo) => {
      await expect.poll(() => gnome.signedUp).toContain(APP);
      gnome.onSignUp = (nth) => void setTimeout(() => gnome.send("EndSession", nth), afterMs);
      // A second copy, which the running one starts: the fixture waits for its own
      // to be ready.
      const { code, signal, output } = await electronApp.evaluate(
        ({ app }, dir) =>
          new Promise<{ code: number | null; signal: string | null; output: string }>((resolve) => {
            const args = process.argv.slice(1).filter((arg) => !arg.startsWith("--user-data-dir"));
            // Playwright starts an app from source without Chromium's sandbox, whose
            // helper in the checkout cannot run. That switch is not in process.argv.
            if (app.commandLine.hasSwitch("no-sandbox")) args.push("--no-sandbox");
            const { spawn } = process.getBuiltinModule("child_process");
            const copy = spawn(
              process.execPath,
              [...args, `--user-data-dir=${dir}`, "--enable-logging=stderr"],
              { stdio: ["ignore", "pipe", "pipe"] }
            );
            let output = `${process.execPath} ${args.join(" ")}\n`;
            copy.stdout.on("data", (data: Buffer) => (output += data));
            copy.stderr.on("data", (data: Buffer) => (output += data));
            const tooLong = setTimeout(() => copy.kill("SIGKILL"), 15_000);
            copy.once("close", (code: number | null, signal: string | null) => {
              clearTimeout(tooLong);
              resolve({ code, signal, output });
            });
          }),
        testInfo.outputPath("starting")
      );
      await testInfo.attach("the second copy's output", { body: output.slice(-20_000) });
      expect({ code, signal }).toEqual({ code: 0, signal: null });
    });
  }
});

/**
 * A desktop that does not ask takes the screen away, and Electron ends the app
 * without a normal quit. `app.exit` ends it the same way: "quit" is the only
 * event either of them sends.
 */
test.describe("when the app is ended without a normal quit", () => {
  test.use({ tracing: false });

  test("it leaves no helper behind and keeps the last setting", async ({
    electronApp,
    controlPanel,
    userDataDir,
  }) => {
    const exited = new Promise((resolve) => electronApp.process().once("exit", resolve));
    const pid = await electronApp.evaluate(() => process.pid);
    // Stands in for an engine, which the app starts the same way.
    const engine = await electronApp.evaluate(
      () => process.getBuiltinModule("child_process").spawn("sleep", ["60"]).pid!
    );
    const helpers = helperProcesses(pid, /./);
    expect(helpers).toContain(engine);

    const setting = `changed-${Date.now()}`;
    await controlPanel.evaluate((value) => localStorage.setItem("e2eLastSetting", value), setting);
    await electronApp.evaluate(({ app }) => void setImmediate(() => app.exit(0)));
    await exited;

    const running = () =>
      helpers.filter((helper) => {
        try {
          return !/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${helper}/stat`, "utf8"));
        } catch {
          return false;
        }
      });
    await expect.poll(running, { timeout: 2000 }).toEqual([]);

    const stored = path.join(userDataDir, "Local Storage", "leveldb");
    const onDisk = fs.readdirSync(stored).map((file) => fs.readFileSync(path.join(stored, file)));
    expect(onDisk.some((file) => file.includes(setting))).toBe(true);
  });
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

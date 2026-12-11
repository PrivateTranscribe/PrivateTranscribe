import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The warm PowerShell helper both duckers use (#160).
 *
 * The fake child below speaks the worker's line protocol, so these tests pin
 * what the Node side does: one process for many calls, one call at a time, and
 * today's one-shot path whenever the worker cannot be trusted. The last test
 * runs a real PowerShell on Windows with a harmless C# type, so the loop in the
 * worker script itself is proven too.
 */

const MODULE = "../../../src/helpers/powershellWorker.js";

type FakeChild = EventEmitter & {
  stdin: { write: (line: string) => void; end: () => void };
  stdout: EventEmitter & { setEncoding: () => void };
  stderr: EventEmitter & { setEncoding: () => void };
  kill: ReturnType<typeof vi.fn>;
  args: string[];
};

type Behaviour = {
  /** Lines to print for a RUN, given the script it was asked to run. */
  reply?: (script: string) => string[] | "die" | "hang" | "fail";
  /** Leave before READY, as a worker whose Add-Type fails does. */
  failStart?: boolean;
  /** Never say READY, as a worker stuck behind a slow antivirus scan. */
  neverReady?: boolean;
};

function fakeSpawner(behaviour: Behaviour = {}) {
  const children: FakeChild[] = [];
  const spawnFn = vi.fn((_file: string, args: string[]) => {
    const child = new EventEmitter() as FakeChild;
    const stream = () =>
      Object.assign(new EventEmitter(), { setEncoding: () => {} }) as FakeChild["stdout"];
    child.stdout = stream();
    child.stderr = stream();
    child.args = args;
    child.kill = vi.fn(() => setImmediate(() => child.emit("exit", null, "SIGTERM")));
    const arg = (name: string) => args[args.indexOf(name) + 1];
    child.stdin = {
      write: (line: string) => {
        const seq = line.trim().replace("RUN ", "");
        const script = fs.readFileSync(`${arg("-BodyBase")}.${seq}.ps1`, "utf8");
        const out = behaviour.reply ? behaviour.reply(script) : ["ok"];
        setImmediate(() => {
          if (out === "die") return child.emit("exit", 1, null);
          if (out === "hang") return;
          if (out === "fail") {
            return child.stdout.emit(
              "data",
              `${arg("-EndMarker")} FAIL Exception calling SetVolume: boom\r\n`
            );
          }
          child.stdout.emit("data", `${out.join("\r\n")}\r\n${arg("-EndMarker")}\r\n`);
        });
      },
      end: () => setImmediate(() => child.emit("exit", 0, null)),
    };
    setImmediate(() => {
      if (behaviour.neverReady) return;
      if (behaviour.failStart) {
        child.stderr.emit("data", "Add-Type failed: boom");
        child.emit("exit", 3, null);
      } else {
        child.stdout.emit("data", "READY\r\n");
      }
    });
    children.push(child);
    return child;
  });
  return { spawnFn, children };
}

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-ps-worker-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function makeWorker(behaviour: Behaviour = {}, extra: Record<string, unknown> = {}) {
  const { PowerShellWorker } = (await import(MODULE)) as any;
  const fake = fakeSpawner(behaviour);
  const runOneShot = vi.fn(async (body: string) => `one-shot:${body}`);
  const worker = new PowerShellWorker({
    name: "test",
    typeDefinition: "public static class T {}",
    runOneShot,
    logger,
    spawnFn: fake.spawnFn,
    tmpDir,
    ...extra,
  });
  return { worker, runOneShot, ...fake };
}

describe("PowerShellWorker", () => {
  it("keeps its launcher file while it lives and sweeps files of dead runs", async () => {
    // A hidden PowerShell whose -File target is gone looks evasive to a
    // security tool, so the launcher stays until the worker leaves.
    const stale = (pid: number, suffix = "") =>
      path.join(tmpDir, `privatetranscribe_test_worker_${pid}${suffix}.ps1`);
    fs.writeFileSync(stale(111), "old");
    fs.writeFileSync(stale(111, "_body.4"), "old");
    fs.writeFileSync(stale(222), "a run that still lives");
    const { worker, children } = await makeWorker({}, { isPidAlive: (pid: number) => pid === 222 });

    await worker.run("duck");
    // The sweep runs after the worker is up, off the duck's path.
    await worker.sweep;
    expect(fs.existsSync(worker.scriptPath), "launcher kept while the worker lives").toBe(true);
    expect(fs.existsSync(stale(111))).toBe(false);
    expect(fs.existsSync(stale(111, "_body.4"))).toBe(false);
    expect(fs.existsSync(stale(222)), "a live run's file is left alone").toBe(true);

    worker.dispose();
    await new Promise((resolve) => children[0].once("exit", resolve));
    expect(fs.existsSync(worker.scriptPath), "launcher gone with the worker").toBe(false);
  });

  it("starts one process and runs every script in it, without the compile per call", async () => {
    const { worker, spawnFn, runOneShot } = await makeWorker({
      reply: (script) => [`ran ${script.replace(/^﻿/, "")}`],
    });

    const results = await Promise.all([
      worker.run("first"),
      worker.run("second"),
      worker.run("third"),
    ]);

    expect(results).toEqual(["ran first", "ran second", "ran third"]);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(runOneShot).not.toHaveBeenCalled();
    // Each script file is gone once its call is answered.
    expect(fs.readdirSync(tmpDir).filter((f) => f.includes("_body"))).toEqual([]);
  });

  it("falls back to the one-shot path for good when the worker cannot start", async () => {
    const { worker, spawnFn, runOneShot } = await makeWorker({ failStart: true });

    await expect(worker.run("duck")).resolves.toBe("one-shot:duck");
    await expect(worker.run("restore")).resolves.toBe("one-shot:restore");

    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(runOneShot).toHaveBeenCalledTimes(2);
  });

  it("retries a restore one-shot when the worker dies under it, but never a duck", async () => {
    const { worker, runOneShot } = await makeWorker({ reply: () => "die" });

    await expect(worker.run("restore", { retryOneShot: true })).resolves.toBe("one-shot:restore");
    await expect(worker.run("duck")).rejects.toThrow(/worker exited/);
    expect(runOneShot).toHaveBeenCalledTimes(1);
  });

  it("rejects a script the worker reports as failed, and retries a restore one-shot", async () => {
    // A restore that never ran must reject, or the ducker deletes the state
    // file it would repair from and the volume stays down.
    const { worker, runOneShot, spawnFn } = await makeWorker({ reply: () => "fail" });

    await expect(worker.run("duck")).rejects.toThrow(/worker script failed: .*boom/);
    await expect(worker.run("restore", { retryOneShot: true })).resolves.toBe("one-shot:restore");
    expect(runOneShot).toHaveBeenCalledTimes(1);
    // A failed script is the script's fault, not the worker's: it stays.
    expect(spawnFn).toHaveBeenCalledTimes(1);
    worker.dispose();
  });

  it("passes a script's own READY line through as output", async () => {
    const { worker } = await makeWorker({ reply: () => ["READY", "after"] });
    await expect(worker.run("echo")).resolves.toBe("READY\nafter");
    worker.dispose();
  });

  it("starts a fresh worker after one died", async () => {
    let calls = 0;
    const { worker, spawnFn } = await makeWorker({
      reply: () => (++calls === 1 ? "die" : ["back"]),
    });

    await expect(worker.run("duck")).rejects.toThrow();
    await expect(worker.run("duck")).resolves.toBe("back");
    expect(spawnFn).toHaveBeenCalledTimes(2);
  });

  it("retires a stalled worker so a late reply can never answer the next call", async () => {
    let calls = 0;
    const { worker, spawnFn, children } = await makeWorker({
      reply: () => (++calls === 1 ? "hang" : ["fresh"]),
    });

    await expect(worker.run("duck", { timeoutMs: 50 })).rejects.toThrow(/timed out/);
    expect(children[0].kill).toHaveBeenCalled();
    await expect(worker.run("duck")).resolves.toBe("fresh");
    expect(spawnFn).toHaveBeenCalledTimes(2);
  });

  it("stays while a duck is held, however long, and starts its idle clock on release", async () => {
    // Only the timers are fake; the fake worker answers on setImmediate.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { worker, spawnFn } = await makeWorker({}, { idleMs: 180_000 });
      await worker.run("duck");
      worker.hold();
      // A read of ten minutes, three times the idle time.
      vi.advanceTimersByTime(600_000);
      expect(worker.child, "still warm for the restore").not.toBeNull();

      await worker.run("restore", { retryOneShot: true });
      worker.release();
      vi.advanceTimersByTime(179_000);
      expect(worker.child).not.toBeNull();
      vi.advanceTimersByTime(2_000);
      expect(worker.child, "gone 3 minutes after the restore").toBeNull();
      expect(spawnFn).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds a duck no longer than the call's own timeout, start included", async () => {
    // The start budget (15 s) used to stack on the call's (8 s), so a duck
    // could hold the ducking queue 23 s with the music low behind it.
    const { worker, runOneShot } = await makeWorker(
      { neverReady: true },
      { startTimeoutMs: 15_000 }
    );
    const began = Date.now();
    await expect(worker.run("duck", { timeoutMs: 200 })).rejects.toThrow(/not ready within/);
    expect(Date.now() - began).toBeLessThan(2_000);
    expect(runOneShot, "a duck is never retried one-shot").not.toHaveBeenCalled();
    expect(worker.broken, "slow is not broken").toBe(false);
    worker.dispose();
  });

  it("replaces itself after maxRuns scripts, but never while a duck stands", async () => {
    // Its memory grows a little per call, so a long burst gets fresh workers.
    const { worker, spawnFn } = await makeWorker({}, { maxRuns: 4 });

    await worker.run("duck");
    worker.hold();
    await worker.run("read");
    await worker.run("read");
    await worker.run("read");
    expect(worker.child, "a held worker stays past maxRuns").not.toBeNull();

    await worker.run("restore", { retryOneShot: true });
    worker.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(worker.child, "replaced once the duck is restored").toBeNull();

    await expect(worker.run("duck")).resolves.toBe("ok");
    expect(spawnFn).toHaveBeenCalledTimes(2);
    worker.dispose();
  });

  it("keeps the worker for the restore when the last script of its life is a duck", async () => {
    const { worker, spawnFn, runOneShot } = await makeWorker({}, { maxRuns: 2 });
    await worker.run("read");

    // As the ducker does: the hold comes after the duck's result.
    await worker.run("duck");
    worker.hold();
    await new Promise((resolve) => setImmediate(resolve));
    expect(worker.child, "still there for the restore").not.toBeNull();

    await worker.run("restore", { retryOneShot: true });
    expect(runOneShot, "the restore ran in the worker").not.toHaveBeenCalled();
    worker.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(worker.child, "replaced after the restore").toBeNull();
    expect(spawnFn).toHaveBeenCalledTimes(1);
  });

  it("sends a restore straight to one-shot when no worker is ready", async () => {
    // A restore at quit must land before the app exits, not wait on a start.
    const { worker, spawnFn, runOneShot } = await makeWorker();

    await expect(worker.run("restore", { retryOneShot: true })).resolves.toBe("one-shot:restore");
    expect(spawnFn).not.toHaveBeenCalled();
    expect(runOneShot).toHaveBeenCalledTimes(1);
  });

  it("leaves once it has been idle for idleMs, and the next call starts a fresh one", async () => {
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const { worker, spawnFn } = await makeWorker({}, { idleMs: 1000 });

    await worker.run("duck");
    await wait(300);
    // A call inside the window keeps the same worker and restarts the clock.
    await worker.run("restore");
    await wait(300);
    expect(worker.child, "still warm 300 ms after its last call").not.toBeNull();
    expect(spawnFn).toHaveBeenCalledTimes(1);

    await wait(1000);
    expect(worker.child, "gone once idle for idleMs").toBeNull();

    await expect(worker.run("duck")).resolves.toBe("ok");
    expect(spawnFn).toHaveBeenCalledTimes(2);
    worker.dispose();
  });

  it("compiles the type before it reports ready, and leaves when stdin closes", async () => {
    const { buildWorkerScript } = (await import(MODULE)) as any;
    const script: string = buildWorkerScript("public static class T {}");

    const addType = script.indexOf("Add-Type -ErrorAction Stop");
    const ready = script.indexOf("WriteLine('READY')");
    expect(addType).toBeGreaterThan(-1);
    expect(addType, "READY only once the type compiled").toBeLessThan(ready);
    expect(script).toContain("exit 3");
    expect(script).toContain("if ($null -eq $line) { break }");
  });
});

describe.runIf(process.platform === "win32")("PowerShellWorker on Windows", () => {
  it("runs scripts against the compiled type in one real PowerShell", async () => {
    const { PowerShellWorker } = (await import(MODULE)) as any;
    const runOneShot = vi.fn(async () => "one-shot");
    const worker = new PowerShellWorker({
      name: `unit_${process.pid}`,
      typeDefinition:
        'public static class PtWorkerProbe { public static string Echo(string s) { return "echo:" + s; } }',
      runOneShot,
      logger,
      tmpDir,
    });
    try {
      const first = await worker.run("Write-Output ([PtWorkerProbe]::Echo('a'))", {
        timeoutMs: 20000,
      });
      const second = await worker.run(
        "Write-Output ([PtWorkerProbe]::Echo('Søren'))\nWrite-Output 'two'",
        { timeoutMs: 20000 }
      );
      expect(first).toBe("echo:a");
      expect(second.split(/\r?\n/)).toEqual(["echo:Søren", "two"]);
      expect(worker.stats.starts).toBe(1);
      expect(runOneShot).not.toHaveBeenCalled();
      // Only the launcher stays while the worker lives; every body is gone.
      expect(fs.readdirSync(tmpDir)).toEqual([path.basename(worker.scriptPath)]);
    } finally {
      worker.dispose();
    }
  }, 30000);

  it("rejects a missing, throwing or failing script, and keeps serving after it", async () => {
    const { PowerShellWorker } = (await import(MODULE)) as any;
    // A temp cleaner or antivirus can take the body file before the worker
    // reads it. The first body is never written, as if it were taken.
    let skipped = false;
    const fsModule = {
      ...fs,
      writeFileSync: (file: string, ...rest: any[]) => {
        if (!skipped && String(file).includes("_body.")) {
          skipped = true;
          return;
        }
        return (fs.writeFileSync as any)(file, ...rest);
      },
    };
    const runOneShot = vi.fn(async () => "one-shot");
    const worker = new PowerShellWorker({
      name: `unit_fail_${process.pid}`,
      typeDefinition: "public static class PtFailProbe { public static int Two() { return 2; } }",
      runOneShot,
      logger,
      tmpDir,
      fsModule,
    });
    try {
      const options = { timeoutMs: 20000 };
      await expect(worker.run("Write-Output 'never written'", options)).rejects.toThrow(
        /script failed: script file missing/
      );
      await expect(worker.run("throw 'boom'", options)).rejects.toThrow(/script failed: boom/);
      // A .NET call that throws mid-script: -File would carry on, the worker
      // stops, so the restore must go to the one-shot path for -File's rules.
      await expect(
        worker.run("[int]::Parse('x')\nWrite-Output 'after'", { ...options, retryOneShot: true })
      ).resolves.toBe("one-shot");
      await expect(worker.run("Write-Output ([PtFailProbe]::Two())", options)).resolves.toBe("2");
      expect(runOneShot).toHaveBeenCalledTimes(1);
      expect(worker.stats.starts).toBe(1);
    } finally {
      worker.dispose();
    }
  }, 60000);

  it("leaves when the process that started it dies", async () => {
    // The app can crash or be killed from Task Manager; its worker must not
    // stay behind as an orphan PowerShell.
    const modulePath = path.resolve(__dirname, MODULE).replace(/\\/g, "/");
    const program = `
      const { PowerShellWorker } = require(${JSON.stringify(modulePath)});
      const worker = new PowerShellWorker({
        name: "orphan_probe", typeDefinition: "public static class PtOrphanProbe {}",
        runOneShot: async () => "one-shot", logger: {}, tmpDir: ${JSON.stringify(tmpDir)},
      });
      worker.run("Write-Output 'up'", { timeoutMs: 20000 }).then(() => {
        process.stdout.write("PID " + worker.child.pid + "\\n");
      });
      setInterval(() => {}, 1000);
    `;
    const parent = spawn(process.execPath, ["-e", program], { stdio: ["ignore", "pipe", "pipe"] });
    const workerPid = await new Promise<number>((resolve, reject) => {
      let stderr = "";
      parent.stderr.on("data", (chunk) => (stderr += chunk));
      const timer = setTimeout(() => reject(new Error(`worker never came up: ${stderr}`)), 20000);
      parent.stdout.setEncoding("utf8");
      parent.stdout.on("data", (chunk: string) => {
        const match = /PID (\d+)/.exec(chunk);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
    });
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      expect(alive(workerPid)).toBe(true);
      parent.kill("SIGKILL");
      const deadline = Date.now() + 5000;
      while (alive(workerPid) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(alive(workerPid), "worker PowerShell gone after its parent died").toBe(false);
    } finally {
      parent.kill("SIGKILL");
      if (alive(workerPid)) process.kill(workerPid);
    }
  }, 30000);
});

const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { withUtf8Bom } = require("./powershellQuote");

/**
 * One long-lived PowerShell process that has already compiled a C# type, so a
 * script that uses the type runs in milliseconds instead of paying a new
 * process and an Add-Type compile every time.
 *
 * Both duckers used to start PowerShell and compile their C# on every
 * dictation and every read, twice: once to lower the volume and once to bring
 * it back. On this PC that was about 400 ms before the music went quiet (#160).
 *
 * The scripts are unchanged. Each call writes its script to its own temp file
 * and the worker runs that file, exactly as `powershell -File` ran it before,
 * so every rule a script keeps (the state file is written before any volume
 * moves) holds the same way. The worker only removes the start-up cost.
 *
 * Protocol, one line each way on stdin and stdout:
 *   <- READY            once, after the C# compiled
 *   -> RUN <n>          run <body base>.<n>.ps1
 *   <- ...output...     the script's own output lines
 *   <- <end marker>     the script finished
 *   <- <end marker> FAIL <why>  the script threw, failed to parse, or was
 *                       not there; the reason rides on the same line, since
 *                       stderr is a separate pipe and can arrive later
 * The worker leaves when stdin closes, so it never outlives the app, and after
 * idleMs without a call, so it does not sit in memory all day.
 *
 * Whatever goes wrong with the worker, the caller still gets today's one-shot
 * path: a worker that will not start sends every call there, and a call marked
 * `retryOneShot` (a restore, a read) is run there again when the worker dies,
 * stalls or reports FAIL under it. A duck is never retried, because a duck that
 * half ran must not be applied a second time from the volume it already
 * lowered; a failed duck rejects, as a duck that timed out always did.
 *
 * FAIL matters because the duckers delete their state file only once a
 * restore resolves. A restore that never ran must reject, so the file stays and
 * the next restore or start repairs from it. Inside the worker's `try`, a
 * statement error (a .NET call that throws) also stops the rest of the script,
 * where `powershell -File` carried on past it; the one-shot rerun that FAIL
 * triggers gives a restore back exactly those semantics.
 */

const WORKER_LOOP = `
[Console]::Out.WriteLine('READY')
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.StartsWith('RUN ')) { continue }
  $script = $BodyBase + '.' + $line.Substring(4).Trim() + '.ps1'
  if (-not (Test-Path -LiteralPath $script)) {
    [Console]::Out.WriteLine($EndMarker + ' FAIL script file missing: ' + $script)
    continue
  }
  $failed = $null
  try {
    & $script 2>&1 | ForEach-Object {
      if ($_ -is [System.Management.Automation.ErrorRecord]) {
        [Console]::Error.WriteLine($_.ToString())
      } else {
        [Console]::Out.WriteLine([string]$_)
      }
    }
  } catch {
    $failed = ($_.Exception.Message -replace '\\s+', ' ').Trim()
    if (-not $failed) { $failed = 'no error text' }
  }
  if ($null -ne $failed) { [Console]::Out.WriteLine($EndMarker + ' FAIL ' + $failed) }
  else { [Console]::Out.WriteLine($EndMarker) }
}
`.trim();

/** The whole worker script: compile the type once, then serve RUN lines. */
function buildWorkerScript(typeDefinition) {
  return [
    "param([string]$BodyBase, [string]$EndMarker)",
    "$ErrorActionPreference = 'Continue'",
    // UTF-8 out, so a session id with a non-ASCII path survives the trip.
    "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
    "try {",
    'Add-Type -ErrorAction Stop -TypeDefinition @"',
    typeDefinition,
    '"@',
    "} catch {",
    "  [Console]::Error.WriteLine('Add-Type failed: ' + $_.Exception.Message)",
    "  exit 3",
    "}",
    WORKER_LOOP,
  ].join("\n");
}

/** Most stderr text kept per call, and before READY. */
const STDERR_CAP = 4000;

/** True while a process with this id runs, including one we may not signal. */
function pidIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** Long enough to stay warm across a burst of dictations, short enough not to sit there all day. */
const DEFAULT_IDLE_MS = 3 * 60 * 1000;

/**
 * Scripts one worker runs before it is replaced. A worker's private memory
 * grows about 60 KB per duck and restore pair even after a forced .NET
 * collection (96 to 115 MB over 350 pairs, handles flat), so a long burst of
 * dictations is cut into lives of 100 pairs, about 6 MB of growth each. The
 * swap happens only between calls with no duck standing, and the next call
 * pays one start.
 */
const DEFAULT_MAX_RUNS = 200;

class PowerShellWorker {
  /**
   * @param {object} options
   * @param {string} options.name          short, file-name safe, distinct per worker
   * @param {string} options.typeDefinition the C# to compile once
   * @param {(body: string, opts: {timeoutMs?: number}) => Promise<string>} options.runOneShot
   *   today's path: a fresh PowerShell for this one script
   * @param {number} [options.idleMs] how long the worker stays after its last
   *   call. An idle worker holds about 80 MB, so it leaves once dictation has
   *   paused for a while, and the next call starts a fresh one.
   */
  constructor({
    name,
    typeDefinition,
    runOneShot,
    logger = console,
    spawnFn = spawn,
    fsModule = fs,
    tmpDir = os.tmpdir(),
    startTimeoutMs = 15000,
    isPidAlive = pidIsAlive,
    idleMs = DEFAULT_IDLE_MS,
    maxRuns = DEFAULT_MAX_RUNS,
  }) {
    this.name = name;
    this.typeDefinition = typeDefinition;
    this.runOneShot = runOneShot;
    this.logger = logger;
    this.spawnFn = spawnFn;
    this.fs = fsModule;
    this.startTimeoutMs = startTimeoutMs;
    this.idleMs = idleMs;
    this.maxRuns = maxRuns;
    this.childRuns = 0;
    this.idleTimer = null;
    this.inFlight = 0;
    this.holds = 0;
    this.readyChild = null;
    const base = path.join(tmpDir, `privatetranscribe_${name}_worker_${process.pid}`);
    this.scriptPath = `${base}.ps1`;
    this.bodyBase = `${base}_body`;
    this.child = null;
    this.ready = null;
    this.broken = false;
    this.seq = 0;
    this.pending = null;
    this.tail = Promise.resolve();
    this.stats = { starts: 0, runs: 0, oneShotRuns: 0 };
    this.tmpDir = tmpDir;
    this.isPidAlive = isPidAlive;
    this.swept = false;
    this.sweep = null;
  }

  /** Run `body` (a script that uses the compiled type) and resolve its stdout. */
  run(body, { timeoutMs = 8000, retryOneShot = false } = {}) {
    // One script at a time: the worker has one stdin and one stdout.
    this.inFlight += 1;
    this._clearIdle();
    const result = this.tail.then(() => this._run(body, { timeoutMs, retryOneShot }));
    this.tail = result.then(
      () => this._settled(),
      () => this._settled()
    );
    return result;
  }

  /**
   * A duck is standing: keep the worker for its restore however long the
   * dictation or the read lasts. Without this a read past idleMs lost its
   * worker mid-duck, and a restore at quit then waited on a cold start the
   * app does not live to see.
   */
  hold() {
    this.holds += 1;
    this._clearIdle();
  }

  /** The duck was restored (or given up); the idle clock may run again. */
  release() {
    if (this.holds > 0) this.holds -= 1;
    this._armIdle();
  }

  _settled() {
    this.inFlight -= 1;
    this._armIdle();
  }

  _armIdle() {
    if (this.inFlight > 0 || this.holds > 0 || !this.child) return;
    this._clearIdle();
    if (this.childRuns >= this.maxRuns) {
      // On the next tick, not now: this callback runs before the caller sees
      // its result, and a ducker takes its hold only after its duck returns.
      // A swap here would close the worker under that duck's restore.
      const swap = setImmediate(() => {
        if (this.inFlight === 0 && this.holds === 0 && this.childRuns >= this.maxRuns) {
          this.dispose();
        }
      });
      swap.unref?.();
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.inFlight === 0 && this.holds === 0) this.dispose();
    }, this.idleMs);
    // An idle worker never keeps the app alive on its own.
    this.idleTimer.unref?.();
  }

  _clearIdle() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /** Close the worker's stdin; it finishes what it has and leaves. */
  dispose() {
    this._clearIdle();
    const child = this.child;
    this.child = null;
    this.ready = null;
    this._removeScript();
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      // Already closed.
    }
  }

  /**
   * Once per app run: delete this worker's files left by an earlier run that
   * crashed or was killed, so temp never collects one per launch. Async and
   * started only once the worker is up, so a cluttered temp folder never
   * delays a duck. The promise is kept for tests.
   */
  _sweepStaleFiles() {
    if (this.swept) return this.sweep;
    this.swept = true;
    this.sweep = this._sweep().catch(() => {});
    return this.sweep;
  }

  async _sweep() {
    const pattern = new RegExp(
      `^privatetranscribe_${this.name}_worker_(\\d+)(?:_body\\.\\d+)?\\.ps1$`
    );
    const fsp = this.fs.promises;
    if (!fsp) return;
    let names = [];
    try {
      names = await fsp.readdir(this.tmpDir);
    } catch {
      return;
    }
    for (const fileName of names) {
      const match = pattern.exec(fileName);
      if (!match) continue;
      const pid = Number(match[1]);
      if (pid === process.pid || this.isPidAlive(pid)) continue;
      try {
        await fsp.unlink(path.join(this.tmpDir, fileName));
      } catch {
        // In use or already gone.
      }
    }
  }

  _removeScript() {
    try {
      this.fs.unlinkSync(this.scriptPath);
    } catch {
      // Not written yet, or already gone.
    }
  }

  async _run(body, { timeoutMs, retryOneShot }) {
    // A restore or a read never waits on a worker start: with no ready worker
    // it goes one-shot at once, as before the worker. That covers a restore at
    // quit, which must land before the app exits.
    if (retryOneShot && !(this.child && this.readyChild === this.child)) {
      return this._oneShot(body, timeoutMs);
    }
    // One deadline for the whole call, start included, so a duck holds the
    // ducking queue no longer than the one-shot's own cap did.
    const deadline = Date.now() + timeoutMs;
    let started = false;
    if (!this.broken) {
      let budgetTimer;
      const budget = new Promise((_, reject) => {
        budgetTimer = setTimeout(() => {
          const error = new Error(`worker not ready within the call's ${timeoutMs} ms`);
          error.callBudget = true;
          reject(error);
        }, timeoutMs);
      });
      try {
        await Promise.race([this._ensureStarted(), budget]);
        started = true;
      } catch (error) {
        // Slow, not broken: the start carries on for the next call, and this
        // one fails as a one-shot that ran out of time did.
        if (error?.callBudget) throw error;
        // A worker that cannot start never will on this PC: Add-Type refused,
        // or PowerShell itself is blocked. Every later call goes one-shot.
        this.broken = true;
        this.logger.warn?.(`[PowerShellWorker:${this.name}] Worker unavailable, running one-shot`, {
          error: error?.message,
        });
      } finally {
        clearTimeout(budgetTimer);
      }
    }
    if (!started) return this._oneShot(body, Math.max(1, deadline - Date.now()));

    try {
      return await this._send(body, Math.max(1, deadline - Date.now()));
    } catch (error) {
      if (!retryOneShot) throw error;
      this.logger.warn?.(
        `[PowerShellWorker:${this.name}] Worker failed a call, retrying one-shot`,
        {
          error: error?.message,
        }
      );
      return this._oneShot(body, timeoutMs);
    }
  }

  _oneShot(body, timeoutMs) {
    this.stats.oneShotRuns += 1;
    return this.runOneShot(body, { timeoutMs });
  }

  _ensureStarted() {
    if (this.child && this.ready) return this.ready;
    this.stats.starts += 1;
    this.childRuns = 0;

    this.fs.writeFileSync(
      this.scriptPath,
      withUtf8Bom(buildWorkerScript(this.typeDefinition)),
      "utf8"
    );
    const endMarker = `__PT_END_${crypto.randomBytes(8).toString("hex")}__`;
    const child = this.spawnFn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-NoLogo",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        this.scriptPath,
        "-BodyBase",
        this.bodyBase,
        "-EndMarker",
        endMarker,
      ],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
    );
    this.child = child;
    this.endMarker = endMarker;

    let buffer = "";
    let stderr = "";
    let onReady;
    let onFail;
    this.ready = new Promise((resolve, reject) => {
      onReady = resolve;
      onFail = reject;
    });
    // Nobody may be awaiting it yet; a rejection here is handled by _run.
    this.ready.catch(() => {});
    const startTimer = setTimeout(() => {
      onFail(new Error(`worker not ready after ${this.startTimeoutMs} ms`));
      this._retire(child);
    }, this.startTimeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        // Only the first READY: a script that prints READY later is output.
        if (line === "READY" && this.child === child && this.readyChild !== child) {
          clearTimeout(startTimer);
          this.readyChild = child;
          onReady();
          void this._sweepStaleFiles();
          continue;
        }
        const pending = this.pending;
        if (!pending || pending.child !== child) continue;
        if (line === endMarker) {
          this.pending = null;
          pending.finish(null, pending.lines.join("\n").trim());
        } else if (line.startsWith(`${endMarker} FAIL`)) {
          this.pending = null;
          const reason = line.slice(`${endMarker} FAIL`.length).trim() || "no error text";
          pending.finish(new Error(`worker script failed: ${reason}`));
        } else {
          pending.lines.push(line);
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      // Capped, so a script that floods stderr cannot grow memory without end.
      const text = String(chunk);
      if (this.pending && this.pending.child === child) {
        this.pending.stderr = (this.pending.stderr + text).slice(-STDERR_CAP);
      } else {
        stderr = (stderr + text).slice(-STDERR_CAP);
      }
    });
    const gone = (reason) => {
      clearTimeout(startTimer);
      onFail(
        new Error(`worker ${reason}${stderr.trim() ? `: ${stderr.trim().slice(0, 300)}` : ""}`)
      );
      if (this.child === child) {
        this.child = null;
        this.ready = null;
      }
      // The script stays on disk while its worker lives, so the process list
      // never shows a PowerShell running a file that is no longer there. With
      // no worker left, it goes.
      if (!this.child) this._removeScript();
      if (this.pending && this.pending.child === child) {
        const pending = this.pending;
        this.pending = null;
        pending.finish(new Error(`worker ${reason}`));
      }
    };
    // A write to a worker that just died raises EPIPE on stdin; the exit
    // handler deals with the death, so the stream error is only swallowed.
    child.stdin.on?.("error", () => {});
    child.on("error", (error) => gone(`error: ${error.message}`));
    child.on("exit", (code, signal) => gone(`exited (${code ?? signal})`));
    return this.ready;
  }

  _send(body, timeoutMs) {
    const child = this.child;
    const seq = ++this.seq;
    const bodyPath = `${this.bodyBase}.${seq}.ps1`;
    // Synchronous, so a restore asked for on the way out is on disk and on the
    // worker's stdin before the app can exit.
    this.fs.writeFileSync(bodyPath, withUtf8Bom(body), "utf8");
    this.stats.runs += 1;
    this.childRuns += 1;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending !== pending) return;
        this.pending = null;
        pending.finish(new Error(`worker timed out after ${timeoutMs} ms`));
        // A late reply must never be read as the next call's output.
        this._retire(child);
      }, timeoutMs);
      const pending = {
        child,
        lines: [],
        stderr: "",
        finish: (error, stdout) => {
          clearTimeout(timer);
          try {
            this.fs.unlinkSync(bodyPath);
          } catch {
            // Already gone.
          }
          const stderrText = pending.stderr.trim();
          if (error) {
            if (stderrText)
              this.logger.error?.(`[PowerShellWorker:${this.name}] stderr:`, stderrText);
            reject(error);
            return;
          }
          if (stderrText)
            this.logger.debug?.(`[PowerShellWorker:${this.name}] stderr:`, stderrText);
          resolve(stdout);
        },
      };
      this.pending = pending;
      try {
        child.stdin.write(`RUN ${seq}\n`);
      } catch (error) {
        this.pending = null;
        pending.finish(error);
      }
    });
  }

  _retire(child) {
    if (this.child === child) {
      this.child = null;
      this.ready = null;
    }
    try {
      child.kill();
    } catch {
      // Already gone.
    }
  }
}

module.exports = { PowerShellWorker, buildWorkerScript, DEFAULT_IDLE_MS, DEFAULT_MAX_RUNS };

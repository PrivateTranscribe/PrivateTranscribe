/**
 * Kokoro TTS client — the main-process face of the engine that actually lives
 * in a utilityProcess (kokoroHost.js).
 *
 * Why a child process at all: synthesis is fp32 CPU inference. Even with the
 * intra-op thread cap in kokoro.js it bursts to ~44% of a 32-thread machine at
 * normal priority, which the user feels as the whole computer lagging every
 * time Read Aloud or Converse speaks. Running the engine in a child and
 * dropping that child to below-normal OS priority makes the burn yield to
 * every foreground app: on an idle machine synthesis speed is unchanged, on a
 * busy one the machine stays responsive and synthesis is what waits.
 *
 * Why the client schedules instead of just forwarding: onnxruntime-node's
 * inference blocks the child's JS thread, so once a request is running the
 * child cannot even receive the next message — everything sent to a busy child
 * serializes FIFO (measured: a press's head-chunk synth waited ~1.5s behind
 * three prefetch sentences; the old in-process engine answered the same press
 * in ~300ms because requests could slip in at await boundaries). The queue
 * here restores that responsiveness deliberately rather than by luck:
 *
 *   - one request in the child at a time — also caps the CPU burn to a single
 *     synthesis, where the old engine would run three at once;
 *   - "interactive" synths (the sentence the listener is waiting on) go ahead
 *     of queued "prefetch" synths (lookahead);
 *   - prefetch jobs are held PREFETCH_HOLD_MS after enqueue before they may
 *     start, so a quick re-press or seek finds the engine idle instead of
 *     stuck behind an unpreemptable lookahead synthesis;
 *   - a synth carrying a newer epoch drops queued synths from older epochs on
 *     the same channel (rejected with code "stale-synth") — a new speak()
 *     makes the previous press's lookahead worthless.
 *
 * Split of responsibilities:
 *   - model files on disk (status, download, delete) stay in-process — cheap
 *     fs work, handled by a local KokoroManager that never loads the engine;
 *   - sentence splitting stays in-process too (pure JS, no model) so a press's
 *     split can never wait behind a synthesis;
 *   - engine load and synthesis are RPC to the child, through the queue.
 *
 * The public surface mirrors KokoroManager, so ipcHandlers.js keeps calling
 * the same methods. getEngineStatus() answers from a local mirror because the
 * child cannot reply mid-inference.
 */

const { utilityProcess } = require("electron");
const os = require("os");
const path = require("path");
const debugLogger = require("./debugLogger");
const KokoroManager = require("./kokoro");

/** Generous: covers a cold engine load; a child gone quiet is dead, not slow. */
const CALL_TIMEOUT_MS = 120_000;
/**
 * How long a prefetch synth waits after enqueue before it may occupy the
 * engine. Within this window a press or seek starts instantly; outside it, an
 * in-flight lookahead can cost the press up to one sentence (~700ms). Playback
 * is seconds ahead of prefetch, so the hold never causes an audible gap.
 */
const PREFETCH_HOLD_MS = 300;

function typedError(code, message) {
  return Object.assign(new Error(message), { code });
}

class KokoroClient {
  constructor() {
    /** Disk-only manager: model status, download, delete. Never loads the engine. */
    this.files = new KokoroManager();
    this.child = null;
    this.inflight = null;
    this.queue = [];
    this.holdTimer = null;
    /** When the engine last finished a request; passed-over synths hold after it. */
    this.idleSince = 0;
    this.nextId = 1;
    /** Newest epoch seen per channel; queued synths from older epochs are stale. */
    this.epochs = new Map();
    /** Local mirror; the child cannot answer a status request mid-inference. */
    this.engineStatus = { loaded: false, loading: false, coldStartMs: 0, error: null };
  }

  // ----------------------------------------------------- disk ops (in-process)

  checkModelStatus(modelId) {
    return this.files.checkModelStatus(modelId);
  }

  downloadKokoroModel(modelId, progressCallback) {
    return this.files.downloadKokoroModel(modelId, progressCallback);
  }

  cancelDownload() {
    return this.files.cancelDownload();
  }

  async deleteModel(modelId) {
    // The child holds file handles on the weights; drop it before the rm.
    this.unloadEngine();
    return this.files.deleteModel(modelId);
  }

  // ------------------------------------------------- split (in-process, no model)

  /** Same splitter kokoro-js uses internally; pure JS, so it never queues. */
  async splitSentences(text) {
    const { TextSplitterStream } = await import("kokoro-js");
    const splitter = new TextSplitterStream();
    splitter.push(String(text ?? ""));
    return [...splitter];
  }

  // -------------------------------------------------------- engine ops (child)

  async loadEngine(modelId) {
    this.engineStatus.loading = true;
    try {
      const status = await this._enqueue("load-engine", { modelId }, { kind: "interactive" });
      this.engineStatus = { ...status, loading: false };
      return status;
    } catch (error) {
      this.engineStatus.loading = false;
      this.engineStatus.error = String(error?.message || error);
      throw error;
    }
  }

  getEngineStatus() {
    if (!this.child) {
      return { ...this.engineStatus, loaded: false };
    }
    return { ...this.engineStatus };
  }

  /**
   * @param {object} options voice/speed go to the engine; priority
   *   ("interactive" | "prefetch"), epoch and channel steer the queue only.
   */
  synthesize(text, { voice, speed, priority, epoch, channel, withWordTimings } = {}) {
    const kind = priority === "prefetch" ? "prefetch" : "interactive";
    const chan = channel || "default";

    // Dropping stale queued work is an optimization, never a gate: a lower
    // epoch is accepted as-is (a recreated player legitimately restarts at 0);
    // the renderer's own epoch guards remain the correctness boundary.
    if (Number.isFinite(epoch)) {
      const newest = this.epochs.get(chan);
      if (newest === undefined || epoch > newest) {
        this.epochs.set(chan, epoch);
        this._dropStale(chan, epoch);
      }
    }

    const args = { text, options: { voice, speed, withWordTimings } };
    // Asking again for work that is queued or running joins it rather than
    // synthesizing twice. Asked as interactive, it also marks that work as
    // the one now waited on: a skip back to a sentence a burst of skips
    // passed over promotes its queued synth again.
    const same = this._findSame(chan, epoch, args);
    if (same) {
      if (kind === "interactive" && same !== this.inflight?.job) {
        this._supersede(chan, epoch, same);
        same.kind = "interactive";
        same.passedOver = false;
      }
      return same.promise;
    }

    if (kind === "interactive") this._supersede(chan, epoch, null);
    return this._enqueue("synth", args, { kind, chan, epoch });
  }

  /** Kill the child outright; the next engine call spawns a fresh one. */
  unloadEngine() {
    const child = this.child;
    this.engineStatus = { loaded: false, loading: false, coldStartMs: 0, error: null };
    if (!child) return;
    this.child = null;
    this._rejectAll(typedError("engine-unloaded", "Kokoro engine was unloaded"));
    try {
      child.kill();
    } catch {
      // Already gone.
    }
  }

  // ------------------------------------------------------------------ queue

  _dropStale(chan, epoch) {
    const stale = this.queue.filter(
      (job) => job.chan === chan && Number.isFinite(job.epoch) && job.epoch < epoch
    );
    if (stale.length === 0) return;
    this.queue = this.queue.filter((job) => !stale.includes(job));
    for (const job of stale) {
      job.reject(typedError("stale-synth", `Synthesis from epoch ${job.epoch} superseded`));
    }
  }

  /** The queued or running synth for the same text, voice and speed, if any. */
  _findSame(chan, epoch, args) {
    const matches = (job) =>
      job &&
      job.op === "synth" &&
      job.chan === chan &&
      job.epoch === (epoch ?? null) &&
      job.args.text === args.text &&
      job.args.options.voice === args.options.voice &&
      job.args.options.speed === args.options.speed &&
      Boolean(job.args.options.withWordTimings) === Boolean(args.options.withWordTimings);
    if (matches(this.inflight?.job)) return this.inflight.job;
    return this.queue.find(matches) ?? null;
  }

  /**
   * The newest interactive synth on a channel is the one the listener waits
   * on: four fast skips leave three sentences nobody is waiting for. They
   * stay queued as passed-over lookahead, so their callers still get audio,
   * but run after the sentence wanted now and after its own lookahead. Only
   * within one epoch: a newer read already drops the old one's queue, and a
   * lower epoch is a recreated player whose work keeps its order.
   */
  _supersede(chan, epoch, keep) {
    for (const job of this.queue) {
      if (
        job !== keep &&
        job.op === "synth" &&
        job.chan === chan &&
        job.epoch === (epoch ?? null) &&
        job.kind === "interactive"
      ) {
        job.kind = "prefetch";
        job.passedOver = true;
      }
    }
  }

  _enqueue(op, args, { kind = "interactive", chan = null, epoch = null } = {}) {
    const job = { op, args, kind, chan, epoch, enqueuedAt: Date.now() };
    job.promise = new Promise((resolve, reject) => {
      job.resolve = resolve;
      job.reject = reject;
    });
    this.queue.push(job);
    this._pump();
    return job.promise;
  }

  _nextJob() {
    const interactiveAt = this.queue.findIndex((job) => job.kind === "interactive");
    if (interactiveAt >= 0) return this.queue.splice(interactiveAt, 1)[0];

    if (this.queue.length === 0) return null;
    // Lookahead for the sentence playing now goes before sentences a burst of
    // skips passed over.
    const job = this.queue.find((queued) => !queued.passedOver) ?? this.queue[0];
    // A passed-over synth also holds after the engine goes idle, so the new
    // sentence's lookahead, which arrives just after its audio, comes first.
    const readyAt =
      (job.passedOver ? Math.max(job.enqueuedAt, this.idleSince) : job.enqueuedAt) +
      PREFETCH_HOLD_MS;
    const wait = readyAt - Date.now();
    if (wait > 0) {
      // Not eligible yet; wake up when it is (or when an interactive arrives,
      // which pumps immediately).
      if (this.holdTimer) clearTimeout(this.holdTimer);
      this.holdTimer = setTimeout(() => {
        this.holdTimer = null;
        this._pump();
      }, wait);
      return null;
    }
    this.queue.splice(this.queue.indexOf(job), 1);
    return job;
  }

  _pump() {
    if (this.inflight) return;
    const job = this._nextJob();
    if (!job) return;

    const child = this._ensureChild();
    const id = this.nextId++;
    const timer = setTimeout(() => {
      if (this.inflight && this.inflight.id === id) {
        const { reject } = this.inflight;
        this.inflight = null;
        reject(typedError("kokoro-host-timeout", `Kokoro ${job.op} timed out`));
        // A child that swallowed a request is not trustworthy; start fresh.
        this.unloadEngine();
      }
    }, CALL_TIMEOUT_MS);

    this.inflight = {
      id,
      op: job.op,
      job,
      timer,
      resolve: (value) => {
        clearTimeout(timer);
        job.resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        job.reject(error);
      },
    };
    child.postMessage({ id, op: job.op, args: job.args });
  }

  _onChildMessage(msg) {
    const current = this.inflight;
    if (!current || !msg || msg.id !== current.id) return;
    this.inflight = null;
    this.idleSince = Date.now();
    if (msg.ok) {
      current.resolve(msg.result);
    } else {
      current.reject(typedError(msg.error?.code || "kokoro-host-error", msg.error?.message));
    }
    this._pump();
  }

  _rejectAll(error) {
    if (this.holdTimer) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
    const inflight = this.inflight;
    this.inflight = null;
    if (inflight) inflight.reject(error);
    const queued = this.queue;
    this.queue = [];
    for (const job of queued) job.reject(error);
  }

  // ------------------------------------------------------------------ child

  _ensureChild() {
    if (this.child) return this.child;

    const child = utilityProcess.fork(path.join(__dirname, "kokoroHost.js"), [], {
      serviceName: "PrivateTranscribe Kokoro TTS",
    });

    child.once("spawn", () => {
      // The entire point of the child: it competes below every normal-priority
      // process, so a synthesis burst can no longer lag the rest of the machine.
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
        debugLogger.info("Kokoro host spawned at below-normal priority", { pid: child.pid });
      } catch (error) {
        debugLogger.warn("Kokoro host priority drop failed; synthesis runs at normal", {
          pid: child.pid,
          error: error?.message,
        });
      }
    });

    child.on("message", (msg) => this._onChildMessage(msg));

    child.once("exit", (code) => {
      debugLogger.info("Kokoro host exited", { code });
      // A child unloadEngine() already replaced exits late, after its own work
      // was rejected. What is queued or running now belongs to its successor.
      if (this.child !== child) return;
      this.child = null;
      this.engineStatus = {
        loaded: false,
        loading: false,
        coldStartMs: 0,
        error: code === 0 ? null : `Kokoro host exited with code ${code}`,
      };
      this._rejectAll(
        typedError("kokoro-host-exited", `Kokoro host exited with code ${code} mid-request`)
      );
    });

    this.child = child;
    return child;
  }
}

module.exports = KokoroClient;
module.exports.PREFETCH_HOLD_MS = PREFETCH_HOLD_MS;

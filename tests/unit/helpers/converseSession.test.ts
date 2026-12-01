import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import converseSessionModule from "../../../src/helpers/converseSession.js";

const { ConverseSession, STATE_LOG_LIMIT } = converseSessionModule as any;

/**
 * The Converse state machine decides what reaches the speakers and when the
 * page may say "listening". These tests feed it the agent and player events a
 * real session sees and check what it sends to the overlay and which state it
 * lands in — the part a user hears.
 */

type Sent = { channel: string; payload: any };

/** An agent that accepts everything and lets the test play its callbacks. */
function fakeAgent(overrides: Record<string, unknown> = {}) {
  return {
    agentMode: "live",
    send: vi.fn(() => true),
    stop: vi.fn(),
    status: () => ({ agentMode: "live", model: "haiku", sessionId: null }),
    ...overrides,
  };
}

function makeSession(opts: Record<string, unknown> = {}) {
  const sent: Sent[] = [];
  const session = new ConverseSession({
    send: (channel: string, payload: any) => sent.push({ channel, payload }),
    cwd: os.tmpdir(),
    ...opts,
  });
  session.agent = fakeAgent();
  return { session, sent };
}

const sentences = (sent: Sent[]) =>
  sent.filter((s) => s.channel === "converse-sentence").map((s) => s.payload);

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ConverseSession utterances", () => {
  it("refuses empty text, a stopped session and a session that never started", () => {
    const { session } = makeSession();

    expect(session.sendUtterance("   ")).toMatchObject({
      accepted: false,
      reason: "empty-utterance",
    });
    expect(session.sendUtterance(undefined)).toMatchObject({ reason: "empty-utterance" });

    session.agent = null;
    expect(session.sendUtterance("hello")).toMatchObject({
      accepted: false,
      reason: "not-started",
    });

    session.agent = fakeAgent();
    session.stop();
    expect(session.sendUtterance("hello")).toMatchObject({
      accepted: false,
      reason: "session-stopped",
    });
  });

  it("falls back to listening when the agent refuses the utterance", () => {
    const { session } = makeSession();
    session.agent = fakeAgent({ send: vi.fn(() => false) });
    session.setState("thinking", "test");

    expect(session.sendUtterance("hello")).toMatchObject({
      accepted: false,
      reason: "agent-unavailable",
      state: "listening",
      turnGen: 1,
    });
  });

  it("queues an utterance sent while the agent is still answering", () => {
    const { session } = makeSession();

    expect(session.sendUtterance("first")).toMatchObject({ accepted: true, queued: false });
    session._onTurnStart({ gen: 1 });
    expect(session.state).toBe("thinking");

    expect(session.sendUtterance("second")).toMatchObject({
      accepted: true,
      queued: true,
      turnGen: 2,
    });
    expect(session.agent.send).toHaveBeenLastCalledWith("second", { gen: 2 });
    expect(session.lastUtterance).toMatchObject({ text: "second", gen: 2 });
  });
});

describe("ConverseSession turn flow", () => {
  it("streams finished sentences to the player and drains back to listening", () => {
    const { session, sent } = makeSession();
    session.sendUtterance("hi");

    session._onTurnStart({ gen: 1 });
    session._onDelta("Hello there. How ");
    expect(sentences(sent)).toEqual([{ gen: 1, index: 0, text: "Hello there." }]);

    session._onDelta("are you?");
    session._onTurnEnd({ gen: 1, firstTokenMs: 12, totalMs: 40, mode: "live" });
    expect(sentences(sent).map((s) => s.text)).toEqual(["Hello there.", "How are you?"]);
    expect(sent.at(-1)).toEqual({ channel: "converse-turn-end", payload: { gen: 1, total: 2 } });
    expect(session.lastResponse.text).toBe("Hello there. How are you?");
    expect(session.lastTurnInfo).toEqual({ firstTokenMs: 12, totalMs: 40, mode: "live" });

    session.onPlayerState({ gen: 1, playIndex: 0, playing: true, drained: false });
    expect(session.state).toBe("speaking");
    session.onPlayerState({ gen: 1, playIndex: 1, playing: false, drained: true });
    expect(session.state).toBe("listening");
    expect(session.getState().stateLog.map((e: any) => e.state)).toEqual([
      "idle",
      "thinking",
      "speaking",
      "listening",
    ]);
  });

  it("goes straight to listening when the answer has nothing to speak", () => {
    const { session } = makeSession();
    session.sendUtterance("hi");
    session._onTurnStart({ gen: 1 });
    session._onTurnEnd({ gen: 1 });

    expect(session.state).toBe("listening");
    expect(session.lastTurnInfo).toEqual({ firstTokenMs: null, totalMs: null, mode: null });
  });

  it("holds a queued turn's sentences until the previous answer has drained", () => {
    const { session, sent } = makeSession();
    session.sendUtterance("first");
    session._onTurnStart({ gen: 1 });
    session._onDelta("Answer one.");
    session._onTurnEnd({ gen: 1 });
    session.onPlayerState({ gen: 1, playIndex: 0, playing: true, drained: false });

    session.sendUtterance("second");
    session._onTurnStart({ gen: 2 });
    session._onDelta("Answer two.");
    session._onTurnEnd({ gen: 2 });

    // Still playing turn 1: turn 2 must not reset the player yet.
    expect(sentences(sent).map((s) => s.gen)).toEqual([1]);
    expect(session.deferred).toHaveLength(2);

    session.onPlayerState({ gen: 1, playIndex: 0, playing: false, drained: true });
    expect(sentences(sent).map((s) => s.text)).toEqual(["Answer one.", "Answer two."]);
    expect(sent.at(-1)).toEqual({ channel: "converse-turn-end", payload: { gen: 2, total: 1 } });
    // Turn 2 is the live one and has not played yet.
    expect(session.state).toBe("thinking");

    session.onPlayerState({ gen: 2, playIndex: 0, playing: true, drained: false });
    session.onPlayerState({ gen: 2, playIndex: 0, playing: false, drained: true });
    expect(session.state).toBe("listening");
    expect(session.getState().recentResponses).toEqual([
      { gen: 1, sentences: ["Answer one."] },
      { gen: 2, sentences: ["Answer two."] },
    ]);
  });

  it("lands in listening when a queued turn ends empty behind a playing answer", () => {
    const { session } = makeSession();
    session.sendUtterance("first");
    session._onTurnStart({ gen: 1 });
    session._onDelta("Answer one.");
    session._onTurnEnd({ gen: 1 });
    session.onPlayerState({ gen: 1, playIndex: 0, playing: true, drained: false });

    session.sendUtterance("second");
    session._onTurnStart({ gen: 2 });
    session._onTurnEnd({ gen: 2 });
    expect(session.state).toBe("thinking");

    session.onPlayerState({ gen: 1, playIndex: 0, playing: false, drained: true });
    expect(session.state).toBe("listening");
    expect(session.stateLog.at(-1).reason).toBe("empty response after drain");
  });

  it("ignores player reports for a generation it no longer tracks", () => {
    const { session } = makeSession();
    session.sendUtterance("hi");
    session._onTurnStart({ gen: 1 });

    session.onPlayerState(null);
    session.onPlayerState({ gen: 7, playIndex: 0, playing: true, drained: false });
    expect(session.player).toBeNull();
    expect(session.state).toBe("thinking");
  });

  it("keeps only the four newest generations of sentences", () => {
    const { session } = makeSession();
    for (let gen = 1; gen <= 6; gen += 1) session._rememberSentence(gen, `s${gen}`);
    expect([...session.sentencesByGen.keys()]).toEqual([3, 4, 5, 6]);
  });

  it("bounds the state log on a long session", () => {
    const { session } = makeSession();
    for (let i = 0; i < STATE_LOG_LIMIT + 10; i += 1) {
      session.setState(i % 2 ? "thinking" : "listening", `step ${i}`);
    }
    expect(session.stateLog).toHaveLength(STATE_LOG_LIMIT);
    // Setting the current state again is not a transition.
    const before = session.stateLog.length;
    session.setState(session.state, "again");
    expect(session.stateLog).toHaveLength(before);
  });
});

describe("ConverseSession interrupts", () => {
  function speakingSession() {
    const { session, sent } = makeSession();
    session.sendUtterance("tell me");
    session._onTurnStart({ gen: 1 });
    session._onDelta("One. Two. Three. ");
    session.onPlayerState({ gen: 1, playIndex: 1, playing: true, drained: false });
    return { session, sent };
  }

  it("records what the user heard and hands it to the next utterance", () => {
    const { session, sent } = speakingSession();

    expect(session.interrupt("barge-in")).toEqual({
      turnGen: 2,
      from: "speaking",
      state: "listening",
    });
    expect(sent.at(-1)).toEqual({
      channel: "converse-interrupt",
      payload: { gen: 2, reason: "barge-in" },
    });
    expect(session.getState().pendingInterrupt).toEqual({
      heard: ["One."],
      cutOff: "Two.",
      unheard: ["Three."],
    });

    session.sendUtterance("wait");
    const wrapped = session.agent.send.mock.calls.at(-1)[0];
    expect(wrapped).toBe(
      '[You were interrupted mid-answer. The user heard: "One." ' +
        'You were cut off during: "Two." Never spoken: "Three." ' +
        "Do not repeat what was heard unless asked. The user now says:] wait"
    );
    // The context is used once.
    expect(session.pendingInterrupt).toBeNull();
  });

  it("drops the dead turn's late output", () => {
    const { session, sent } = speakingSession();
    session.interrupt("barge-in");
    const before = sentences(sent).length;

    session._onDelta("Late sentence. ");
    session._onTurnEnd({ gen: 1 });
    expect(sentences(sent)).toHaveLength(before);
    expect(sent.filter((s) => s.channel === "converse-turn-end")).toHaveLength(0);

    // A queued turn that was interrupted before it started stays dead too.
    session._onTurnStart({ gen: 2 });
    expect(session.state).toBe("listening");
  });

  it("tells the agent nothing was heard when it was cut off while thinking", () => {
    const { session } = makeSession();
    session.sendUtterance("tell me");
    session._onTurnStart({ gen: 1 });

    session.interrupt("stop");
    expect(session.pendingInterrupt).toEqual({ heard: [], cutOff: null, unheard: [] });
    expect(session.withInterruptContext("go on")).toBe(
      "[You were interrupted mid-answer. The user heard none of your answer. " +
        "Do not repeat what was heard unless asked. The user now says:] go on"
    );
  });

  /** Turn 1 is audible at `playIndex` when the queued turn 2 starts and speaks. */
  function queuedBehindPlayingSession(playIndex: number) {
    const { session, sent } = makeSession();
    session.sendUtterance("first");
    session._onTurnStart({ gen: 1 });
    session._onDelta("Old one. Old two. ");
    session.onPlayerState({ gen: 1, playIndex, playing: true, drained: false });

    session.sendUtterance("second");
    session._onTurnStart({ gen: 2 });
    session._onDelta("New one. ");
    // The queued turn is the live one, but the old answer owns the speakers.
    expect(session.state).toBe("thinking");
    return { session, sent };
  }

  it("names the sentence cut off when a queued turn started behind a playing answer", () => {
    const { session } = queuedBehindPlayingSession(0);

    expect(session.interrupt("barge-in")).toMatchObject({ from: "thinking", state: "listening" });
    expect(session.pendingInterrupt).toEqual({
      heard: [],
      cutOff: "Old one.",
      // The queued turn's answer was written but never reached the speakers.
      unheard: ["Old two.", "New one."],
    });
  });

  it("keeps what was played in full before the cut behind a queued turn", () => {
    const { session } = queuedBehindPlayingSession(1);

    session.interrupt("barge-in");
    expect(session.pendingInterrupt).toEqual({
      heard: ["Old one."],
      cutOff: "Old two.",
      unheard: ["New one."],
    });
  });

  it("lists every queued answer still waiting for the speakers as unheard", () => {
    const { session } = makeSession();
    session.sendUtterance("first");
    session._onTurnStart({ gen: 1 });
    session._onDelta("Old one. Old two. ");
    session.onPlayerState({ gen: 1, playIndex: 0, playing: true, drained: false });
    session.sendUtterance("second");
    session.sendUtterance("third");
    session._onTurnEnd({ gen: 1 });

    session._onTurnStart({ gen: 2 });
    session._onDelta("Mid one. ");
    session._onTurnEnd({ gen: 2 });
    session._onTurnStart({ gen: 3 });
    session._onDelta("New one. ");

    session.interrupt("barge-in");
    expect(session.pendingInterrupt).toEqual({
      heard: [],
      cutOff: "Old one.",
      unheard: ["Old two.", "Mid one.", "New one."],
    });
  });

  it("does not count an answer that already played out as never spoken", () => {
    const { session } = makeSession();
    session.sendUtterance("first");
    session._onTurnStart({ gen: 1 });
    session._onDelta("Old one.");
    session._onTurnEnd({ gen: 1 });
    session.onPlayerState({ gen: 1, playIndex: 0, playing: true, drained: false });
    session.onPlayerState({ gen: 1, playIndex: 1, playing: false, drained: true });
    expect(session.state).toBe("listening");

    session.sendUtterance("second");
    session._onTurnStart({ gen: 2 });
    session._onDelta("New one. ");

    session.interrupt("stop");
    // The player's last report is still turn 1's drain; none of turn 2 played.
    expect(session.pendingInterrupt).toEqual({ heard: [], cutOff: null, unheard: ["New one."] });
  });

  it("counts a queued answer that never started playing as unheard", () => {
    const { session } = makeSession();
    session.sendUtterance("first");
    session._onTurnStart({ gen: 1 });
    session._onDelta("Old one. ");

    session.sendUtterance("second");
    session._onTurnStart({ gen: 2 });
    session._onDelta("New one. ");

    session.interrupt("stop");
    expect(session.pendingInterrupt).toEqual({
      heard: [],
      cutOff: null,
      unheard: ["Old one.", "New one."],
    });
  });

  it("survives an interrupt with no response record for the answer on the speakers", () => {
    const { session } = makeSession();
    session.sendUtterance("tell me");
    session._onTurnStart({ gen: 1 });
    session._onDelta("One. ");
    expect(session.speakingGen).toBe(1);
    // Not a state the session reaches by itself; the accounting must not throw on it.
    session.sentencesByGen.clear();
    session.lastResponse = null;

    expect(() => session.interrupt("stop")).not.toThrow();
    expect(session.pendingInterrupt).toEqual({ heard: [], cutOff: null, unheard: [] });
  });

  it("leaves no context when interrupted from idle", () => {
    const { session } = makeSession();
    session.interrupt("nothing");
    expect(session.pendingInterrupt).toBeNull();
    expect(session.withInterruptContext("hi")).toBe("hi");
  });
});

describe("ConverseSession service lines and permissions", () => {
  it("speaks a service line only during a live turn", () => {
    const { session, sent } = makeSession();
    session._speakServiceLine("Need approval.");
    expect(sentences(sent)).toHaveLength(0);

    session.sendUtterance("do it");
    session._onTurnStart({ gen: 1 });
    session._speakServiceLine("Need approval.");
    expect(sentences(sent)).toEqual([{ gen: 1, index: 0, text: "Need approval." }]);

    session.stop();
    session._speakServiceLine("After stop.");
    expect(sentences(sent)).toHaveLength(1);
  });

  it("reports that permission answers need the relay", () => {
    const { session } = makeSession();
    expect(session.setPermissionAutoAnswer("allow")).toEqual({
      armed: null,
      reason: "relay-not-active",
    });
    expect(session.answerPermission("p1", "deny")).toEqual({
      answered: false,
      reason: "relay-not-active",
    });

    const relay = {
      setAutoAnswer: vi.fn(() => "allow"),
      answer: vi.fn(() => true),
      getLog: vi.fn(() => [{ id: "p1", behavior: "deny" }]),
      stop: vi.fn(),
    };
    session.relay = relay;
    expect(session.setPermissionAutoAnswer("allow")).toEqual({ armed: "allow" });
    expect(session.answerPermission("p1", "deny")).toEqual({ answered: true });
    expect(relay.answer).toHaveBeenCalledWith("p1", { behavior: "deny" });
    expect(session.getState().permissionRelay).toBe(true);

    // Stopping keeps the log readable after the relay is gone.
    session.stop();
    expect(relay.stop).toHaveBeenCalledTimes(1);
    expect(session.getState()).toMatchObject({
      permissionRelay: false,
      permissionLog: [{ id: "p1", behavior: "deny" }],
      running: false,
    });
  });
});

describe("ConverseSession lifecycle", () => {
  it("stops once, fences every turn, and stops the agent", () => {
    const { session, sent } = makeSession();
    session.sendUtterance("hi");
    session._onTurnStart({ gen: 1 });

    const state = session.stop("closed");
    expect(state).toMatchObject({ state: "idle", running: false });
    expect(session.agent.stop).toHaveBeenCalledTimes(1);
    expect(sent.at(-1)).toEqual({
      channel: "converse-interrupt",
      payload: { gen: 2, reason: "closed" },
    });

    session.stop("again");
    expect(session.agent.stop).toHaveBeenCalledTimes(1);
    // A stopped session ignores a late turn start.
    session._onTurnStart({ gen: 3 });
    expect(session.state).toBe("idle");
  });

  it("describes itself before the agent exists", () => {
    const sent: Sent[] = [];
    const session = new ConverseSession({
      send: (c: string, p: any) => sent.push({ channel: c, payload: p }),
      mock: true,
      model: "sonnet",
    });
    expect(session.getState()).toMatchObject({
      state: "idle",
      agentMode: "mock",
      model: "sonnet",
      cwd: os.tmpdir(),
      resumedFrom: null,
      permissionRelay: false,
      permissionLog: [],
      running: true,
    });

    const live = new ConverseSession({});
    expect(live.getState().agentMode).toBe("live");
    // A missing send callback is tolerated.
    expect(() => live.interrupt("x")).not.toThrow();
  });

  it("records the CLI's session id for the folder", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-converse-"));
    try {
      const storePath = path.join(dir, "sessions.json");
      const { session } = makeSession({ cwd: dir, sessionStorePath: storePath });

      session._rememberSessionId("abc-123");
      expect(session.sessionId).toBe("abc-123");
      expect(fs.readFileSync(storePath, "utf8")).toContain("abc-123");

      // The next session for the same folder can resume it.
      const resumed = new ConverseSession({ cwd: dir, sessionStorePath: storePath, resume: true });
      expect(resumed.resumedFrom).toBe("abc-123");

      // A store that cannot be written costs the resume, never the session.
      const broken = new ConverseSession({
        cwd: dir,
        sessionStorePath: path.join(dir, "missing", "\0bad"),
      });
      expect(() => broken._rememberSessionId("zzz")).not.toThrow();
      expect(broken.sessionId).toBe("zzz");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs a whole mock conversation turn end to end", async () => {
    vi.useFakeTimers();
    const sent: Sent[] = [];
    const session = new ConverseSession({
      send: (channel: string, payload: any) => sent.push({ channel, payload }),
      mock: true,
    });

    const started = await session.start();
    expect(started).toMatchObject({ state: "idle", agentMode: "mock" });

    expect(session.sendUtterance("hello")).toMatchObject({ accepted: true, agentMode: "mock" });
    await vi.advanceTimersByTimeAsync(500);

    expect(sentences(sent).map((s) => s.text)).toEqual([
      "Mock reply sentence one.",
      "Mock reply sentence two.",
    ]);
    expect(sent.at(-1)).toEqual({ channel: "converse-turn-end", payload: { gen: 1, total: 2 } });
    session.stop();
  });
});

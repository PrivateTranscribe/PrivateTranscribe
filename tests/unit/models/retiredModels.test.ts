import { describe, it, expect, vi, afterEach } from "vitest";
import {
  RETIRED_MODEL_CHECK_MS,
  getRetiredModels,
  moveRetiredModels,
  replaceRetiredModel,
  watchRetiredModels,
  type RetiredModel,
} from "../../../src/models/retiredModels";
import {
  REASONING_PROVIDERS,
  getCloudModel,
  getReasoningProviders,
  getTranscriptionModels,
  isShutDown,
} from "../../../src/models/ModelRegistry";
import { API_ENDPOINTS } from "../../../src/config/constants";
import {
  describeRetiredModelMove,
  takeRetiredModelMoves,
} from "../../../src/utils/retiredModelNotice";

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    values,
  };
}

const TODAY = new Date("2026-12-10T12:00:00Z");

// OpenAI's deprecations page, read 2026-12-10. A retired cleanup model moves
// to the cheapest current replacement OpenAI lists for its family, so
// gpt-5-mini goes to gpt-6-luna rather than gpt-6.1-terra (about 3x per
// cleanup), and gpt-4.1-nano to gpt-6-luna rather than gpt-5.6-luna.
const EXPECTED_MOVES: Record<string, string> = {
  "gpt-4.1-nano": "gpt-6-luna",
  "gpt-5-mini": "gpt-6-luna",
  "gpt-5-nano": "gpt-6-luna",
};

// Rows added ahead of their date. They move nobody until it comes.
const DATED_MOVES: Array<{
  key: "reasoningModel" | "cloudTranscriptionModel";
  id: string;
  shutdown: string;
  replacement: string;
}> = [
  // OpenAI's deprecations page, read 2026-12-20, names the plain ids as well as
  // the dated snapshots, and gpt-6-luna as the replacement for both.
  {
    key: "reasoningModel",
    id: "gpt-4.1",
    shutdown: "2027-01-14",
    replacement: "gpt-6-luna",
  },
  {
    key: "reasoningModel",
    id: "gpt-4.1-mini",
    shutdown: "2027-01-14",
    replacement: "gpt-6-luna",
  },
  {
    key: "cloudTranscriptionModel",
    id: "whisper-1",
    shutdown: "2027-02-26",
    replacement: "gpt-transcribe",
  },
  {
    key: "cloudTranscriptionModel",
    id: "gpt-4o-transcribe",
    shutdown: "2027-02-26",
    replacement: "gpt-transcribe",
  },
  {
    key: "cloudTranscriptionModel",
    id: "gpt-4o-mini-transcribe",
    shutdown: "2027-02-26",
    replacement: "gpt-transcribe",
  },
];

const AFTER_EVERY_SHUTDOWN = new Date("2030-01-01T00:00:00Z");

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("retired models", () => {
  it("moves a saved choice of each retired OpenAI cleanup model to its replacement", () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    for (const [retired, replacement] of Object.entries(EXPECTED_MOVES)) {
      for (const provider of ["openai", null]) {
        const storage = memoryStorage({ reasoningModel: retired });
        if (provider) storage.setItem("reasoningProvider", provider);

        expect(moveRetiredModels(storage, TODAY)).toEqual({ reasoningModel: replacement });
        expect(storage.getItem("reasoningModel")).toBe(replacement);
      }
    }
  });

  it("covers every row in the table, and only those", () => {
    const expected = {
      ...EXPECTED_MOVES,
      ...Object.fromEntries(DATED_MOVES.map((move) => [move.id, move.replacement])),
    };
    const rows = getRetiredModels();
    expect(Object.fromEntries(rows.map((row) => [row.id, row.replacementId]))).toEqual(expected);
    expect(rows).toHaveLength(Object.keys(expected).length);
  });

  it("moves each dated model on its shutdown date and not a day before", () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    for (const move of DATED_MOVES) {
      const providerKey =
        move.key === "reasoningModel" ? "reasoningProvider" : "cloudTranscriptionProvider";
      const dayBefore = new Date(`${move.shutdown}T00:00:00Z`);
      dayBefore.setUTCDate(dayBefore.getUTCDate() - 1);
      const onTheDay = new Date(`${move.shutdown}T00:00:00Z`);

      for (const provider of ["openai", null]) {
        const storage = memoryStorage({ [move.key]: move.id });
        if (provider) storage.setItem(providerKey, provider);
        expect(moveRetiredModels(storage, TODAY), move.id).toEqual({});
        expect(moveRetiredModels(storage, dayBefore), move.id).toEqual({});
        expect(moveRetiredModels(storage, onTheDay), move.id).toEqual({
          [move.key]: move.replacement,
        });
      }

      // Cleanup sends a GPT model to OpenAI under any provider but a custom
      // endpoint. Transcription sends it to the saved provider.
      const keeps = move.key === "reasoningModel" ? ["custom"] : ["custom", "groq"];
      for (const provider of keeps) {
        const storage = memoryStorage({ [move.key]: move.id, [providerKey]: provider });
        expect(
          moveRetiredModels(storage, AFTER_EVERY_SHUTDOWN),
          `${move.id} on ${provider}`
        ).toEqual({});
      }
    }
  });

  it("moves only to a model the user can pick and that is not itself retired", () => {
    for (const row of getRetiredModels()) {
      const end = replaceRetiredModel(row.setting, row.id, row.provider, AFTER_EVERY_SHUTDOWN);
      expect(end, row.id).not.toBe(row.id);
      if (row.setting === "reasoning") {
        expect(getCloudModel(end), `${row.id} -> ${end}`).toBeDefined();
        expect(getCloudModel(end)?.deprecated).toBeFalsy();
      } else {
        expect(getTranscriptionModels(row.provider).map((model) => model.id)).toContain(end);
      }
      expect(isShutDown(row.setting, row.provider, end, AFTER_EVERY_SHUTDOWN)).toBe(false);
    }
  });

  it("hides a model from the lists once its shutdown date has passed", () => {
    const shutDown = (provider: string, at: string) =>
      isShutDown("transcription", provider, "whisper-1", new Date(at));
    expect(shutDown("openai", "2027-02-25T23:59:00Z")).toBe(false);
    expect(shutDown("openai", "2027-02-26T00:00:00Z")).toBe(true);
    expect(shutDown("custom", "2030-01-01T00:00:00Z")).toBe(false);

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-02-25T12:00:00Z"));
    expect(getTranscriptionModels("openai").map((model) => model.id)).toEqual([
      "gpt-transcribe",
      "gpt-4o-mini-transcribe",
      "gpt-4o-transcribe",
      "whisper-1",
    ]);
    vi.setSystemTime(new Date("2027-02-26T00:00:00Z"));
    expect(getTranscriptionModels("openai").map((model) => model.id)).toEqual(["gpt-transcribe"]);
    expect(getTranscriptionModels("groq").length).toBeGreaterThan(0);
  });

  it("offers GPT-4.1 for cleanup until the day OpenAI stops it", () => {
    const offered = (at: string) =>
      getReasoningProviders(new Date(at)).openai.models.map((model) => model.value);
    expect(offered("2027-01-13T23:59:00Z")).toEqual(
      expect.arrayContaining(["gpt-4.1", "gpt-4.1-mini", "gpt-6-luna"])
    );
    const after = offered("2027-01-14T00:00:00Z");
    expect(after).toContain("gpt-6-luna");
    expect(after).not.toContain("gpt-4.1");
    expect(after).not.toContain("gpt-4.1-mini");
  });

  it("moves a running app's choice within the hour a shutdown date passes", () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const storage = memoryStorage({ cloudTranscriptionModel: "whisper-1" });
    const events: string[] = [];
    const fakeWindow = new EventTarget();
    fakeWindow.addEventListener("privatetranscribe-local-storage-change", (event) =>
      events.push((event as CustomEvent<{ key: string }>).detail.key)
    );
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", fakeWindow);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-02-25T23:30:00Z"));

    const stop = watchRetiredModels();
    expect(storage.getItem("cloudTranscriptionModel")).toBe("whisper-1");
    vi.advanceTimersByTime(RETIRED_MODEL_CHECK_MS);
    expect(storage.getItem("cloudTranscriptionModel")).toBe("gpt-transcribe");
    // The settings hooks and the notice in the same window hear about it.
    expect(events).toEqual(["cloudTranscriptionModel", "retiredModelNotices"]);
    stop();
  });

  it("no longer offers a retired model in the cleanup model list", () => {
    const offered = REASONING_PROVIDERS.openai.models.map((model) => model.value);
    for (const retired of Object.keys(EXPECTED_MOVES)) expect(offered).not.toContain(retired);
  });

  it("gives the GPT-6 replacements no reasoning effort, like the other current OpenAI models", () => {
    expect(getCloudModel("gpt-6-luna")?.reasoningEffort).toBe("none");
    expect(getCloudModel("gpt-6.1-terra")?.reasoningEffort).toBe("none");
  });

  it("leaves a notice naming both models for each move, once", () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const storage = {
      ...memoryStorage({
        reasoningModel: "gpt-5-mini",
        cloudTranscriptionModel: "whisper-1",
      }),
      removeItem(key: string) {
        this.values.delete(key);
      },
    };
    moveRetiredModels(storage, AFTER_EVERY_SHUTDOWN);

    const moves = takeRetiredModelMoves(storage);
    expect(moves).toEqual([
      { setting: "reasoning", fromName: "GPT-5 Mini", toName: "GPT-6 Luna" },
      { setting: "transcription", fromName: "Whisper", toName: "GPT Transcribe" },
    ]);
    expect(moves.map(describeRetiredModelMove)).toEqual([
      {
        title: "AI cleanup now uses GPT-6 Luna",
        description:
          "OpenAI retired GPT-5 Mini, so PrivateTranscribe switched to GPT-6 Luna. You can choose another model in AI Enhancement.",
      },
      {
        title: "Cloud transcription now uses GPT Transcribe",
        description:
          "OpenAI retired Whisper, so PrivateTranscribe switched to GPT Transcribe. You can choose another model in Dictation.",
      },
    ]);
    expect(takeRetiredModelMoves(storage)).toEqual([]);

    // Nothing moved, nothing to say.
    const alive = { ...memoryStorage({ reasoningModel: "gpt-6-luna" }), removeItem() {} };
    moveRetiredModels(alive, TODAY);
    expect(takeRetiredModelMoves(alive)).toEqual([]);
  });

  it("drops a notice it cannot read instead of failing", () => {
    const storage = {
      ...memoryStorage({ retiredModelNotices: "not json" }),
      removeItem(key: string) {
        this.values.delete(key);
      },
    };
    expect(takeRetiredModelMoves(storage)).toEqual([]);
    expect(storage.getItem("retiredModelNotices")).toBeNull();
    storage.setItem("retiredModelNotices", JSON.stringify([{ setting: "other" }, null]));
    expect(takeRetiredModelMoves(storage)).toEqual([]);
  });

  it("forgets chat completions remembered for OpenAI when a cleanup model moves", () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const elsewhere = "http://localhost:11434/v1";
    const storage = memoryStorage({
      reasoningModel: "gpt-5-mini",
      reasoningProvider: "openai",
      openAiEndpointPreference: JSON.stringify({
        [API_ENDPOINTS.OPENAI_BASE]: "chat",
        [elsewhere]: "chat",
      }),
    });
    moveRetiredModels(storage, TODAY);
    expect(JSON.parse(storage.getItem("openAiEndpointPreference") ?? "{}")).toEqual({
      [elsewhere]: "chat",
    });

    // No move, nothing forgotten.
    const kept = JSON.stringify({ [API_ENDPOINTS.OPENAI_BASE]: "chat" });
    const alive = memoryStorage({ reasoningModel: "gpt-6-luna", openAiEndpointPreference: kept });
    moveRetiredModels(alive, TODAY);
    expect(alive.getItem("openAiEndpointPreference")).toBe(kept);
  });

  it("keeps a custom endpoint's model, since that server may still serve the name", () => {
    const storage = memoryStorage({ reasoningModel: "gpt-5-mini", reasoningProvider: "custom" });
    expect(moveRetiredModels(storage, TODAY)).toEqual({});
    expect(storage.getItem("reasoningModel")).toBe("gpt-5-mini");
  });

  it("leaves a model that is still alive alone", () => {
    for (const model of [
      "gpt-5.6-luna",
      "gpt-4.1",
      "gpt-4.1-mini",
      "gpt-6-luna",
      "claude-sonnet-5",
    ]) {
      const storage = memoryStorage({ reasoningModel: model, reasoningProvider: "openai" });
      expect(moveRetiredModels(storage, TODAY)).toEqual({});
      expect(storage.getItem("reasoningModel")).toBe(model);
    }
    // Another model is untouched on the day GPT-4.1 stops, and gets no notice.
    for (const model of ["gpt-5.6-luna", "gpt-5.2", "gpt-6-luna", "claude-sonnet-5"]) {
      const storage = memoryStorage({ reasoningModel: model, reasoningProvider: "openai" });
      expect(moveRetiredModels(storage, new Date("2027-01-14T00:00:00Z"))).toEqual({});
      expect([...storage.values.keys()]).toEqual(["reasoningModel", "reasoningProvider"]);
    }
    for (const model of ["gpt-transcribe", "whisper-1", "gpt-4o-mini-transcribe"]) {
      const transcription = memoryStorage({ cloudTranscriptionModel: model });
      expect(moveRetiredModels(transcription, TODAY)).toEqual({});
    }
  });

  it("does nothing when no model is saved", () => {
    const storage = memoryStorage();
    expect(moveRetiredModels(storage, TODAY)).toEqual({});
    expect(storage.values.size).toBe(0);
  });

  it("follows a replacement that retired in turn, and stops on a loop", () => {
    const rows: RetiredModel[] = [
      {
        setting: "reasoning",
        provider: "openai",
        id: "gpt-a",
        name: "Test",
        shutdown: "2026-01-01",
        replacementId: "gpt-b",
      },
      {
        setting: "reasoning",
        provider: "openai",
        id: "gpt-b",
        name: "Test",
        shutdown: "2026-01-01",
        replacementId: "gpt-c",
      },
      {
        setting: "reasoning",
        provider: "openai",
        id: "gpt-x",
        name: "Test",
        shutdown: "2026-01-01",
        replacementId: "gpt-y",
      },
      {
        setting: "reasoning",
        provider: "openai",
        id: "gpt-y",
        name: "Test",
        shutdown: "2026-01-01",
        replacementId: "gpt-x",
      },
    ];
    expect(replaceRetiredModel("reasoning", "gpt-a", "openai", TODAY, rows)).toBe("gpt-c");
    expect(["gpt-x", "gpt-y"]).toContain(
      replaceRetiredModel("reasoning", "gpt-x", "openai", TODAY, rows)
    );
  });

  it("never stops the app from starting when storage throws", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = {
      getItem: () => {
        throw new Error("storage unavailable");
      },
      setItem: () => {},
    };
    expect(moveRetiredModels(broken, TODAY)).toEqual({});
  });
});

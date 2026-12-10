import { describe, it, expect, vi, afterEach } from "vitest";
import {
  getRetiredModels,
  moveRetiredModels,
  replaceRetiredModel,
  type RetiredModel,
} from "../../../src/models/retiredModels";
import {
  REASONING_PROVIDERS,
  getCloudModel,
  getTranscriptionModels,
} from "../../../src/models/ModelRegistry";

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    values,
  };
}

const TODAY = new Date("2026-12-10T12:00:00Z");

// OpenAI's deprecations page, read 2026-12-10. gpt-5-mini goes to gpt-6-luna,
// not OpenAI's gpt-6.1-terra, which costs about 3x per cleanup.
const EXPECTED_MOVES: Record<string, string> = {
  "gpt-4.1-nano": "gpt-5.6-luna",
  "gpt-5-mini": "gpt-6-luna",
  "gpt-5-nano": "gpt-6-luna",
};

afterEach(() => {
  vi.restoreAllMocks();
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
    const reasoningRows = getRetiredModels().filter((row) => row.setting === "reasoning");
    expect(Object.fromEntries(reasoningRows.map((row) => [row.id, row.replacementId]))).toEqual(
      EXPECTED_MOVES
    );
  });

  it("moves only to a model the user can pick and that is not itself retired", () => {
    for (const row of getRetiredModels()) {
      const end = replaceRetiredModel(row.setting, row.id, row.provider, TODAY);
      if (row.setting === "reasoning") {
        expect(getCloudModel(end), `${row.id} -> ${end}`).toBeDefined();
        expect(getCloudModel(end)?.deprecated).toBeFalsy();
      } else {
        expect(getTranscriptionModels(row.provider).map((model) => model.id)).toContain(end);
      }
      expect(replaceRetiredModel(row.setting, end, row.provider, TODAY)).toBe(end);
    }
  });

  it("no longer offers a retired model in the cleanup model list", () => {
    const offered = REASONING_PROVIDERS.openai.models.map((model) => model.value);
    for (const retired of Object.keys(EXPECTED_MOVES)) expect(offered).not.toContain(retired);
  });

  it("gives the GPT-6 replacements no reasoning effort, like the other current OpenAI models", () => {
    expect(getCloudModel("gpt-6-luna")?.reasoningEffort).toBe("none");
    expect(getCloudModel("gpt-6.1-terra")?.reasoningEffort).toBe("none");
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
    const transcription = memoryStorage({ cloudTranscriptionModel: "gpt-transcribe" });
    expect(moveRetiredModels(transcription, TODAY)).toEqual({});
  });

  it("does nothing when no model is saved", () => {
    const storage = memoryStorage();
    expect(moveRetiredModels(storage, TODAY)).toEqual({});
    expect(storage.values.size).toBe(0);
  });

  describe("a row added ahead of its shutdown", () => {
    // whisper-1 is still in the transcription list, so it stays until its date.
    const rows: RetiredModel[] = [
      {
        setting: "transcription",
        provider: "openai",
        id: "whisper-1",
        shutdown: "2027-02-26",
        replacementId: "gpt-transcribe",
      },
    ];

    it("waits for the date while the model is still offered", () => {
      expect(replaceRetiredModel("transcription", "whisper-1", "openai", TODAY, rows)).toBe(
        "whisper-1"
      );
      expect(
        replaceRetiredModel("transcription", "whisper-1", "openai", new Date("2027-02-26"), rows)
      ).toBe("gpt-transcribe");
    });

    it("moves only the provider that shut it down", () => {
      const after = new Date("2027-03-01");
      expect(replaceRetiredModel("transcription", "whisper-1", null, after, rows)).toBe(
        "gpt-transcribe"
      );
      expect(replaceRetiredModel("transcription", "whisper-1", "custom", after, rows)).toBe(
        "whisper-1"
      );
      expect(replaceRetiredModel("transcription", "whisper-1", "groq", after, rows)).toBe(
        "whisper-1"
      );
      expect(replaceRetiredModel("reasoning", "whisper-1", "openai", after, rows)).toBe(
        "whisper-1"
      );
    });
  });

  it("follows a replacement that retired in turn, and stops on a loop", () => {
    const rows: RetiredModel[] = [
      {
        setting: "reasoning",
        provider: "openai",
        id: "gpt-a",
        shutdown: "2026-01-01",
        replacementId: "gpt-b",
      },
      {
        setting: "reasoning",
        provider: "openai",
        id: "gpt-b",
        shutdown: "2026-01-01",
        replacementId: "gpt-c",
      },
      {
        setting: "reasoning",
        provider: "openai",
        id: "gpt-x",
        shutdown: "2026-01-01",
        replacementId: "gpt-y",
      },
      {
        setting: "reasoning",
        provider: "openai",
        id: "gpt-y",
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

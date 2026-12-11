import { tmpdir } from "os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localStorageMock } from "../../setup";

vi.mock("electron", () => ({
  app: {
    getPath: () => tmpdir(),
    isReady: () => false,
  },
}));

vi.mock("../../../src/services/ReasoningService", () => ({
  default: {
    processText: vi.fn(),
    isAvailable: vi.fn().mockResolvedValue(false),
  },
}));

vi.mock("../../../src/helpers/contextPipeline", () => ({
  getContext: vi.fn(),
  isSmartContextEnabled: vi.fn(() => false),
  isFileIdentifiersEnabled: vi.fn(() => false),
  buildWhisperContextHint: vi.fn(),
  buildFileIdentifierHint: vi.fn(),
}));

vi.mock("../../../src/utils/languageCompat", () => ({
  resolveTranscriptionLanguage: vi.fn(() => null),
}));

import AudioManager from "../../../src/helpers/audioManager";
import { repairSplitDictionaryTerms } from "../../../src/utils/transcriptionTextRepair";

const WhisperManager = require("../../../src/helpers/whisper");

/** Counts every `new RegExp(...)` while it is installed. Literals are not counted. */
function countRegExpBuilds() {
  const RealRegExp = globalThis.RegExp;
  let builds = 0;
  globalThis.RegExp = new Proxy(RealRegExp, {
    construct(target, args) {
      builds += 1;
      return new target(...(args as [string, string?]));
    },
  });
  return {
    get builds() {
      return builds;
    },
    restore: () => {
      globalThis.RegExp = RealRegExp;
    },
  };
}

// The text cleanup runs on every dictation. Its regexes are built once per
// dictionary rather than once per dictation, and an edit still takes effect.
describe("text cleanup regexes are built once", () => {
  let counter: ReturnType<typeof countRegExpBuilds> | null = null;

  beforeEach(() => {
    (globalThis as any).localStorage = localStorageMock;
    Object.defineProperty(globalThis, "navigator", {
      value: { mediaDevices: null },
      writable: true,
      configurable: true,
    });
    localStorageMock.clear();
  });

  afterEach(() => {
    counter?.restore();
    counter = null;
  });

  it("builds no repetition pattern for a dictation", () => {
    const manager = new WhisperManager();
    counter = countRegExpBuilds();

    expect(manager.removeRepetitions("I like it I like it I like it a lot")).toBe(
      "I like it a lot"
    );
    expect(counter.builds).toBe(0);
  });

  it("builds the dictionary's patterns for the first dictation only", () => {
    localStorageMock.setItem("customDictionary", JSON.stringify(["OpenCode", "Østerbro"]));
    const manager: any = new AudioManager();

    expect(manager.applyDictionaryReplacements("try opencode in østerbro")).toBe(
      "try OpenCode in Østerbro"
    );
    counter = countRegExpBuilds();
    expect(manager.applyDictionaryReplacements("then OpenC ode from østerbro")).toBe(
      "then OpenCode from Østerbro"
    );
    expect(counter.builds).toBe(0);
  });

  it("uses an edited dictionary on the next dictation", () => {
    localStorageMock.setItem("customDictionary", JSON.stringify(["OpenCode"]));
    const manager: any = new AudioManager();
    expect(manager.applyDictionaryReplacements("synty and opencode")).toBe("synty and OpenCode");

    localStorageMock.setItem("customDictionary", JSON.stringify(["OpenCode", "Synty"]));
    expect(manager.applyDictionaryReplacements("synty and opencode")).toBe("Synty and OpenCode");

    localStorageMock.setItem("customDictionary", JSON.stringify([]));
    expect(manager.applyDictionaryReplacements("synty and opencode")).toBe("synty and opencode");
  });

  it("repairs split terms with cached patterns until the terms change", () => {
    expect(repairSplitDictionaryTerms("use Open Code", ["OpenCode"])).toBe("use OpenCode");
    counter = countRegExpBuilds();
    expect(repairSplitDictionaryTerms("use Open Code", ["OpenCode"])).toBe("use OpenCode");
    expect(counter.builds).toBe(0);
    counter.restore();
    counter = null;

    expect(repairSplitDictionaryTerms("Open Code and Syn Ty", ["OpenCode", "SynTy"])).toBe(
      "OpenCode and SynTy"
    );
  });
});

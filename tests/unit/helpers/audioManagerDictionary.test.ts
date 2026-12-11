import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localStorageMock } from "../../setup";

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

describe("AudioManager custom dictionary", () => {
  beforeEach(() => {
    (globalThis as any).localStorage = localStorageMock;
    Object.defineProperty(globalThis, "navigator", {
      value: { mediaDevices: null },
      writable: true,
      configurable: true,
    });
    localStorageMock.clear();
  });

  it("sends the dictionary as a bare term list with no instruction filler", () => {
    localStorageMock.setItem(
      "customDictionary",
      JSON.stringify(["Synty", "PrivateTranscribe", "OpenCode"])
    );

    const manager = new AudioManager();

    expect(manager.getCustomDictionaryPrompt()).toBe("Synty, PrivateTranscribe, OpenCode");
  });

  it("returns no prompt when the dictionary is empty", () => {
    localStorageMock.setItem("customDictionary", JSON.stringify([]));

    const manager = new AudioManager();

    expect(manager.getCustomDictionaryPrompt()).toBeNull();
  });

  it("ignores a leftover dictionaryEntryModes key from older versions", () => {
    localStorageMock.setItem("customDictionary", JSON.stringify(["Synty", "OpenCode"]));
    localStorageMock.setItem(
      "dictionaryEntryModes",
      JSON.stringify({ Synty: "hint", OpenCode: "priority" })
    );

    const manager = new AudioManager();

    expect(manager.getCustomDictionaryPrompt()).toBe("Synty, OpenCode");
    // "Synty" was previously mode "hint", which skipped repair. Every term is repaired now.
    expect(manager.applyDictionaryReplacements("Use synty with opencode.")).toBe(
      "Use Synty with OpenCode."
    );
  });

  it("repairs casing and accidental internal splits for every term", () => {
    localStorageMock.setItem(
      "customDictionary",
      JSON.stringify(["Synty", "PrivateTranscribe", "OpenCode"])
    );

    const manager = new AudioManager();

    expect(
      manager.applyDictionaryReplacements(
        "Use synty with Pri vate Trans cribe, opencode, and open code."
      )
    ).toBe("Use Synty with PrivateTranscribe, OpenCode, and open code.");
  });

  it("leaves a genuine mishearing alone, since repair is spelling only", () => {
    localStorageMock.setItem("customDictionary", JSON.stringify(["PrivateTranscribe"]));

    const manager = new AudioManager();

    // Correction Memory handles this case, not the dictionary.
    expect(manager.applyDictionaryReplacements("provoca works")).toBe("provoca works");
  });

  it("does not touch dictionary terms embedded inside a longer word", () => {
    localStorageMock.setItem("customDictionary", JSON.stringify(["Synty"]));

    const manager = new AudioManager();

    expect(manager.applyDictionaryReplacements("syntyphoid is unrelated")).toBe(
      "syntyphoid is unrelated"
    );
  });

  it("repairs terms that start or end with a letter like ø, æ or é", () => {
    // \b only knows ASCII letters, so these were never matched at all.
    localStorageMock.setItem("customDictionary", JSON.stringify(["Østerbro", "Ærø", "Café"]));

    const manager = new AudioManager();

    expect(manager.applyDictionaryReplacements("jeg bor på østerbro, ikke ærø")).toBe(
      "jeg bor på Østerbro, ikke Ærø"
    );
    expect(manager.applyDictionaryReplacements("mød mig på café")).toBe("mød mig på Café");
  });

  it("leaves a term like Øl alone inside a Danish compound", () => {
    localStorageMock.setItem("customDictionary", JSON.stringify(["Øl", "Ål"]));

    const manager = new AudioManager();

    expect(manager.applyDictionaryReplacements("en tuborgøl og sushiål")).toBe(
      "en tuborgøl og sushiål"
    );
  });

  it("repairs terms that start or end with a symbol, such as .NET and C++", () => {
    localStorageMock.setItem("customDictionary", JSON.stringify([".NET", "C++"]));

    const manager = new AudioManager();

    expect(manager.applyDictionaryReplacements("we use .net and c++ code")).toBe(
      "we use .NET and C++ code"
    );
  });

  // #154: the rule is keepsEngineCasing in src/utils/ordinaryWords.js.
  it("leaves a saved name that is also an ordinary word as the engine wrote it", () => {
    localStorageMock.setItem("customDictionary", JSON.stringify(["Hans", "Mark", "Will"]));
    localStorageMock.setItem("spokenLanguages", JSON.stringify(["da", "en"]));

    const manager = new AudioManager();

    expect(manager.applyDictionaryReplacements("hans bil er rød og hans hus er stort")).toBe(
      "hans bil er rød og hans hus er stort"
    );
    expect(manager.applyDictionaryReplacements("I will mark the task")).toBe(
      "I will mark the task"
    );
    expect(manager.applyDictionaryReplacements("Hans kommer i morgen")).toBe(
      "Hans kommer i morgen"
    );
  });

  it("still capitalises a saved name that is only a name", () => {
    localStorageMock.setItem("customDictionary", JSON.stringify(["Hans", "Søren"]));
    localStorageMock.setItem("spokenLanguages", JSON.stringify(["da"]));

    const manager = new AudioManager();

    expect(manager.applyDictionaryReplacements("hans bil og søren")).toBe("hans bil og Søren");
  });

  it("leaves an all-caps word that spells an ordinary word as the engine wrote it", () => {
    localStorageMock.setItem("customDictionary", JSON.stringify(["IT", "US", "HTTP"]));
    localStorageMock.setItem("spokenLanguages", JSON.stringify(["en"]));

    const manager = new AudioManager();

    expect(manager.applyDictionaryReplacements("it is late")).toBe("it is late");
    expect(manager.applyDictionaryReplacements("the IT department told us")).toBe(
      "the IT department told us"
    );
    expect(manager.applyDictionaryReplacements("the http server")).toBe("the HTTP server");
  });

  it("does not join ordinary words into a saved name at a sentence start", () => {
    localStorageMock.setItem("customDictionary", JSON.stringify(["Fisker", "Heather"]));
    localStorageMock.setItem("spokenLanguages", JSON.stringify(["da", "en"]));

    const manager = new AudioManager();

    expect(manager.applyDictionaryReplacements("Fisk er sundt.")).toBe("Fisk er sundt.");
    expect(manager.applyDictionaryReplacements("Heat her soup first.")).toBe(
      "Heat her soup first."
    );
  });

  it("capitalises a name that is ordinary only in a language the user does not speak", () => {
    localStorageMock.setItem("customDictionary", JSON.stringify(["Hans"]));
    localStorageMock.setItem("spokenLanguages", JSON.stringify(["en"]));

    const manager = new AudioManager();

    expect(manager.applyDictionaryReplacements("hans is coming")).toBe("Hans is coming");
  });

  it("writes a term holding $ as it is stored", () => {
    localStorageMock.setItem("customDictionary", JSON.stringify(["Ca$$h"]));

    const manager = new AudioManager();

    expect(manager.applyDictionaryReplacements("pay with ca$$h")).toBe("pay with Ca$$h");
  });
});

// Corrections the user confirmed are added to the dictionary prompt as hints.
// Correction Memory is a beta: with it off, none of them may leave the PC.
describe("AudioManager correction hints in the dictionary prompt", () => {
  const CORRECTIONS = [
    { source: "cube control", target: "kubectl", confirmed: true },
    { source: "julsgaard", target: "Julsgaard", confirmed: true },
    { source: "maybe", target: "Unconfirmed", confirmed: false },
  ];

  beforeEach(() => {
    (globalThis as any).localStorage = localStorageMock;
    Object.defineProperty(globalThis, "navigator", {
      value: { mediaDevices: null },
      writable: true,
      configurable: true,
    });
    localStorageMock.clear();
    localStorageMock.setItem("customDictionary", JSON.stringify(["Synty"]));
    (globalThis as any).electronAPI = {
      getCorrectionMemory: vi.fn().mockResolvedValue(CORRECTIONS),
    };
  });

  afterEach(() => {
    delete (globalThis as any).electronAPI;
  });

  it("leaves earlier corrections out of the prompt once the beta is turned off", async () => {
    let betaOn = true;
    const manager = new AudioManager();
    manager._checkBetaFeatureAccess = (featureId: string) =>
      featureId === "correction-memory" && betaOn;

    // A local dictation with the beta on reads the corrections and keeps them.
    await manager.refreshCorrectionHints();
    expect(manager.getCustomDictionaryPrompt()).toBe("Synty, kubectl, Julsgaard");

    // The user turns the beta off. The cloud path builds its prompt from this
    // call alone, so this is what a cloud provider is sent.
    betaOn = false;
    expect(manager.getCustomDictionaryPrompt()).toBe("Synty");
  });

  // A guard on the helper: the app never reads corrections without the check.
  it("adds no corrections when nothing has said the beta is on", async () => {
    const manager = new AudioManager();
    await manager.refreshCorrectionHints();
    expect(manager.getCustomDictionaryPrompt()).toBe("Synty");
  });
});

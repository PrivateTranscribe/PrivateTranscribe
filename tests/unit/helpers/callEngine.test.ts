import { describe, expect, it, vi } from "vitest";

const { CallEngine, raiseLevel, cleanText } = require("../../../src/helpers/callEngine");
const { CallLanguage } = require("../../../src/helpers/callLanguage");

function engine({
  parakeet = false,
  whisper = [] as string[],
  graphicsCard = true,
  parakeetText = "",
  whisperText = "",
} = {}) {
  const whisperManager = {
    isModelDownloaded: (name: string) => whisper.includes(name),
    usesGraphicsCard: () => graphicsCard,
    hasOtherModelLoaded: (name: string) => name !== "base",
    transcribeCallPiece: vi.fn(async () => ({ text: whisperText })),
  };
  const parakeetManager = {
    isModelDownloaded: () => parakeet,
    engine: { transcribeCallPiece: vi.fn(async () => parakeetText) },
  };
  return {
    engine: new CallEngine({ whisperManager, parakeetManager }),
    whisperManager,
    parakeetManager,
  };
}

/** A tone, `level` of 32768 loud. */
function tone(samples: number, level: number) {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    pcm.writeInt16LE(Math.round(level * Math.sin(i / 5)), i * 2);
  }
  return pcm;
}

describe("the engine a call runs on", () => {
  const both = { parakeet: true, whisper: ["turbo"] };

  it("uses Parakeet for English", () => {
    expect(engine(both).engine.plan({ language: "en" })).toEqual({
      ready: true,
      engine: "parakeet",
      model: "parakeet-tdt-0.6b-v3",
      live: true,
    });
  });

  it("uses Whisper for Danish, also when Parakeet is there", () => {
    expect(engine(both).engine.plan({ language: "da" })).toMatchObject({
      ready: true,
      engine: "whisper",
      model: "turbo",
    });
  });

  it("asks for Turbo instead of writing Danish with an engine that is bad at it", () => {
    const { engine: callEngine } = engine({ parakeet: true, whisper: ["base", "tiny"] });
    expect(callEngine.plan({ language: "da", dictationModel: "base" })).toEqual({
      ready: false,
      engine: "whisper",
      model: "turbo",
    });
  });

  it("finds the language with Whisper, unless the user speaks only English", () => {
    const plan = (spokenLanguages?: string[]) =>
      engine(both).engine.plan({ language: "auto", spokenLanguages }).engine;
    expect([plan(["da", "en"]), plan([]), plan()]).toEqual(["whisper", "whisper", "whisper"]);
    expect(plan(["en"])).toBe("parakeet");
  });

  it("shares the model dictation already has loaded when it is good enough", () => {
    const { engine: callEngine } = engine({ whisper: ["turbo", "large", "base"] });
    expect(callEngine.plan({ language: "da", dictationModel: "large" }).model).toBe("large");
    expect(callEngine.plan({ language: "da", dictationModel: "base" }).model).toBe("turbo");
    expect(callEngine.plan({ language: "da", dictationModel: "medium" }).model).toBe("turbo");
  });

  it("writes after the call on a PC without a graphics card for Whisper", () => {
    const { engine: callEngine } = engine({ whisper: ["turbo"], graphicsCard: false });
    expect(callEngine.plan({ language: "da" }).live).toBe(false);
  });
});

describe("writing one phrase", () => {
  const danish = {
    engine: "whisper",
    model: "turbo",
    language: new CallLanguage("da"),
    track: "them",
  };

  it("does not send silence to an engine", async () => {
    const { engine: callEngine, whisperManager } = engine();
    await expect(callEngine.transcribe(Buffer.alloc(32000), danish)).resolves.toBe("");
    expect(whisperManager.transcribeCallPiece).not.toHaveBeenCalled();
  });

  it("gives Whisper at least a second and a quarter, and says how long the sound was", async () => {
    const { engine: callEngine, whisperManager } = engine({ whisperText: " Ja, det gør vi. " });
    await expect(callEngine.transcribe(tone(8000, 9000), danish)).resolves.toBe("Ja, det gør vi.");
    const [wav, options] = whisperManager.transcribeCallPiece.mock.calls[0] as any[];
    expect(wav.length).toBe(44 + 20_000 * 2);
    expect(options).toEqual({ model: "turbo", language: "da", durationSeconds: 0.5 });
  });

  it("writes a phrase again when it was heard as a language the user does not speak", async () => {
    const { engine: callEngine, whisperManager } = engine();
    const write: any = whisperManager.transcribeCallPiece;
    write.mockImplementation(async (_wav: Buffer, { language }: { language: string }) =>
      language === "auto"
        ? {
            text: "Hva gjør vi",
            language: "norwegian",
            language_probabilities: { no: 0.5, da: 0.4 },
          }
        : { text: "Hvad gør vi" }
    );
    const options = { ...danish, language: new CallLanguage("auto", ["da", "en"]) };

    await expect(callEngine.transcribe(tone(16_000 * 4, 9000), options)).resolves.toBe(
      "Hvad gør vi"
    );
    expect(write.mock.calls.map(([, { language }]: any[]) => language)).toEqual(["auto", "da"]);
  });

  it("knows when dictation keeps another model in Whisper", () => {
    const { engine: calls } = engine();
    expect(calls.hasOtherModel({ engine: "whisper", model: "turbo" })).toBe(true);
    expect(calls.hasOtherModel({ engine: "whisper", model: "base" })).toBe(false);
    expect(calls.hasOtherModel({ engine: "parakeet", model: "v3" })).toBe(false);
  });

  it("takes hesitations out of Parakeet's text", async () => {
    const { engine: callEngine, parakeetManager } = engine({ parakeetText: "Uh, so it uh works." });
    const plan = {
      engine: "parakeet",
      model: "parakeet-tdt-0.6b-v3",
      language: new CallLanguage("en"),
    };
    await expect(callEngine.transcribe(tone(16000, 9000), plan)).resolves.toBe("So it works.");
    const [samples] = parakeetManager.engine.transcribeCallPiece.mock.calls[0] as any[];
    expect(samples).toBeInstanceOf(Float32Array);
    expect(parakeetManager.engine.transcribeCallPiece).toHaveBeenCalledTimes(1);
  });

  it("asks Parakeet once more, with silence around the sound, when it heard nothing", async () => {
    const { engine: callEngine, parakeetManager } = engine({ parakeetText: "" });
    const hear: any = parakeetManager.engine.transcribeCallPiece;
    hear.mockImplementation(async (samples: Float32Array) =>
      samples.length > 16_000 ? "Half of my list." : ""
    );
    const plan = { engine: "parakeet", model: "v3", language: new CallLanguage("en") };
    await expect(callEngine.transcribe(tone(16_000, 9000), plan)).resolves.toBe("Half of my list.");
    expect(hear.mock.calls.map(([samples]: any[]) => samples.length)).toEqual([16_000, 32_000]);

    hear.mockClear();
    hear.mockResolvedValue("");
    await expect(callEngine.transcribe(tone(16_000, 9000), plan)).resolves.toBe("");
    expect(hear).toHaveBeenCalledTimes(2);
  });
});

describe("raising quiet speech", () => {
  const peak = (pcm: Buffer) => {
    let max = 0;
    for (let i = 0; i < pcm.length; i += 2) max = Math.max(max, Math.abs(pcm.readInt16LE(i)));
    return max;
  };

  it("brings a friend who is 40 dB down to a normal level", () => {
    const raised = raiseLevel(tone(16000, 330));
    expect(peak(raised)).toBeGreaterThan(13_000);
    expect(peak(raised)).toBeLessThan(20_000);
  });

  it("is not fooled by one loud key press", () => {
    const pcm = tone(16000, 330);
    pcm.writeInt16LE(32000, 8000);
    expect(Math.abs(raiseLevel(pcm).readInt16LE(16))).toBeGreaterThan(
      Math.abs(pcm.readInt16LE(16)) * 20
    );
  });

  it("leaves loud speech as it is and calls near-zero sound silence", () => {
    const loud = tone(16000, 30000);
    expect(raiseLevel(loud)).toBe(loud);
    expect(raiseLevel(tone(16000, 1))).toBeNull();
    expect(raiseLevel(Buffer.alloc(0))).toBeNull();
  });
});

describe("cleaning the text", () => {
  it.each(["[Music]", "(griner)", "♪ la la ♪", "...", " ", "Danske tekster af Nicolai Winther"])(
    "drops %j, which nobody said",
    (text) => expect(cleanText(text)).toBe("")
  );

  it("keeps what somebody said", () => {
    expect(cleanText("Det er\n (måske) fint.")).toBe("Det er (måske) fint.");
    expect(cleanText("42")).toBe("42");
  });
});

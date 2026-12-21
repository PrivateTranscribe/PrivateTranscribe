import { describe, expect, it } from "vitest";

const { CallLanguage, WHOLE_SENTENCE_MS } = require("../../../src/helpers/callLanguage");

const LONG = WHOLE_SENTENCE_MS;
const SHORT = WHOLE_SENTENCE_MS - 1;
const heardAs = (language: string, language_probabilities: Record<string, number>) => ({
  text: "noget",
  language,
  language_probabilities,
});
const DANISH = heardAs("danish", { da: 0.97, en: 0.01 });
const ENGLISH = heardAs("english", { en: 0.97, da: 0.01 });
// What half a second of Danish can sound like.
const UNSURE = heardAs("english", { en: 0.5, da: 0.1, de: 0.2 });

const auto = (spoken: string[] = ["da", "en"]) => new CallLanguage("auto", spoken);

describe("the language of a call", () => {
  it("is the one the user picked", () => {
    const language = new CallLanguage("de", ["da", "en"]);
    expect(language).toMatchObject({ code: "de", automatic: false, candidates: ["de"] });
  });

  it("is heard in every phrase when the user picked none", () => {
    expect(auto()).toMatchObject({ code: "auto", automatic: true, candidates: ["da", "en"] });
    expect(auto([]).candidates).toEqual([]);
  });

  it("is kept as heard when the engine is sure, whatever was spoken before", () => {
    const language = auto();
    expect(language.heard("them", LONG, DANISH)).toBeNull();
    expect(language.heard("them", LONG, ENGLISH)).toBeNull();
    expect(language.heard("them", LONG, DANISH)).toBeNull();
    expect(language.heard("them", SHORT, ENGLISH)).toBeNull();
    expect(language.heard("you", SHORT, ENGLISH)).toBeNull();
  });

  it("leans on the last whole sentence when a short one is in doubt", () => {
    const language = auto();
    expect(language.heard("them", SHORT, UNSURE)).toBeNull();
    language.heard("them", LONG, DANISH);
    expect(language.heard("them", SHORT, UNSURE)).toBe("da");
    expect(language.heard("you", SHORT, UNSURE)).toBe("da");
  });

  it("follows each side of the call once that side has said a whole sentence", () => {
    const language = auto();
    language.heard("them", LONG, DANISH);
    language.heard("you", LONG, ENGLISH);
    expect(language.heard("you", SHORT, UNSURE)).toBeNull();
    expect(language.heard("them", SHORT, UNSURE)).toBe("da");
  });

  it("does not learn from a short phrase", () => {
    const language = auto();
    language.heard("them", SHORT, DANISH);
    expect(language.heard("them", SHORT, UNSURE)).toBeNull();
  });

  it("is Danish when Danish was taken for Norwegian", () => {
    const language = auto();
    const norwegian = heardAs("norwegian", { no: 0.5, da: 0.4, en: 0.01 });
    expect(language.heard("them", LONG, norwegian)).toBe("da");
    expect(language.heard("them", SHORT, UNSURE)).toBe("da");
  });

  it("stays a guest's own in a whole sentence, and is not expected from others", () => {
    const language = auto();
    language.heard("them", LONG, DANISH);
    const german = heardAs("german", { de: 0.97, da: 0.01, en: 0.01 });
    expect(language.heard("them", LONG, german)).toBeNull();
    expect(language.heard("them", SHORT, UNSURE)).toBe("da");
    // Half a second that sounds German is more likely Danish.
    expect(language.heard("them", SHORT, german)).toBe("da");
  });

  it("can be any language when the user named none", () => {
    const language = auto([]);
    expect(language.heard("them", LONG, heardAs("german", { de: 0.9, nl: 0.05 }))).toBeNull();
    expect(language.heard("them", SHORT, heardAs("dutch", { nl: 0.4, de: 0.3 }))).toBe("de");
  });

  it("is left alone without words, or without knowing how sure the engine was", () => {
    const language = auto();
    language.heard("them", LONG, DANISH);
    expect(language.heard("them", SHORT, { ...UNSURE, text: " " })).toBeNull();
    expect(language.heard("them", SHORT, { text: "yes", language: "english" })).toBeNull();
  });
});

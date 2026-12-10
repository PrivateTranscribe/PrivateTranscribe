/**
 * Guards the hand-written ordinary-word lists behind #154. A word missing from
 * a list only behaves as before the fix; a given name listed by mistake stops
 * that name being capitalised, so the lists stay lower case and name-free.
 */
import { describe, expect, it } from "vitest";
import {
  ORDINARY_WORDS,
  keepsEngineCasing,
  ordinaryWordsFor,
} from "../../../src/utils/ordinaryWords";

describe("keepsEngineCasing", () => {
  it("is true for a plain name that is an ordinary word in the user's languages", () => {
    expect(keepsEngineCasing("Hans", ["da"])).toBe(true);
    expect(keepsEngineCasing(" Will ", ["en"])).toBe(true);
    expect(keepsEngineCasing("Will", ordinaryWordsFor(["en"]))).toBe(true);
  });

  it("is false for a name that is not an ordinary word, or not in these languages", () => {
    expect(keepsEngineCasing("Søren", ["da"])).toBe(false);
    expect(keepsEngineCasing("Hans", ["en"])).toBe(false);
  });

  // Decision, not an oversight: these were saved to get exactly that spelling.
  it.each(["OpenCode", "Claude Code", "hans", "Hans2", "user_id"])(
    "by decision is false for %s, which is neither a plain name nor all caps",
    (word) => {
      expect(keepsEngineCasing(word, ["da", "en"])).toBe(false);
    }
  );

  it("is true for an all-caps word that spells an ordinary word", () => {
    expect(keepsEngineCasing("IT", ["en"])).toBe(true);
    expect(keepsEngineCasing("US", ["en"])).toBe(true);
    expect(keepsEngineCasing("HANS", ["da"])).toBe(true);
    expect(keepsEngineCasing("HTTP", ["en"])).toBe(false);
    expect(keepsEngineCasing("IT", ["da"])).toBe(false);
  });

  it("is false for a non-string", () => {
    expect(keepsEngineCasing(42, ["da"])).toBe(false);
  });
});

describe("ordinary-word lists", () => {
  it("hold the words from the issue", () => {
    expect(ORDINARY_WORDS.da.has("hans")).toBe(true);
    expect(ORDINARY_WORDS.en.has("will")).toBe(true);
    expect(ORDINARY_WORDS.en.has("mark")).toBe(true);
  });

  it.each([
    "søren",
    "peter",
    "john",
    "lars",
    "mette",
    "anna",
    "kristian",
    "tine",
    "møller",
    "lone",
    "slack",
    "cursor",
  ])("never list the name %s, which the dictionary should keep capitalising", (name) => {
    for (const set of Object.values(ORDINARY_WORDS)) expect(set.has(name)).toBe(false);
  });

  it("hold single lower-case words only", () => {
    for (const set of Object.values(ORDINARY_WORDS)) {
      for (const word of set) expect(word).toMatch(/^\p{Ll}+$/u);
    }
  });

  it("pick the lists for the given languages, or all of them when none is named", () => {
    expect(ordinaryWordsFor(["da"]).has("hans")).toBe(true);
    expect(ordinaryWordsFor(["da"]).has("will")).toBe(false);
    expect(ordinaryWordsFor([" EN "]).has("will")).toBe(true);
    for (const languages of [undefined, [], "da"]) {
      const words = ordinaryWordsFor(languages);
      expect(words.has("hans") && words.has("will")).toBe(true);
    }
  });

  it("give a named language with no list no ordinary words", () => {
    expect(ordinaryWordsFor(["de"]).size).toBe(0);
    expect(ordinaryWordsFor(["constructor"]).size).toBe(0);
    expect(ordinaryWordsFor(["de", "da"]).has("hans")).toBe(true);
  });

  // "tom" is Danish for "empty", a common word, so it stays in the Danish list
  // although Tom is a common name: the file's rule is the word's own frequency.
  it("keep tom in the Danish list as the common word for empty", () => {
    expect(ORDINARY_WORDS.da.has("tom")).toBe(true);
    expect(ORDINARY_WORDS.en.has("tom")).toBe(false);
  });

  it("merge two languages once, not on every dictation", () => {
    const merged = ordinaryWordsFor(["da", "en"]);
    expect(merged.has("hans") && merged.has("will")).toBe(true);
    expect(ordinaryWordsFor(["da", "en"])).toBe(merged);
  });
});

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import counted from "../fixtures/kokoroPhonemeIds.json";
const { estimateIds, splitReadableText } = require("../../../src/helpers/readAloudText");

/**
 * The splitter keeps each piece under Kokoro's limit by an estimate, so the
 * estimate must never be below the real count. The fixture holds real counts
 * from the shipped tokenizer and phonemizer for text the English prices do
 * not cover: spelled letters, unit abbreviations, other scripts, emoji and
 * other Latin languages. Regenerate it with scripts/count-kokoro-ids.mjs.
 */

const BUDGET = 470;
const LIMIT = 510;

describe("Read Aloud id estimate against real Kokoro counts", () => {
  for (const [kind, samples] of Object.entries(counted)) {
    it(`never prices ${kind} below its real id count`, () => {
      for (const { text, phonemeIds } of samples as { text: string; phonemeIds: number }[]) {
        expect(estimateIds(text), text.slice(0, 40)).toBeGreaterThanOrEqual(phonemeIds);
      }
    });
  }

  it("cuts a long text of each kind into pieces under the limit", async () => {
    for (const [kind, samples] of Object.entries(counted)) {
      const { text } = (samples as { text: string }[])[0];
      const long = Array.from({ length: 6 }, () => text).join(" ");
      const pieces = await splitReadableText(long, async (span: string) => [span]);
      // With the estimate at or above the real count, a piece under the
      // budget is under the engine's limit too.
      for (const piece of pieces) {
        expect(estimateIds(piece), `${kind}: ${piece.slice(0, 30)}`).toBeLessThanOrEqual(BUDGET);
      }
      expect(BUDGET).toBeLessThan(LIMIT);
    }
  });
});

describe("Read Aloud prices whole sentences fairly", () => {
  const plain =
    "We met at a cafe near the old harbour, where the waiter brought us a pot of coffee and two slices of cake.";

  it("prices one accented word as that word, not the whole sentence", () => {
    const accented = plain.replace("cafe", "café");
    expect(estimateIds(accented)).toBeLessThan(estimateIds(plain) * 1.05);
  });

  it("prices a sentence in capitals throughout as words, not spelled letters", () => {
    expect(estimateIds(plain.toUpperCase())).toBeLessThan(estimateIds(plain) * 1.2);
  });

  it("prices a contraction as one word, not a spelled stem and ending", () => {
    for (const [contraction, word] of [
      ["we're", "were"],
      ["isn't", "isnt"],
      ["they\u2019d", "theyd"],
      ["I'm", "Im"],
    ]) {
      // The apostrophe costs one id more than the word without it.
      expect(estimateIds(contraction), contraction).toBeLessThanOrEqual(estimateIds(word) + 1.5);
    }
  });

  it("reads each sentence of an ordinary English article as one piece", async () => {
    // Written for this test: six paragraphs with contractions, and one
    // sentence of 377 characters without a comma, full of contractions. A price change that
    // cuts ordinary prose earlier makes this count grow.
    const article = fs.readFileSync(
      path.join(__dirname, "../fixtures/readAloudEnglishArticle.txt"),
      "utf8"
    );
    const bySentence = async (span: string) => span.split(/(?<=[.!?])\s+/).filter(Boolean);
    // The reader splits the whole text into sentences, as the app does.
    const sentences = await bySentence(article);
    const pieces = await splitReadableText(article, bySentence);
    expect(pieces).toHaveLength(sentences.length);
  });
});

describe("Read Aloud cuts when no ordinary space fits", () => {
  const readAsOneSentence = (text: string) =>
    splitReadableText(text, async (span: string) => [span]);

  it("cuts at a no-break space rather than inside 1 000", async () => {
    // Every space but the one inside "1 000" is a no-break space, so no
    // ordinary cut fits and the fallback chooses.
    const sentence = Array.from({ length: 60 }, () => "costs\u00a01 000\u00a0kr").join("\u00a0");
    const pieces = await readAsOneSentence(sentence);
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) {
      expect(piece.startsWith("000")).toBe(false);
      expect(piece.endsWith(" 1")).toBe(false);
    }
  });

  it("keeps a currency sign with the amount after it", async () => {
    const sentence = Array.from({ length: 50 }, (_, i) => `it costs $ ${1200 + i} today`).join(" ");
    const pieces = await readAsOneSentence(sentence);
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) expect(piece.endsWith("$")).toBe(false);
  });
});

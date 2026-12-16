import { describe, expect, it } from "vitest";
const { splitReadableText, estimateIds } = require("../../../src/helpers/readAloudText");
const { sourceWords } = require("../../../src/helpers/kokoroWordTimings");

/**
 * Kokoro reads at most 510 phoneme ids of one utterance and drops the rest,
 * with no word timings past that. A sentence longer than that has to reach
 * the engine as several pieces, or its ending is never spoken.
 */

const BUDGET = 470;
// The sentence splitter is stubbed to return the text as one sentence, which
// is what a long sentence without a full stop does.
const readAsOneSentence = (text: string) => splitReadableText(text, async (span: string) => [span]);

const CLAUSE = "the team looked at the numbers again and agreed that the plan still made sense";
const THOUSAND = Array.from({ length: 13 }, () => CLAUSE)
  .join(", ")
  .slice(0, 1000)
  .trim();
const NUMBERS =
  "In 2026 the company sold 1,234,567 units at $1,299.99 each across 47 countries, up 12.5% on 2025, while costs rose from $3,456,789 to $4,567,890 over 365 days and the board met on 2026-12-10 at 23:59:59 to approve 7,777,777,777 shares";

function expectVerbatimPieces(pieces: string[], original: string) {
  expect(pieces.join(" ").replace(/\s+/g, " ")).toBe(original.replace(/\s+/g, " "));
  for (const piece of pieces) {
    expect(original).toContain(piece);
    expect(piece).toBe(piece.trim());
    expect(estimateIds(piece)).toBeLessThanOrEqual(BUDGET);
  }
}

describe("Read Aloud long sentences", () => {
  it("reads a 1,000 character sentence to its end in pieces cut at commas", async () => {
    expect(THOUSAND.length).toBeGreaterThanOrEqual(990);
    const pieces = await readAsOneSentence(THOUSAND);

    expect(pieces.length).toBeGreaterThanOrEqual(3);
    expectVerbatimPieces(pieces, THOUSAND);
    for (const piece of pieces.slice(0, -1)) expect(piece.endsWith(",")).toBe(true);
    // Balanced: the last piece is not a stub of a few words.
    expect(pieces[pieces.length - 1].length).toBeGreaterThan(THOUSAND.length / pieces.length / 2);
  });

  it("keeps every word of the sentence, in order, for the word highlight", async () => {
    const pieces = await readAsOneSentence(THOUSAND);
    const words = (text: string) => sourceWords(text).map((word: { text: string }) => word.text);
    expect(pieces.flatMap(words)).toEqual(words(THOUSAND));
    // Offsets are per piece, so each word's offset points at that word.
    for (const piece of pieces) {
      for (const word of sourceWords(piece)) {
        expect(piece.slice(word.start, word.end)).toBe(word.text);
      }
    }
  });

  it("cuts at a space when the sentence has no clause punctuation", async () => {
    const sentence = Array.from({ length: 13 }, () => CLAUSE).join(" and ");
    const pieces = await readAsOneSentence(sentence);
    expect(pieces.length).toBeGreaterThan(1);
    expectVerbatimPieces(pieces, sentence);
  });

  it("cuts number-heavy text early, since digits are read out as words", async () => {
    expect(NUMBERS.length).toBeLessThan(300);
    const pieces = await readAsOneSentence(NUMBERS);
    expect(pieces.length).toBeGreaterThan(1);
    expectVerbatimPieces(pieces, NUMBERS);
  });

  it("never cuts between the digit groups of 1 000", async () => {
    const sentence = Array.from({ length: 40 }, (_, i) => `item ${i} costs 1 000 kr`).join(" ");
    const pieces = await readAsOneSentence(sentence);
    expect(pieces.length).toBeGreaterThan(1);
    for (let i = 1; i < pieces.length; i++) {
      expect(/\d$/.test(pieces[i - 1]) && /^\d/.test(pieces[i])).toBe(false);
    }
  });

  it("keeps a short line of years whole, as the engine reads it today", async () => {
    // 228 ids with the real tokenizer, far under the limit.
    const years = "The totals for each year were 2016 2017 2018 2019 2020 2021 2022 2023 2024 2025";
    expect(await readAsOneSentence(years)).toEqual([years]);
    const scores = "Scores 1200 1237 1274 1311 1348 1385 1422 1459 1496 1533 1570 1607";
    expect(await readAsOneSentence(scores)).toEqual([scores]);
  });

  it("cuts a long list of years or amounts between numbers, never inside one", async () => {
    const lists = [
      "Revenue by year " + Array.from({ length: 30 }, (_, i) => 2000 + i).join(" "),
      "Amounts were " + Array.from({ length: 30 }, (_, i) => `$${1299 + i}.99`).join(" "),
      "Values " + Array.from({ length: 40 }, (_, i) => String(777777 + i * 1111)).join("\t"),
    ];
    for (const sentence of lists) {
      const pieces = await readAsOneSentence(sentence);
      expect(pieces.length).toBeGreaterThan(1);
      // Joined with spaces the pieces give back the sentence, so every cut is
      // at a space: no number is split into two.
      expectVerbatimPieces(pieces, sentence);
      // Balanced: no stub such as "Revenue by year" alone.
      const average = sentence.length / pieces.length;
      for (const piece of pieces) expect(piece.length).toBeGreaterThan(average / 2);
    }
  });

  it("does not cut at a no-break space or between a number and its unit sign", async () => {
    const filler = "the quick brown fox jumps over the lazy dog and keeps running ";
    const sentence = (filler.repeat(2) + "prices rose by 5 % and it costs 1\u00a0000 kr ")
      .repeat(4)
      .trim();
    const pieces = await readAsOneSentence(sentence);
    expect(pieces.length).toBeGreaterThan(1);
    expectVerbatimPieces(pieces, sentence);
    for (const piece of pieces) {
      expect(piece.startsWith("%")).toBe(false);
      expect(piece.startsWith("000")).toBe(false);
    }
  });

  it("cuts a very long sentence in linear time", async () => {
    const sentence = "word ".repeat(40_000);
    const started = performance.now();
    const pieces = await readAsOneSentence(sentence.trim());
    expect(performance.now() - started).toBeLessThan(500);
    expect(pieces.length).toBeGreaterThan(100);
  });

  it("still makes progress through text without any space", async () => {
    const sentence = "x".repeat(1000);
    const pieces = await readAsOneSentence(sentence);
    expect(pieces.join("")).toBe(sentence);
    for (const piece of pieces) expect(estimateIds(piece)).toBeLessThanOrEqual(BUDGET);
  });

  it("does not split an emoji in half", async () => {
    const sentence = "a\u{1F600}".repeat(300);
    const pieces = await readAsOneSentence(sentence);
    expect(pieces.join("")).toBe(sentence);
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    for (const piece of pieces) expect(loneSurrogate.test(piece)).toBe(false);
  });

  it("leaves ordinary sentences whole, also long ones the engine reads fine today", async () => {
    const short = "The model runs entirely on this machine, so nothing you dictate ever leaves it.";
    const long =
      "This is an ordinary English sentence with ordinary words in it, the kind of thing someone might write in an email to a colleague about a meeting next week, and it goes on for a while because the writer likes commas and does not like full stops at all, so it keeps adding clauses about the agenda, the room, the coffee, and who will bring the slides and the notes for it.";
    expect(long.length).toBeGreaterThan(360);
    expect(await readAsOneSentence(long)).toEqual([long]);
    expect(await splitReadableText(`${short} ${long}`, async () => [short, long])).toEqual([
      short,
      long,
    ]);
  });

  it("prices curly quotes, dashes and the ellipsis as punctuation, not as symbols", async () => {
    // 289 characters, 297 ids with the real tokenizer: read whole today.
    const typographic =
      "“It’s fine,” she said — and it was — because the team’s plan, the one they’d argued about for weeks… finally made sense; ‘nobody’ disagreed – not even the people who’d said “no” at first, and they’d said it loudly, ‘twice’, in the meeting — which nobody would forget for a long, long time…";
    expect(await readAsOneSentence(typographic)).toEqual([typographic]);
  });

  it("cuts a line of acronyms, which are read letter by letter", async () => {
    // 487 characters run past the 510 id limit with the real tokenizer.
    const acronyms = ["FBI", "CIA", "HTML", "CSS", "API", "SDK", "GPU", "DNS"];
    const sentence = Array.from({ length: 120 }, (_, i) => acronyms[i % acronyms.length]).join(" ");
    const pieces = await readAsOneSentence(sentence);
    expect(pieces.length).toBeGreaterThanOrEqual(3);
    expectVerbatimPieces(pieces, sentence);
  });
});

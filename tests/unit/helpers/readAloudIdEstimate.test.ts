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

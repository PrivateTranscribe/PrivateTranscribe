import { describe, expect, test } from "vitest";
const { cleanDictationTail } = require("../../../src/helpers/dictationTail");

// Shaped like a whisper-server verbose_json response: segment texts carry a
// leading space, and the text puts a line break after each segment.
const response = (segments: Array<[number, number, string]>) => ({
  text: segments.map(([, , text]) => `${text}\n`).join(""),
  segments: segments.map(([start, end, text]) => ({ start, end, text })),
});

describe("cleanDictationTail", () => {
  // Measured on the bundled engine (large-v3, FLEURS Danish clip 3 plus 3 s
  // of room noise): the invented repeat starts after the 14.46 s of speech.
  const danish = response([
    [0, 7.0, " De østafrikanske øer ligger i det indiske ocean ude for Afrikas"],
    [7.0, 8.08, " østkyst."],
    [16.18, 17.46, " Afrikas østkyst"],
  ]);

  test("drops a final segment that starts after the speech ended", () => {
    const { result, dropped } = cleanDictationTail(danish, { speechEndSeconds: 14.46 });
    expect(result.text).toBe(
      " De østafrikanske øer ligger i det indiske ocean ude for Afrikas\n østkyst.\n"
    );
    expect(result.segments).toHaveLength(2);
    expect(dropped).toMatchObject({ segments: 1, creditRemoved: false });
  });

  test("drops a credit segment at the speech end", () => {
    const { result } = cleanDictationTail(
      response([
        [0, 3.2, " Det er fint for mig."],
        [3.4, 5.0, " Danske tekster af Nicolai Winther."],
      ]),
      { speechEndSeconds: 3.4 }
    );
    expect(result.text).toBe(" Det er fint for mig.\n");
  });

  test("keeps every segment that starts before the speech end", () => {
    const { result, dropped } = cleanDictationTail(danish, { speechEndSeconds: 16.5 });
    expect(result).toBe(danish);
    expect(dropped).toBeNull();
  });

  test("never empties a dictation, even when the detector ended speech early", () => {
    const { result } = cleanDictationTail(danish, { speechEndSeconds: 0 });
    expect(result.segments).toHaveLength(1);
    expect(result.text).toBe(
      " De østafrikanske øer ligger i det indiske ocean ude for Afrikas\n"
    );
  });

  test("places a later piece's segments at its offset in the dictation", () => {
    const piece = response([
      [0, 4.0, " Første del af det sidste stykke."],
      [5.5, 6.0, " Sådan."],
    ]);
    expect(
      cleanDictationTail(piece, { speechEndSeconds: 95, offsetSeconds: 90 }).result.text
    ).toBe(" Første del af det sidste stykke.\n");
    expect(cleanDictationTail(piece, { speechEndSeconds: 96, offsetSeconds: 90 }).dropped).toBe(
      null
    );
  });

  test("strips a credit inside the last segment when no speech end is known", () => {
    const { result, dropped } = cleanDictationTail({
      text: " Vi ses i morgen. Danske tekster af Nicolai Winther.\n",
    });
    expect(result.text).toBe(" Vi ses i morgen.");
    expect(dropped).toMatchObject({ segments: 0, creditRemoved: true });
  });

  test("leaves a response without text alone", () => {
    const empty = { text: undefined };
    expect(cleanDictationTail(empty).result).toBe(empty);
  });
});

import { describe, expect, test } from "vitest";
const { cleanDictationTail } = require("../../../src/helpers/dictationTail");

// Shaped like a whisper-server verbose_json response: segment texts carry a
// leading space, and the text puts a line break after each segment.
const response = (segments: Array<[number, number, string]>) => ({
  text: segments.map(([, , text]) => `${text}\n`).join(""),
  segments: segments.map(([start, end, text]) => ({ start, end, text })),
});

describe("cleanDictationTail", () => {
  describe("a long final sentence over a breath", () => {
    const head = " The new page looks very good and nice.";
    const intro = " Hi, I'm Claudette, and I'm going to be talking about";
    const rest = " the application of the Google Cloud.";
    const timing = { speechEndSeconds: 7, durationSeconds: 7.5 };
    const wrapped = response([
      [0, 6.85, head],
      [6.85, 7.3, intro],
      [7.3, 7.5, rest],
    ]);

    test("cuts the entire sentence across Whisper's line wrap, keeping the real ending", () => {
      const { result, removedText } = cleanDictationTail(wrapped, timing);
      expect(result.text.trim()).toBe(head.trim());
      expect(result.segments).toEqual(wrapped.segments.slice(0, 1));
      expect(removedText).toBe((intro + rest).trim());
    });

    test("uses word times when the introduction shares a segment with speech", () => {
      const mixed = response([
        [0, 7.3, " That is all." + intro],
        [7.3, 7.5, rest],
      ]);
      const words = [
        { word: " That is all", start: 0, end: 6.7 },
        { word: ".", start: 6.7, end: 6.85 },
        { word: " Hi", start: 6.85, end: 7 },
        { word: intro.slice(3), start: 7, end: 7.3 },
      ];
      Object.assign(mixed.segments[0], { words });
      const { result } = cleanDictationTail(mixed, timing);
      expect(result.text.trim()).toBe("That is all.");
      expect(result.segments).toHaveLength(1);
      expect(result.segments[0]).toMatchObject({
        text: " That is all.",
        words: words.slice(0, 2),
      });
    });

    test("keeps the same introduction with time to say it", () => {
      const spoken = response([
        [0, 7, head],
        [7, 10, intro],
        [10, 12, rest],
      ]);
      expect(
        cleanDictationTail(spoken, { speechEndSeconds: 12, durationSeconds: 12.5 }).result
      ).toBe(spoken);
      expect(cleanDictationTail(spoken, { ...timing, durationSeconds: 12.5 }).result).toBe(spoken);
    });

    test("uses the last piece's clock and keeps a sentence that starts earlier in speech", () => {
      expect(
        cleanDictationTail(wrapped, {
          ...timing,
          speechEndSeconds: 97,
          offsetSeconds: 90,
        }).result.text.trim()
      ).toBe(head.trim());
      const earlier = response([
        [0, 6, head],
        [6, 7.5, intro + rest],
      ]);
      expect(cleanDictationTail(earlier, timing).result).toBe(earlier);
    });

    test("requires a sentence boundary, speech detection and usable timing", () => {
      for (const options of [
        { durationSeconds: 7.5 },
        { speechEndSeconds: 7 },
        { ...timing, durationSeconds: 0 },
      ]) {
        expect(cleanDictationTail(wrapped, options).result).toBe(wrapped);
      }
      for (const answer of [
        response([[0, 7.5, head + intro + rest]]),
        response([
          [0, 7, " The recording says"],
          [7, 7.5, intro + rest],
        ]),
        response([
          [0, 7, head],
          [7, 7.5, " Okay, send it."],
        ]),
        response([[7, 7.5, intro + rest]]),
      ]) {
        expect(cleanDictationTail(answer, timing).result).toBe(answer);
      }
    });
  });

  test("drops a credit segment that starts over the silence after the speech end", () => {
    const { result, dropped, removedText } = cleanDictationTail(
      response([
        [0, 3.2, " Det er fint for mig."],
        [3.8, 5.0, " Danske tekster af Nicolai Winther."],
      ]),
      { speechEndSeconds: 3.4 }
    );
    expect(result.text).toBe(" Det er fint for mig.\n");
    expect(result.segments).toHaveLength(1);
    expect(dropped).toMatchObject({ segments: 1 });
    expect(removedText).toBe("Danske tekster af Nicolai Winther.");
  });

  test("drops a known credit with no full stop before it only by its timing", () => {
    // whisper.cpp wraps segments at 60 characters, so a line break alone is
    // no sentence end. Over the silence the timing still removes the credit.
    const late = response([
      [0, 3.2, " Det er fint for mig"],
      [3.8, 5.0, " Danske tekster af Nicolai Winther."],
    ]);
    expect(cleanDictationTail(late, { speechEndSeconds: 3.4 }).result.text).toBe(
      " Det er fint for mig\n"
    );
    expect(cleanDictationTail(late).dropped).toBeNull();
  });

  // The audio the app sends: speech ends at 3.4 s, and prepareSpeechPcm keeps
  // 0.5 s after it in tail mode and 1.0 s in cleanup mode.
  const SPEECH_END = 3.4;
  const geometry = (pad: number, offset: number, head: string, tail: string) =>
    response([
      [0, SPEECH_END, head],
      [SPEECH_END + offset, SPEECH_END + pad, tail],
    ]);
  const MODES = [
    ["tail", 0.5],
    ["cleanup", 1.0],
  ] as const;
  const OFFSETS = [0, 0.2, 0.45];
  // Spoken dictations whose quiet last sentence the detector missed. Missed
  // real words started 0.04 to 0.21 s after its speech end (15 of 15).
  const SAID = [
    [" Thanks for the report.", " Transcribed by Sarah Jensen."],
    [" Musik av Benny Andersson.", " Text av Björn Ulvaeus."],
    [" I'll send the video tonight.", " Text av Bo."],
    [" I'll send the video tonight.", " Subs by Ann."],
  ] as const;

  describe.each(MODES)("in %s mode (%s s after the speech end)", (_mode, pad) => {
    describe.each([0.04, 0.21])("a missed last sentence at +%s s", (offset) => {
      test.each(SAID)("keeps %s + %s", (head, tail) => {
        const audio = geometry(pad, offset, head, tail);
        expect(cleanDictationTail(audio, { speechEndSeconds: SPEECH_END }).dropped).toBeNull();
      });
    });

    test.each([0.3, 0.45])("drops an unlisted credit at +%s s after a sentence", (offset) => {
      const audio = geometry(
        pad,
        offset,
        " Thanks for the report.",
        " Transcribed by Sarah Jensen."
      );
      expect(cleanDictationTail(audio, { speechEndSeconds: SPEECH_END }).result.text).toBe(
        " Thanks for the report.\n"
      );
    });

    describe.each([0, 0.1])("a known credit at +%s s", (offset) => {
      test.each([" Thanks for the report.", " Det er fint for mig"])(
        "is dropped after%s",
        (head) => {
          const audio = geometry(pad, offset, head, " Danske tekster af Nicolai Winther.");
          expect(cleanDictationTail(audio, { speechEndSeconds: SPEECH_END }).result.text).toBe(
            `${head}\n`
          );
        }
      );
    });

    test.each(OFFSETS)(
      "keeps a credit-shaped segment at +%s s after an unfinished sentence",
      (offset) => {
        const audio = geometry(pad, offset, " The report was", " transcribed by Sarah Jensen.");
        expect(cleanDictationTail(audio, { speechEndSeconds: SPEECH_END }).dropped).toBeNull();
      }
    );

    test.each(OFFSETS)("keeps a segment that is no credit at +%s s", (offset) => {
      const audio = geometry(pad, offset, " Thanks for the report.", " Okay, send it.");
      expect(cleanDictationTail(audio, { speechEndSeconds: SPEECH_END }).dropped).toBeNull();
    });

    test("keeps a credit-shaped segment that starts before the speech end", () => {
      const audio = response([
        [0, 2.0, " Thanks for the report."],
        [2.1, SPEECH_END + pad, " Transcribed by Sarah Jensen."],
      ]);
      expect(cleanDictationTail(audio, { speechEndSeconds: SPEECH_END }).dropped).toBeNull();
    });
  });

  test("keeps a credit-shaped segment that starts within the margin after the speech end", () => {
    // Real words the detector missed started 0.04 to 0.21 s after its end.
    const close = response([
      [0, 3.2, " Thanks for the report."],
      [3.6, 5.0, " Transcribed by Sarah Jensen."],
    ]);
    expect(cleanDictationTail(close, { speechEndSeconds: 3.4 }).dropped).toBeNull();
  });

  test.each([
    // Credit-shaped words a person says, stamped late by a detector that
    // missed them, after a sentence with no full stop or as the tail of a
    // sentence whisper.cpp wrapped at 60 characters.
    [" Who wrote these", " Tekster af Søren og Mette."],
    [" The page was automatically", " translated by Google."],
    [" Det hele kom fra", " Undertekster af DR."],
    [" Auf der Seite stand", " Untertitel von Netflix."],
    [" I hope you like the", " Subtitles by Rasmus Holm."],
  ])("keeps %s + %s, the tail of a sentence, even late", (head, tail) => {
    const wrapped = response([
      [0, 3.2, head],
      [3.8, 5.0, tail],
    ]);
    expect(cleanDictationTail(wrapped, { speechEndSeconds: 3.4 }).dropped).toBeNull();
  });

  test("drops an unlisted credit only when it starts after the speech end", () => {
    const late = response([
      [0, 3.2, " Thanks for the report."],
      [3.8, 5.0, " Transcribed by Sarah Jensen."],
    ]);
    expect(cleanDictationTail(late, { speechEndSeconds: 3.4 }).result.text).toBe(
      " Thanks for the report.\n"
    );
    // Spoken: the detector heard it, so it ends after the sentence.
    expect(cleanDictationTail(late, { speechEndSeconds: 5.0 }).dropped).toBeNull();
    // Inside the last real segment it is never cut, whatever the timing.
    const inside = response([[0, 5.0, " Thanks for the report. Transcribed by Sarah Jensen."]]);
    expect(cleanDictationTail(inside, { speechEndSeconds: 3.4 }).dropped).toBeNull();
    expect(cleanDictationTail(inside).dropped).toBeNull();
  });

  test("keeps a word Whisper placed after the speech end", () => {
    // Measured on the bundled engine: a quiet "Okay." the detector missed
    // came as its own segment starting 0.04 s after the speech end.
    const quiet = response([
      [0, 6.74, " Du kan se pyramiderne i mørket før showet begynder."],
      [6.88, 7.12, " Okay."],
    ]);
    expect(cleanDictationTail(quiet, { speechEndSeconds: 6.84 }).dropped).toBeNull();
    // Measured too: a repeat Whisper invented over room noise is no credit,
    // so it stays for the reader to see.
    const repeat = response([
      [0, 7.0, " De østafrikanske øer ligger i det indiske ocean ude for Afrikas"],
      [7.0, 8.08, " østkyst."],
      [16.18, 17.46, " Afrikas østkyst"],
    ]);
    expect(cleanDictationTail(repeat, { speechEndSeconds: 14.46 }).dropped).toBeNull();
  });

  test("never empties a dictation, even when the detector ended speech early", () => {
    const { result } = cleanDictationTail(
      response([
        [0, 2, " Undertekster af Rasmus Holm."],
        [2, 4, " Subtitles by Rasmus Holm."],
      ]),
      { speechEndSeconds: 0 }
    );
    expect(result.segments).toHaveLength(1);
    expect(result.text).toBe(" Undertekster af Rasmus Holm.\n");
  });

  test("places a later piece's segments at its offset in the dictation", () => {
    const piece = response([
      [0, 4.0, " Første del af det sidste stykke."],
      [5.5, 6.0, " Tekster af Rasmus Holm."],
    ]);
    expect(cleanDictationTail(piece, { speechEndSeconds: 95, offsetSeconds: 90 }).result.text).toBe(
      " Første del af det sidste stykke.\n"
    );
    expect(cleanDictationTail(piece, { speechEndSeconds: 96, offsetSeconds: 90 }).dropped).toBe(
      null
    );
  });

  test("strips a known credit inside the last segment when no speech end is known", () => {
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

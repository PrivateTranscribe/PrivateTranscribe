import { describe, expect, test } from "vitest";
import { classifyNonSpeechArtifact } from "../../../src/utils/nonSpeechArtifact";
import { CREDITS } from "./subtitleCreditLines";

const check = (text: string, durationSeconds = 8) =>
  classifyNonSpeechArtifact(text, { durationSeconds });

describe("speech duration in local dictations", () => {
  test.each(["Tak.", "Thank you.", "Okay."])("checks actual speech for %s", (text) => {
    const classify = (durationSeconds: number, detectedSpeechSeconds: number | null) =>
      classifyNonSpeechArtifact(text, { durationSeconds, detectedSpeechSeconds }).isArtifact;
    expect(classify(3.8, 0)).toBe(true);
    expect(classify(5.4, 0.55)).toBe(false);
    expect(classify(6, 5)).toBe(true);
    expect(classify(1.5, null)).toBe(false);
    expect(classify(5.4, NaN)).toBe(true);
  });
  test("a missed detection cannot suppress arbitrary text", () => {
    expect(
      classifyNonSpeechArtifact("Tak for hjælpen.", { detectedSpeechSeconds: 0 }).isArtifact
    ).toBe(false);
  });
  test("recognises the subtitle line generated from amplified breath", () => {
    expect(check("Undertekster av Nicolai Winther", 3.8).reason).toBe("subtitle-credit");
    expect(check("Undertekster av Anne Jensen", 3.8).isArtifact).toBe(false);
  });
});

describe("classifyNonSpeechArtifact, rules that need no corroboration", () => {
  // [Music] and [BANG] were both produced by this repo's own pipeline on
  // non-speech audio, and reach the paste today.
  test.each(["[Music]", "[BANG]", "[BLANK_AUDIO]", "(wind blowing)", "[Applause]"])(
    "drops the annotation %s whatever the recording length",
    (text) => {
      expect(check(text, 1)).toMatchObject({ isArtifact: true, reason: "annotation" });
    }
  );

  test.each([".", "...", "-", "!?"])("drops the wordless transcript %s", (text) => {
    expect(check(text, 1)).toMatchObject({ isArtifact: true, reason: "no-words" });
  });

  test.each([
    "Subtitles by the Amara.org community",
    "Transcription by ESO, translated by —",
    "Sous-titres réalisés par la communauté d'Amara.org",
    "Undertekster af Nicolai Winther",
    // Real Danish dictations ended with this one.
    "Danske tekster af Nicolai Winther.",
    "Tekster af Nicolai Winther",
    "Svensk text av Nicolai Winther",
    "Copyright WDR 2021",
    // Sourced lines a looser rule used to catch, now listed by name.
    "Sous-titres réalisés para la communauté d'Amara.org",
    "Subtítulos en español de Amara.org",
    "字幕由Amara.org社区提供",
    "Untertitel im Auftrag des ZDF für funk, 2017",
  ])("drops the subtitle credit %s", (text) => {
    expect(check(text, 1)).toMatchObject({ isArtifact: true, reason: "subtitle-credit" });
  });

  test("keeps a real sentence that happens to mention subtitles", () => {
    expect(check("Can you add subtitles by Friday please?")).toMatchObject({ isArtifact: false });
  });

  test.each([
    // whisper.cpp writes a line break between segments, and the local
    // engine's result turns it into a space before it reaches this check.
    "Subtitles by the Amara.org community\nSubtitles by the Amara.org community",
    "Subtitles by the Amara.org community Subtitles by the Amara.org community",
    "Danske tekster af Nicolai Winther Danske tekster af Nicolai Winther",
  ])("drops a credit Whisper wrote twice: %s", (text) => {
    expect(check(text, 1)).toMatchObject({ isArtifact: true, reason: "subtitle-credit" });
  });

  test("drops a credit Whisper repeated over a long silence", () => {
    // Ten copies run to 60 words, past any cap on the run as a whole.
    const text = Array(10).fill("Subtitles by the Amara.org community").join(" ");
    expect(check(text, 30)).toMatchObject({ isArtifact: true, reason: "subtitle-credit" });
  });

  test.each([
    // The Chinese full stop, which has no space after it.
    "字幕由Amara.org社区提供。",
    "字幕由Amara.org社区提供。字幕由Amara.org社区提供。",
    // A typographic apostrophe where the source has a straight one.
    "Cliquez-vous sur les sous-titres et abonnez-vous à la chaîne d’Amara.org.",
    "Sous-titres réalisés par la communauté d’Amara.org",
  ])("drops the punctuation variant %s", (text) => {
    expect(check(text, 1)).toMatchObject({ isArtifact: true, reason: "subtitle-credit" });
  });

  test("keeps speech that follows a repeated credit", () => {
    const text = `${Array(10).fill("Subtitles by the Amara.org community").join(" ")} and then we met`;
    expect(check(text, 30)).toMatchObject({ isArtifact: false });
  });

  test.each([
    "Subtitles by Friday would be great.",
    "Untertitel sind wichtig für uns.",
    "Sous-titres en français, s'il te plaît.",
    "Transcription by hand takes hours.",
    "Captions by default are off.",
    "Subs by the pool at noon.",
    "Tekstet av en venn.",
    "字幕太小了",
    // A credit shape naming nobody on the list pastes. This one was a test
    // case here, and no source lists it as something Whisper invents.
    "Subs by www.zeoranger.co.uk",
  ])("keeps a whole dictation that opens like a credit: %s", (text) => {
    expect(check(text, 1)).toMatchObject({ isArtifact: false });
  });

  // Every credit the end-of-dictation strip knows, alone, is dropped too:
  // the two checks read one list.
  test.each(CREDITS)("drops the known credit %s on its own", (credit) => {
    expect(check(credit, 1)).toMatchObject({ isArtifact: true, reason: "subtitle-credit" });
  });

  test("drops a transcript that is two credits", () => {
    expect(
      check("Danske tekster af Nicolai Winther. Subtitles by the Amara.org community.")
    ).toMatchObject({ isArtifact: true, reason: "subtitle-credit" });
  });

  test.each([
    "Danske tekster af Nicolai Winther. Vi ses i morgen klokken ti.",
    "Subtitles by the Amara.org community. Then I pushed the fix.",
    // Everyday Danish that opens like a credit, without a name after it.
    "Danske tekster af høj kvalitet er svære at lave.",
    "Undertekster af den slags skal vi have mange af.",
    "Tekster af og til lidt for meget",
    // A whole dictation a user could really say, with a credit's shape.
    "Text av Björn Ulvaeus.",
    "Tekster af Benny Andersson.",
    "Musik av Benny Andersson. Text av Björn Ulvaeus.",
    "Thanks for the report. Transcribed by Sarah Jensen.",
    "Vi bruger amara.org til undertekster i projektet.",
  ])("keeps real speech that opens like or follows a credit: %s", (text) => {
    expect(check(text)).toMatchObject({ isArtifact: false });
  });

  test("keeps a transcript that merely contains an annotation", () => {
    expect(check("[Music] and then I said hello")).toMatchObject({ isArtifact: false });
  });
});

describe("classifyNonSpeechArtifact, stock phrases", () => {
  test.each(["Thank you.", "thank you", "Thanks for watching!", "You", "Bye.", "Okay"])(
    "drops a lone %s from a recording too long to be one",
    (text) => {
      expect(check(text, 8)).toMatchObject({ isArtifact: true, reason: "stock-phrase" });
    }
  );

  // Dictation here is not English-only.
  test.each(["Tak.", "Mange tak", "Farvel."])("drops a lone Danish %s", (text) => {
    expect(check(text, 8)).toMatchObject({ isArtifact: true, reason: "stock-phrase" });
  });

  test("keeps a short dictation that really is just those words", () => {
    expect(check("Thank you.", 2)).toMatchObject({ isArtifact: false });
    expect(check("Tak.", 3.9)).toMatchObject({ isArtifact: false });
  });

  test("keeps a stock phrase that is part of a real sentence", () => {
    expect(check("Thank you for sending the report over.", 8)).toMatchObject({
      isArtifact: false,
    });
  });

  test("keeps everything else", () => {
    expect(check("I put the banana in my backpack yesterday.", 8)).toMatchObject({
      isArtifact: false,
    });
    expect(check("Yes", 30)).toMatchObject({ isArtifact: false });
    expect(check("Ja", 30)).toMatchObject({ isArtifact: false });
  });

  test("needs a known duration before dropping a stock phrase", () => {
    expect(classifyNonSpeechArtifact("Thank you.", {})).toMatchObject({ isArtifact: false });
  });

  test("passes empty text through untouched", () => {
    expect(check("")).toMatchObject({ isArtifact: false, reason: null });
  });
});

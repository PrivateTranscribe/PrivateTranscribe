import { describe, expect, test } from "vitest";
const {
  stripTrailingCredit,
  isCreditSentence,
  isKnownCreditLine,
  isCreditText,
} = require("../../../src/utils/subtitleCredit");
import { CREDITS } from "./subtitleCreditLines";

// One sentence per language: Danish, English, and a mix that switches
// between inside one dictation.
const SPEECH = {
  danish: "Vi tager mødet i morgen klokken ti, og så sender jeg referatet bagefter.",
  english: "Please send me the pull request when the build is green.",
  mixed: "Vi pusher fixet til main i morgen. Then I'll write the release notes.",
};

describe("stripTrailingCredit", () => {
  for (const [language, speech] of Object.entries(SPEECH)) {
    test.each(CREDITS)(`removes "%s" after ${language} speech`, (credit) => {
      expect(stripTrailingCredit(`${speech} ${credit}`)).toBe(speech);
    });
  }

  test.each([
    // whisper.cpp wraps segments at 60 characters, so a line break can fall
    // in the middle of a sentence. Text alone never cuts there; the timing
    // rule in dictationTail.js decides a credit written over the silence.
    " Det er fint for mig\n Danske tekster af Nicolai Winther.\n",
    " Whisper keeps inventing a line at the very end that says\n subtitles by the Amara.org community.\n",
    " Vi har lige set en film med\n danske tekster af Nicolai Winther.\n",
    " I visited\n Amara.org.\n",
  ])("keeps a known credit after a line break with no sentence end: %s", (text) => {
    expect(stripTrailingCredit(text)).toBe(text);
  });

  test.each([
    // An abbreviation's full stop before a lower-case word ends no sentence.
    "Jeg så filmen med bl.a. danske tekster af Nicolai Winther.",
    "We tried other sources, e.g. subtitles by the Amara.org community.",
    "Vi brugte f.eks. undertekster af Nicolai Winther.",
  ])("keeps a known credit after an abbreviation: %s", (text) => {
    expect(stripTrailingCredit(text)).toBe(text);
  });

  test("removes a known credit after a full stop and a segment line break", () => {
    expect(
      stripTrailingCredit(" Det er fint for mig.\n Danske tekster af Nicolai Winther.\n")
    ).toBe(" Det er fint for mig.");
  });

  test.each(["Subtítulos de eso.", "Svensk text OK."])("knows %s is no credit", (text) => {
    expect(isKnownCreditLine(text)).toBe(false);
    expect(stripTrailingCredit(`${SPEECH.english} ${text}`)).toBe(`${SPEECH.english} ${text}`);
  });

  test("knows Svensk text OK. has no credit shape either", () => {
    expect(isCreditSentence("Svensk text OK.")).toBe(false);
  });

  test("removes a credit Whisper wrote twice", () => {
    expect(
      stripTrailingCredit(
        `${SPEECH.danish} Danske tekster af Nicolai Winther. Subtitles by the Amara.org community`
      )
    ).toBe(SPEECH.danish);
  });

  test("removes a Danish credit after English speech", () => {
    expect(stripTrailingCredit(`${SPEECH.english} Danske tekster af Nicolai Winther.`)).toBe(
      SPEECH.english
    );
  });

  test.each([
    // The same words in the middle of real speech.
    `Danske tekster af Nicolai Winther. ${SPEECH.danish}`,
    `${SPEECH.english} Subtitles by the Amara.org community. ${SPEECH.danish}`,
    "Jeg skrev danske tekster af Nicolai Winther til filmen, og det gik fint.",
    "I said subtitles by Nicolai Winther were the best ones.",
    // A real last sentence that opens like a credit.
    `${SPEECH.english} Subtitles by Friday would be great.`,
    `${SPEECH.danish} Danske tekster af høj kvalitet er svære at lave.`,
    `${SPEECH.danish} Undertekster af den slags skal vi have mange af.`,
    `${SPEECH.english} Sous-titres pour les vidéos sont utiles.`,
    `${SPEECH.english} Untertitel für Videos sind wichtig.`,
    // A long attribution is a sentence, not a credit.
    `${SPEECH.english} Subtitles by Anna Bo Carl Dan Erik Finn Gert Hans.`,
    // Sentences a user could really say that have a credit's shape. Text alone
    // never removes them; dictationTail.js needs Whisper to place one after
    // the speech end as well.
    "Musik av Benny Andersson. Text av Björn Ulvaeus.",
    "Thanks for the report. Transcribed by Sarah Jensen.",
    "Tak for hjælpen. Vi bruger amara.org til undertekster i projektet.",
    `${SPEECH.danish} Undertekster af Rasmus Holm.`,
    `${SPEECH.english} Untertitel von ZDF sind gut.`,
    // A broadcaster or the Amara site named in real speech.
    "Rename the folder. HR 2025.",
    "Ring til dem. Subtitles by HR.",
    "Vi så det. ARD 2024.",
    "Thanks. Transcribed by a friend at Amara.org.",
  ])("keeps %s", (text) => {
    expect(stripTrailingCredit(text)).toBe(text);
  });

  test("leaves a transcript that is only a credit to the non-speech filter", () => {
    // classifyNonSpeechArtifact drops it with its own log reason.
    expect(stripTrailingCredit("Danske tekster af Nicolai Winther.")).toBe(
      "Danske tekster af Nicolai Winther."
    );
  });

  test.each([null, undefined, ""])("passes %s through", (value) => {
    expect(stripTrailingCredit(value)).toBe(value);
  });
});

describe("isKnownCreditLine", () => {
  test.each(CREDITS)("recognises %s", (credit) => {
    expect(isKnownCreditLine(credit)).toBe(true);
  });

  test.each([
    "Text av Björn Ulvaeus.",
    "Transcribed by Sarah Jensen.",
    "Vi bruger amara.org til undertekster i projektet.",
    "Undertekster af Rasmus Holm.",
  ])("does not know %s", (sentence) => {
    expect(isKnownCreditLine(sentence)).toBe(false);
  });
});

describe("isCreditSentence", () => {
  test.each([
    ...CREDITS,
    // Credit-shaped, though nobody knows them as Whisper's.
    "Text av Björn Ulvaeus.",
    "Transcribed by Sarah Jensen.",
    "Undertekster af Rasmus Holm.",
  ])("recognises the shape of %s", (credit) => {
    expect(isCreditSentence(credit)).toBe(true);
  });

  test.each([
    "Okay.",
    "Sådan.",
    "Subtitles by Friday would be great.",
    "Vi bruger amara.org til undertekster i projektet.",
  ])("finds no credit in %s", (sentence) => {
    expect(isCreditSentence(sentence)).toBe(false);
  });
});

describe("isCreditText", () => {
  test("needs every sentence to be a credit", () => {
    expect(isCreditText(" Undertekster af Rasmus Holm. Subtitles by Rasmus Holm.")).toBe(true);
    expect(isCreditText(" Okay. Undertekster af Rasmus Holm.")).toBe(false);
  });

  test.each([null, undefined, "", " . "])("finds no credit in %s", (value) => {
    expect(isCreditText(value)).toBe(false);
  });
});

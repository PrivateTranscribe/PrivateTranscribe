import { describe, expect, test } from "vitest";
const { stripTrailingCredit, isCreditSentence } = require("../../../src/utils/subtitleCredit");

// One sentence per language: Danish, English, and a mix that switches
// between inside one dictation.
const SPEECH = {
  danish: "Vi tager mødet i morgen klokken ti, og så sender jeg referatet bagefter.",
  english: "Please send me the pull request when the build is green.",
  mixed: "Vi pusher fixet til main i morgen. Then I'll write the release notes.",
};

// Credits Whisper writes over silence. The one seen in real Danish dictation first, then the
// forms from openai/whisper discussion 928 and the Bag of Hallucinations list.
const CREDITS = [
  "Danske tekster af Nicolai Winther.",
  "Tekster af Nicolai Winther",
  "Undertekster af Nicolai Winther.",
  "Tekstet av Nicolai Winther.",
  "Svensk text av Nicolai Winther.",
  "Svensktextning.nu",
  "Untertitel im Auftrag des ZDF für funk, 2017",
  "Untertitel der Amara.org-Community",
  "Untertitel von Stephanie Geiges",
  "Copyright WDR 2021",
  "SWR 2021",
  "Sous-titres réalisés par la communauté d'Amara.org",
  "Sous-titrage ST' 501",
  "Subtitles by the Amara.org community",
  "Subtitles by Nicolai Winther",
  "Transcription by CastingWords",
  "Closed captioning provided by the Imperial News Network",
  "Ondertiteld door de Amara.org gemeenschap",
  "Sottotitoli creati dalla comunità Amara.org",
];

describe("stripTrailingCredit", () => {
  for (const [language, speech] of Object.entries(SPEECH)) {
    test.each(CREDITS)(`removes "%s" after ${language} speech`, (credit) => {
      expect(stripTrailingCredit(`${speech} ${credit}`)).toBe(speech);
    });
  }

  test("treats whisper.cpp's segment line break as a sentence end", () => {
    // The credit is often its own segment, with no full stop before it.
    expect(
      stripTrailingCredit(" Det er fint for mig\n Danske tekster af Nicolai Winther.\n")
    ).toBe(" Det er fint for mig");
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

describe("isCreditSentence", () => {
  test.each(CREDITS)("recognises %s", (credit) => {
    expect(isCreditSentence(credit)).toBe(true);
  });
});

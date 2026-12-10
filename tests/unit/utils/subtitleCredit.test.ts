import { describe, expect, test } from "vitest";
const {
  stripTrailingCredit,
  isCreditSentence,
  isKnownCreditLine,
  isCreditText,
} = require("../../../src/utils/subtitleCredit");

// One sentence per language: Danish, English, and a mix that switches
// between inside one dictation.
const SPEECH = {
  danish: "Vi tager mødet i morgen klokken ti, og så sender jeg referatet bagefter.",
  english: "Please send me the pull request when the build is green.",
  mixed: "Vi pusher fixet til main i morgen. Then I'll write the release notes.",
};

// Credit lines Whisper is known to write over silence. The one seen in real Danish dictation
// first, then the forms from openai/whisper discussion 928 and the Bag of Hallucinations list.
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
  "Sottotitoli e revisione a cura di QTSS",
  "Sous-titres par l'Amara.org",
  "Untertitelung im Auftrag des ZDF, 2021",
  "Subtítulos realizados por la comunidad de Amara.org",
  "Subtítulos en español de Amara.org",
  "Sous-titres réalisés para la communauté d'Amara.org",
  "字幕由Amara.org社区提供",
  "Legendas pela comunidade Amara.org",
  "Napisy stworzone przez społeczność Amara.org",
  "Transcribed by https://otter.ai",
  "Translated by Amara.org Community",
  "Transcription by ESO, translation by",
  "Subtitles by SteamTeamExtra",
  "Closed captioning provided by Muhsen",
  "Captions by GetTranscribed.com",
  "Captioned by Cotter Captioning Services",
];

describe("stripTrailingCredit", () => {
  for (const [language, speech] of Object.entries(SPEECH)) {
    test.each(CREDITS)(`removes "%s" after ${language} speech`, (credit) => {
      expect(stripTrailingCredit(`${speech} ${credit}`)).toBe(speech);
    });
  }

  test("treats whisper.cpp's segment line break as a sentence end", () => {
    // The credit is often its own segment, with no full stop before it.
    expect(stripTrailingCredit(" Det er fint for mig\n Danske tekster af Nicolai Winther.\n")).toBe(
      " Det er fint for mig"
    );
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

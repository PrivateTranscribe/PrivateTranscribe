// The main process (subtitleCredit.js) and the renderer (nonSpeechArtifact.ts)
// match credits from the same JSON list with their own code, since the
// renderer cannot load a CommonJS file. These tests tie both to that list and
// to each other, so neither side can drift without a test going red.
import { describe, expect, test } from "vitest";
import creditData from "../../../src/config/subtitleCredits.json";
import { classifyNonSpeechArtifact } from "../../../src/utils/nonSpeechArtifact";
import { CREDITS } from "./subtitleCreditLines";
const { isCreditSentence, isKnownCreditLine } = require("../../../src/utils/subtitleCredit");

const compile = (sources: string[]) => sources.map((source) => new RegExp(source, "u"));

/** A fixture line lowercased, without the punctuation around it. */
const bare = (line: string) =>
  line
    .toLowerCase()
    .replace(/[’‘]/gu, "'")
    .replace(/^["'“”«»\s]+|[.!?,;:…。！？"'“”«»\s]+$/gu, "");

const LINES = CREDITS.map(bare);

// Openings no sourced line pairs with a known attribution. The late-segment
// rule still uses them on a credit's shape, so they count as credit-shaped
// and never as known credits.
const SHAPE_ONLY = [
  "Tekster: Mette Hansen",
  "Norsk teksting: Kari Nordmann",
  "Text av Björn Ulvaeus",
  "Subs by Ollie",
];

describe("subtitleCredits.json", () => {
  test.each(creditData.creditOpenings)("opening %s starts a fixture line", (source) => {
    const lines = [...LINES, ...SHAPE_ONLY.map(bare)];
    expect(lines.some((line) => new RegExp(source, "u").test(line))).toBe(true);
  });

  test.each(SHAPE_ONLY)("%s is credit-shaped but no known credit", (line) => {
    expect(isCreditSentence(line)).toBe(true);
    expect(isKnownCreditLine(line)).toBe(false);
    expect(classifyNonSpeechArtifact(line).isArtifact).toBe(false);
  });

  test.each(creditData.wholeSentenceCredits)("whole line %s is a known credit line", (source) => {
    expect(LINES.some((line) => new RegExp(source, "u").test(line))).toBe(true);
  });

  test.each(creditData.knownAttributions)("attribution %s ends a known credit line", (source) => {
    const attribution = new RegExp(source, "u");
    const openings = compile(creditData.creditOpenings);
    const found = LINES.some((line) =>
      openings.some((opening) => {
        const match = opening.exec(line);
        return match !== null && attribution.test(line.slice(match[0].length).trim());
      })
    );
    expect(found).toBe(true);
  });
});

describe("main process and renderer agree", () => {
  const VARIANTS = [
    "字幕由Amara.org社区提供。",
    "Cliquez-vous sur les sous-titres et abonnez-vous à la chaîne d’Amara.org.",
    "Sous-titres réalisés par la communauté d’Amara.org",
  ];
  const SPEECH = [
    "Subtitles by Friday would be great.",
    "Transcribed by Sarah Jensen.",
    "Subs by www.zeoranger.co.uk",
    "Untertitel sind wichtig für uns.",
    "Amara.org is a subtitle site.",
    "Subtítulos de eso.",
    "Svensk text OK.",
    "Translated by Google.",
  ];

  test.each([...CREDITS, ...VARIANTS])("both call %s a credit", (line) => {
    expect(isKnownCreditLine(line)).toBe(true);
    expect(classifyNonSpeechArtifact(line).reason).toBe("subtitle-credit");
  });

  test.each(SPEECH)("both call %s speech", (line) => {
    expect(isKnownCreditLine(line)).toBe(false);
    expect(classifyNonSpeechArtifact(line).isArtifact).toBe(false);
  });
});

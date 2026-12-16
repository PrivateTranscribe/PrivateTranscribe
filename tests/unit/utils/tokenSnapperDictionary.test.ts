/**
 * snapTranscript runs on every dictation while "variable snapping" is on, which
 * is the default. tokenSnapper.test.ts covers the correction pairs; these
 * tests cover the dictionary half: a spoken identifier ("is login error")
 * comes back as the word the user saved ("isLoginError"), and nothing else
 * in the transcript moves.
 */
import { describe, expect, it } from "vitest";
import { snapTranscript } from "../../../src/utils/tokenSnapper";

const snap = (transcript: string, dictionaryWords: string[], maxCandidates?: number) =>
  snapTranscript({ transcript, dictionaryWords, maxCandidates });

describe("snapTranscript dictionary identifiers", () => {
  it.each([
    ["camelCase", "the is login error flag is set", "isLoginError", "the isLoginError flag is set"],
    ["snake_case", "read user id from the row", "user_id", "read user_id from the row"],
    ["kebab-case", "open the nav bar component", "nav-bar", "open the nav-bar component"],
    ["a file name", "open app ts and save", "app.ts", "open app.ts and save"],
    ["an acronym before a word", "call the http server again", "HTTPServer", "call the HTTPServer again"],
    ["a word with digits", "switch to gpt4 now", "gpt4", "switch to gpt4 now"],
  ])("snaps a spoken %s back to the saved word", (_shape, transcript, word, expected) => {
    expect(snap(transcript, [word])).toBe(expected);
  });

  it("matches the spoken words in any case and across extra spaces", () => {
    expect(snap("Is  Login   Error happened", ["isLoginError"])).toBe("isLoginError happened");
  });

  it("replaces every occurrence", () => {
    expect(snap("user id then user id", ["user_id"])).toBe("user_id then user_id");
  });

  it("leaves a longer word that only starts with the spoken form alone", () => {
    expect(snap("the is login errors list", ["isLoginError"])).toBe("the is login errors list");
  });

  it("leaves a word that is part of an underscore identifier alone", () => {
    expect(snap("read user id", ["user_id", "ID"])).toBe("read user_id");
    expect(snap("the user_id and id_token", ["ID"])).toBe("the user_id and id_token");
    expect(snap("my_is login error", ["isLoginError"])).toBe("my_is login error");
  });

  it("leaves the transcript alone when the words are not adjacent", () => {
    expect(snap("is the login error", ["isLoginError"])).toBe("is the login error");
  });

  it("ignores plain lowercase words, which only steer Whisper's prompt", () => {
    expect(snap("the product works", ["product", "privatetranscribe"])).toBe("the product works");
  });

  it("ignores words too short or too long to be identifiers", () => {
    const tooLong = `A${"b".repeat(80)}`;
    expect(snap("x and y", ["X", tooLong])).toBe("x and y");
  });

  it("tries no more than maxCandidates dictionary words", () => {
    expect(snap("user id and nav bar", ["user_id", "nav-bar"], 1)).toBe("user_id and nav bar");
  });

  it("returns blank and non-string transcripts unchanged", () => {
    expect(snap("   ", ["isLoginError"])).toBe("   ");
    expect(snapTranscript({ transcript: undefined as unknown as string })).toBe("");
  });

  it("survives a dictionary that is missing or holds non-strings", () => {
    expect(
      snapTranscript({
        transcript: "user id",
        dictionaryWords: [null, 42, "user_id"] as unknown as string[],
      })
    ).toBe("user_id");
    expect(
      snapTranscript({ transcript: "user id", dictionaryWords: null as unknown as string[] })
    ).toBe("user id");
  });

  it("snaps a saved name that ends in æ, ø or å", () => {
    expect(snap("vi sejler til samsø i morgen", ["Samsø"])).toBe("vi sejler til Samsø i morgen");
    expect(snap("bodø", ["Bodø"])).toBe("Bodø");
  });

  it("snaps a saved name with æ, ø or å after the first letter", () => {
    expect(snap("ring til søren nu", ["Søren"])).toBe("ring til Søren nu");
  });

  it("does not snap a Danish name inside a longer Danish word", () => {
    expect(snap("samsøfærgen sejler", ["Samsø"])).toBe("samsøfærgen sejler");
    expect(snap("en kimære", ["Kim"])).toBe("en kimære");
  });
});

describe("snapTranscript correction targets", () => {
  const confirmed = (source: string, target: string) => [{ source, target, confirmed: true }];

  it.each([
    ["dollar dollar", "$$", "echo dollar dollar", "echo $$"],
    ["and sign", "$&", "type and sign", "type $&"],
    ["quote mark", "$'", "the quote mark here", "the $' here"],
  ])("writes the target of %s literally", (source, target, transcript, expected) => {
    expect(snapTranscript({ transcript, corrections: confirmed(source, target) })).toBe(expected);
  });
});

// #154: a saved plain name that is also an ordinary word rewrote normal
// sentences. The rule lives on snapTranscript in src/utils/tokenSnapper.js.
describe("snapTranscript saved names that are also ordinary words", () => {
  const snapIn = (transcript: string, dictionaryWords: string[], languages?: string[]) =>
    snapTranscript({ transcript, dictionaryWords, languages });

  it("leaves Danish 'hans' as dictated when Hans is saved", () => {
    expect(snapIn("hans bil er rød og hans hus er stort", ["Hans"], ["da"])).toBe(
      "hans bil er rød og hans hus er stort"
    );
  });

  it("leaves English 'will' and 'mark' as dictated when Will and Mark are saved", () => {
    expect(snapIn("I will mark the task", ["Mark", "Will"], ["en"])).toBe("I will mark the task");
  });

  it("keeps the engine's capital on a name the engine capitalised", () => {
    expect(snapIn("Hans kommer i morgen, og hans bil er rød", ["Hans"], ["da"])).toBe(
      "Hans kommer i morgen, og hans bil er rød"
    );
  });

  it("still capitalises a saved name that is not an ordinary word", () => {
    expect(snapIn("ring til søren nu", ["Søren"], ["da"])).toBe("ring til Søren nu");
    expect(snapIn("ask peter and john", ["Peter", "John"], ["en"])).toBe("ask Peter and John");
  });

  it("decides by the languages the user dictates in", () => {
    // "hans" is ordinary in Danish only, so an English-only user still gets the name.
    expect(snapIn("hans is coming", ["Hans"], ["en"])).toBe("Hans is coming");
    // "will" is ordinary in English only.
    expect(snapIn("ring til will", ["Will"], ["da"])).toBe("ring til Will");
    expect(snapIn("I will go", ["Will"], ["da", "en"])).toBe("I will go");
  });

  it("uses every built-in list when no dictation language is known", () => {
    expect(snapIn("hans bil", ["Hans"])).toBe("hans bil");
    expect(snapIn("I will go", ["Will"], [])).toBe("I will go");
  });

  it("capitalises as before for a spoken language that has no list", () => {
    expect(snapIn("frag max morgen", ["Max"], ["de"])).toBe("frag Max morgen");
  });

  it("leaves English 'else' and 'who' as dictated when Else and WHO are saved", () => {
    expect(snapIn("what else do we need", ["Else"], ["en"])).toBe("what else do we need");
    expect(snapIn("who is coming", ["WHO"], ["en"])).toBe("who is coming");
  });

  it("leaves 'it' as dictated when the acronym IT is saved", () => {
    expect(snapIn("it is late", ["IT"], ["en"])).toBe("it is late");
  });

  it("keeps whatever casing the engine gave 'the IT department'", () => {
    expect(snapIn("the IT department", ["IT"], ["en"])).toBe("the IT department");
    expect(snapIn("tell us about the it department", ["IT", "US"], ["en"])).toBe(
      "tell us about the it department"
    );
  });

  it("still snaps an acronym that is not an ordinary word", () => {
    expect(snapIn("the http server", ["HTTP"], ["en"])).toBe("the HTTP server");
  });

  // Decision, not an oversight: a word with an inner capital or several spoken
  // words is saved to get exactly that spelling, so its spoken form snaps even
  // when it is made of ordinary words.
  it("by decision still snaps OpenCode from 'open code', which is ordinary words", () => {
    expect(snapIn("I will open code review now", ["OpenCode"], ["en"])).toBe(
      "I will OpenCode review now"
    );
  });

  it("leaves confirmed spelling repairs to a saved name untouched", () => {
    expect(
      snapTranscript({
        transcript: "hans bil og søran",
        dictionaryWords: ["Hans", "Søren"],
        corrections: [{ source: "søran", target: "Søren", confirmed: true }],
        languages: ["da"],
      })
    ).toBe("hans bil og Søren");
  });
});

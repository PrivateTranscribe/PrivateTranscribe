import { describe, expect, it } from "vitest";
import { dictionaryWordsFrom } from "../../../src/utils/dictionaryWords";

describe("dictionaryWordsFrom", () => {
  it("keeps only the text entries of a stored list", () => {
    expect(
      dictionaryWordsFrom(["PrivateTranscribe", { word: "x" }, 7, null, "Kubernetes"])
    ).toEqual(["PrivateTranscribe", "Kubernetes"]);
  });

  it("reads anything but a list as an empty dictionary", () => {
    expect(dictionaryWordsFrom("Kubernetes")).toEqual([]);
    expect(dictionaryWordsFrom(null)).toEqual([]);
  });
});

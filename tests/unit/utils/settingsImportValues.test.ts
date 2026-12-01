import { describe, expect, it } from "vitest";
import {
  resolveImportedBaseUrl,
  resolveImportedLlamaIdleTimeout,
  resolveImportedMusicDuckLevel,
} from "../../../src/utils/settingsImportValues";

/**
 * A settings import dropped a base URL the URL field refuses without a word,
 * and the dialog said every setting was imported. musicDuckLevel and the local
 * AI idle shutdown were taken whatever their size.
 */

describe("an imported base URL", () => {
  it("keeps an address the URL field would save", () => {
    expect(resolveImportedBaseUrl("https://api.example.com/v1")).toEqual({
      value: "https://api.example.com/v1",
    });
    expect(resolveImportedBaseUrl("http://localhost:11434/v1")).toEqual({
      value: "http://localhost:11434/v1",
    });
    expect(resolveImportedBaseUrl("")).toEqual({ value: "" });
  });

  it("reports plain http to another PC with the field's own reason", () => {
    const resolved = resolveImportedBaseUrl("http://192.168.1.20:11434/v1");
    expect(resolved).toEqual({ skipReason: expect.stringContaining("Use https://") });
    expect((resolved as { skipReason: string }).skipReason).not.toMatch(/\.$/);
  });

  it("reports link-local, wildcard and non-text values", () => {
    expect(resolveImportedBaseUrl("https://169.254.169.254/v1")).toHaveProperty("skipReason");
    expect(resolveImportedBaseUrl("http://0.0.0.0:8080")).toHaveProperty("skipReason");
    expect(resolveImportedBaseUrl("ftp://example.com")).toHaveProperty("skipReason");
    expect(resolveImportedBaseUrl(42)).toEqual({ skipReason: "must be a web address" });
  });
});

describe("an imported volume while recording", () => {
  it("keeps a level the slider can show", () => {
    expect(resolveImportedMusicDuckLevel(0.05)).toEqual({ value: 0.05 });
    expect(resolveImportedMusicDuckLevel(0.35)).toEqual({ value: 0.35 });
    expect(resolveImportedMusicDuckLevel(0.8)).toEqual({ value: 0.8 });
  });

  it("refuses a level outside 5% to 80%, or not a number", () => {
    for (const value of [0, 0.01, 0.81, 1, 50, -0.5, "0.5", null, Number.NaN]) {
      expect(resolveImportedMusicDuckLevel(value)).toHaveProperty("skipReason");
    }
  });
});

describe("an imported local AI idle shutdown", () => {
  it("keeps 0, which keeps the model loaded, and minutes up to 240", () => {
    expect(resolveImportedLlamaIdleTimeout(0)).toEqual({ value: 0 });
    expect(resolveImportedLlamaIdleTimeout(30)).toEqual({ value: 30 });
    expect(resolveImportedLlamaIdleTimeout(240)).toEqual({ value: 240 });
  });

  it("caps a longer wait at 240 minutes, as the field does", () => {
    expect(resolveImportedLlamaIdleTimeout(100_000)).toEqual({ value: 240 });
  });

  it("refuses a negative, fractional or non-number value", () => {
    for (const value of [-1, 2.5, "10", null, Number.POSITIVE_INFINITY]) {
      expect(resolveImportedLlamaIdleTimeout(value)).toEqual({
        skipReason: "must be a whole number, 0 or more",
      });
    }
  });
});

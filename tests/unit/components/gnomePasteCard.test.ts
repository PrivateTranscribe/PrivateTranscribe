import { describe, expect, test } from "vitest";
import { gnomePasteNote } from "../../../src/components/ui/GnomePasteCard";

describe("the GNOME paste card's note", () => {
  test("says what GNOME's window will ask before it opens", () => {
    expect(gnomePasteNote({ allowed: false, declined: false })).toContain(
      "Switch on Allow Remote Interaction, then press Share"
    );
  });

  test("says nothing once pasting is allowed", () => {
    expect(gnomePasteNote({ allowed: true, declined: false })).toBeNull();
  });

  test("tells a cancelled window apart from one that never opened", () => {
    expect(gnomePasteNote({ allowed: false, declined: true, outcome: "declined" })).toContain(
      "was cancelled"
    );
    expect(gnomePasteNote({ allowed: false, declined: false, outcome: "failed" })).toContain(
      "didn't open"
    );
    expect(gnomePasteNote({ allowed: false, declined: false, outcome: "unavailable" })).toContain(
      "didn't open"
    );
  });

  test("says so when GNOME said yes without remembering it", () => {
    expect(gnomePasteNote({ allowed: false, declined: false, outcome: "allowed" })).toContain(
      "won't remember"
    );
  });
});

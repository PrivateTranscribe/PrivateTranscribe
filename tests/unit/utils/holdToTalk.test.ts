import { describe, expect, it } from "vitest";
import { isWaitingForGnomeHold } from "../../../src/utils/holdToTalk";

/** When the Dictation page says "Waiting for GNOME", and so keeps asking (#219). */
describe("waiting for GNOME's answer about Hold", () => {
  const open = { probed: true, available: true, active: false };

  it("waits while GNOME's window is open", () => {
    expect(isWaitingForGnomeHold({ ...open, asking: true }, "push")).toBe(true);
    expect(isWaitingForGnomeHold(open, "tapHold")).toBe(true);
  });

  it.each([
    ["allowed", { ...open, active: true }, "push"],
    ["declined", { ...open, declined: true }, "push"],
    ["held back by setup", { ...open, deferred: true }, "push"],
    ["failed", { ...open, failed: true }, "push"],
    ["in tap mode", open, "tap"],
    ["on a desktop without Hold", { ...open, available: false }, "push"],
    ["not read yet", null, "push"],
  ])("does not wait once it is %s", (_name, state, mode) => {
    expect(isWaitingForGnomeHold(state, mode)).toBe(false);
  });
});

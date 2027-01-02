import { describe, expect, it } from "vitest";
import { setupDoneHint, workingActivationMode } from "../../../src/utils/holdToTalk";

/**
 * On GNOME Wayland a chosen hold mode works as Tap until GNOME allows the key.
 * Setup then told people to hold the key and let go, which leaves the
 * microphone recording.
 */
const key = (
  activationMode: "tap" | "push" | "tapHold",
  gnomeHold: Parameters<typeof setupDoneHint>[0]["gnomeHold"] = null,
  tapOnly = false
) => ({ activationMode, gnomeHold, tapOnly });
const text = (setup: ReturnType<typeof key>) => {
  const { before, after } = setupDoneHint(setup);
  return `${before} KEY ${after}`;
};

describe("setup's words for the dictation key", () => {
  it.each(["push", "tapHold"] as const)("says tap while GNOME has refused %s", (mode) => {
    for (const refused of [{ declined: true }, { failed: true }]) {
      const setup = key(mode, { available: true, active: false, ...refused });
      expect(workingActivationMode(setup)).toBe("tap");
      expect(text(setup)).toBe("Press KEY once to start and again to stop.");
    }
  });

  it("says what changes once GNOME allows the key", () => {
    const setup = key("push", { available: true, active: false, deferred: true });
    expect(workingActivationMode(setup)).toBe("tap");
    expect(text(setup)).toBe(
      "Press KEY once to start and again to stop. Once you choose Add in GNOME's window, you can hold it."
    );
  });

  it("says hold once GNOME allowed it, and on Windows", () => {
    for (const gnomeHold of [null, { available: true, active: true }]) {
      expect(workingActivationMode(key("push", gnomeHold))).toBe("push");
      expect(text(key("push", gnomeHold))).toBe(
        "Hold KEY while speaking, then release to transcribe."
      );
      expect(text(key("tapHold", gnomeHold))).toBe(
        "Press KEY to start dictating, or hold it while speaking."
      );
    }
  });

  it("keeps the tap words, with and without a key that can only tap", () => {
    expect(text(key("tap"))).toBe("Press KEY to start dictating into any app.");
    expect(text(key("push", null, true))).toBe("Press KEY to start dictating into any app.");
    expect(workingActivationMode(key("push", null, true))).toBe("tap");
  });
});

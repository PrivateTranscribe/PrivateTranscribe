import { describe, expect, it } from "vitest";
import { pasteFallbackDescription } from "../../../src/utils/pasteFallbackMessage";

describe("the Text copied toast after a paste fell back", () => {
  it("gives the Shift+Insert keys when xdotool did not send the paste on X11", () => {
    // Ctrl+V is the key a terminal ignores, the failure #212 fixed.
    const text = pasteFallbackDescription({ reason: "xdotool-failed", platform: "linux" });
    expect(text).toContain("Shift+Insert");
    expect(text).not.toContain("press Ctrl+V");
  });

  it("keeps GNOME's own wording for each GNOME reason", () => {
    expect(pasteFallbackDescription({ reason: "gnome-failed" })).toBe(
      "GNOME didn't send the paste. Click your text field and press Shift+Insert, or Ctrl+Shift+V in a terminal."
    );
    expect(pasteFallbackDescription({ reason: "gnome-permission" })).toContain(
      "allow it under Settings"
    );
    expect(pasteFallbackDescription({ reason: null, gnomeSession: true })).toContain(
      "Shift+Insert"
    );
  });

  it("says Ctrl+V, or Cmd+V on a Mac, with no reason", () => {
    expect(pasteFallbackDescription({ reason: null, platform: "win32" })).toBe(
      "Automatic paste was unavailable. Click your text field and press Ctrl+V."
    );
    expect(pasteFallbackDescription({ reason: null, platform: "darwin" })).toContain("Cmd+V");
  });
});

import { describe, expect, it } from "vitest";
import { defaultReadAloudPlaybackHotkeys } from "../../../src/config/readAloudPlaybackDefaults";

describe("Read Aloud's default playback keys", () => {
  it("keeps the arrows on Windows and macOS", () => {
    for (const platform of ["win32", "darwin"]) {
      expect(defaultReadAloudPlaybackHotkeys(platform)).toEqual({
        toggle: "Ctrl+Alt+Space",
        back: "Ctrl+Alt+Left",
        forward: "Ctrl+Alt+Right",
      });
    }
  });

  it("leaves GNOME's workspace keys alone on Linux", () => {
    expect(defaultReadAloudPlaybackHotkeys("linux")).toEqual({
      toggle: "Ctrl+Alt+Space",
      back: "Ctrl+Alt+,",
      forward: "Ctrl+Alt+.",
    });
  });
});

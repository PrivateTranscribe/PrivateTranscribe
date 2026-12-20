import { describe, expect, it } from "vitest";
import type { CallLine, SavedCall } from "../../../src/types/electron";
import {
  autoLanguageText,
  callAsText,
  callLanguageDefault,
  endNotice,
  formatClock,
  formatMinutes,
  groupTurns,
  insertLine,
  levelPercent,
  namingEstimateMs,
  speakerLabel,
} from "../../../src/utils/callTranscripts";

const line = (id: number, track: "you" | "them", startMs: number, text = "", speaker?: number) =>
  ({
    id,
    callId: 1,
    track,
    startMs,
    endMs: startMs + 1000,
    text,
    speaker: speaker ?? null,
  }) as CallLine;

const call = {
  app: "Discord",
  startedAt: new Date(2026, 11, 20, 20, 14).getTime(),
  speakerNames: { 1: "Anna" },
} as unknown as SavedCall;

describe("who a line is from", () => {
  it("uses the typed name, then the number, then the side", () => {
    expect(speakerLabel(line(1, "you", 0), call)).toBe("You");
    expect(speakerLabel(line(1, "them", 0), call)).toBe("Them");
    expect(speakerLabel(line(1, "them", 0, "", 0), call)).toBe("Speaker 1");
    expect(speakerLabel(line(1, "them", 0, "", 1), call)).toBe("Anna");
  });

  it("joins lines in a row from one person, but not across a long pause", () => {
    const turns = groupTurns([
      line(1, "them", 0, "", 0),
      line(2, "them", 2000, "", 0),
      line(3, "them", 4000, "", 1),
      line(4, "you", 5000),
      line(5, "you", 60_000),
    ]);
    expect(turns.map(({ lines }) => lines.map(({ id }) => id))).toEqual([[1, 2], [3], [4], [5]]);
  });
});

describe("a line that was just written", () => {
  it("goes where it was said, and replaces the one with its id", () => {
    const lines = [line(1, "you", 0), line(3, "you", 9000)];
    const added = insertLine(lines, line(2, "them", 4000));
    expect(added.map(({ id }) => id)).toEqual([1, 2, 3]);
    expect(insertLine(added, line(2, "them", 4000, "again"))[1].text).toBe("again");
    expect(insertLine(added, line(4, "you", 9000)).map(({ id }) => id)).toEqual([1, 2, 3, 4]);
  });
});

describe("the numbers on the page", () => {
  it("shows a clock and a length people say out loud", () => {
    expect(formatClock(247_900)).toBe("4:07");
    expect(formatClock(3_765_000)).toBe("1:02:45");
    expect(formatMinutes(20_000)).toBe("less than a minute");
    expect(formatMinutes(90_000)).toBe("2 min");
    expect(formatMinutes(60 * 60_000)).toBe("1 h");
    expect(formatMinutes(72 * 60_000)).toBe("1 h 12 min");
  });

  it("keeps the level meter inside its box", () => {
    expect(levelPercent(0)).toBe(0);
    expect(levelPercent(0.00001)).toBe(0);
    expect(levelPercent(1)).toBe(100);
    expect(levelPercent(0.0316)).toBeCloseTo(50, 0);
  });

  it("counts only the others when it says how long telling them apart takes", () => {
    expect(namingEstimateMs([line(1, "you", 0), line(2, "them", 0)])).toBeCloseTo(260);
  });
});

describe("the language of a call", () => {
  it("is the last choice, else the only spoken language, else found by itself", () => {
    expect(callLanguageDefault("da", ["en"])).toBe("da");
    expect(callLanguageDefault("auto", ["da"])).toBe("auto");
    expect(callLanguageDefault(null, ["da"])).toBe("da");
    expect(callLanguageDefault("klingon", ["da", "en"])).toBe("auto");
    expect(callLanguageDefault(null, [])).toBe("auto");
  });

  it("says which languages are expected when it is found by itself", () => {
    expect(autoLanguageText(["da"])).toContain("expects Danish, the language you speak.");
    expect(autoLanguageText(["da", "en"])).toContain("Danish or English, the languages you speak.");
    expect(autoLanguageText(["da", "en", "de"])).toContain("Danish, English or German");
    expect(autoLanguageText([])).toBe("Auto-detect finds the language of each sentence.");
  });
});

describe("a saved call", () => {
  it("copies as text with a name and a time on every turn", () => {
    const text = callAsText(call, [
      line(1, "them", 5000, "Hi.", 1),
      line(2, "them", 7000, "Ok.", 1),
    ]);
    expect(text).toContain("Discord call, Sunday");
    expect(text).toContain("20 December");
    expect(text).toContain("[0:05] Anna: Hi. Ok.");
  });

  it("explains an end the user did not choose, and only that", () => {
    expect(endNotice("app-quit", "Discord")).toContain("closed during the call");
    expect(endNotice("sound-lost", "Discord")).toContain("Discord");
    for (const reason of ["stopped", "app-closed", "left-call", null] as const) {
      expect(endNotice(reason, "Discord")).toBeNull();
    }
  });
});

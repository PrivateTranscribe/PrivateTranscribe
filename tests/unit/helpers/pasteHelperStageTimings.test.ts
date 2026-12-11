import { describe, expect, it } from "vitest";
import {
  createDictationStageClock,
  summarizeDictationStages,
} from "../../../src/utils/dictationStageTimings";

/**
 * The paste helper's own stages reach the "Dictation stage timings" line,
 * which is all the stage benchmark reads: process start, the target window
 * lookup, the expected text, the field read, and the gate before Ctrl+V.
 */
describe("the paste helper's stages in the dictation timing summary", () => {
  it("carries each helper stage the paste reported", () => {
    let now = 0;
    const clock = createDictationStageClock(() => now);
    clock.mark("stopRequested");
    now = 900;
    clock.mark("pasteStarted");
    clock.note("pasteStages", {
      helperStartMs: 34.4,
      helperWindowMs: 3,
      helperTextMs: 1,
      helperFieldReadMs: 21,
      helperGateMs: 0,
      ctrlVAtMs: 70,
    });
    now = 1100;
    clock.mark("pasteReturned");

    expect(summarizeDictationStages(clock)).toMatchObject({
      helperStartMs: 34,
      helperWindowMs: 3,
      helperTextMs: 1,
      helperFieldReadMs: 21,
      helperGateMs: 0,
      toCtrlVMs: 970,
    });
  });

  it("reports them as not seen when an older paste did not send them", () => {
    const clock = createDictationStageClock(() => 0);
    clock.note("pasteStages", { snapshotMs: 1 });

    expect(summarizeDictationStages(clock)).toMatchObject({
      helperStartMs: null,
      helperWindowMs: null,
      helperTextMs: null,
      helperFieldReadMs: null,
      helperGateMs: null,
    });
  });
});

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Quitting, updating or restarting mid-dictation must let go of the call's
 * mute key through the muter. The helper would let go on its own when its
 * stdin closes, but the held-key marker is only deleted by a release the muter
 * sees, so without this the next start sent a key-up nobody needed.
 *
 * main.js cannot be loaded in a unit test, so this reads the stops it hands to
 * the quit sequence. quitSequence.test.ts covers that every stop then runs.
 */
describe("quitting the app", () => {
  it("releases the voice-call mute with the other child processes", () => {
    const source = fs.readFileSync(path.join(__dirname, "..", "..", "..", "main.js"), "utf8");
    const start = source.indexOf("createBeforeQuitHandler({");
    expect(start).toBeGreaterThan(-1);
    // The stops list, up to the first line that holds only its closing bracket.
    const stops = /stops: \[([\s\S]*?)\r?\n\s*\],/.exec(source.slice(start))?.[1] ?? "";

    expect(stops).toContain("whisperManager.stopServer()");
    expect(stops).toContain("voiceMuter.release()");
  });
});

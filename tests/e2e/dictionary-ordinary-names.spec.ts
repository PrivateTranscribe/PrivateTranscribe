import path from "node:path";
import { SPOKEN_LANGUAGES_KEY } from "../../src/utils/spokenLanguages";
import { expect, test } from "./fixtures/electron-app";
import {
  configureLocalWhisperDictation,
  readPastes,
  recordingHalo,
  recordPastes,
  toggleDictation,
} from "./fixtures/app-drive";
import { startStubServer } from "./fixtures/local-stub-server";

/**
 * A saved name that is also an ordinary word no longer rewrites a dictation
 * (#154). With `Hans` saved, "hans" (Danish for "his") is pasted as the engine
 * wrote it, while `Søren`, which is only a name, is still capitalised.
 *
 * The engine is a stand-in on this PC that answers every upload with a fixed
 * Danish sentence, so the test needs no model and no audio leaves the machine.
 */

const FIXTURE_DIR = path.resolve(__dirname, "..", "fixtures", "dictation");
const ENGINE_TEXT = "i går var hans bil rød, og søren kørte den.";

test.use({ fakeAudioCaptureFile: path.join(FIXTURE_DIR, "banana.wav") });

test("a saved name that is also a Danish word is pasted as dictated", async ({
  electronApp,
  overlayWindow,
}) => {
  test.setTimeout(180_000);

  const engine = await startStubServer((_request, reply) => reply.json({ text: ENGINE_TEXT }));
  try {
    await recordPastes(electronApp);
    await configureLocalWhisperDictation(overlayWindow, {
      useLocalWhisper: "false",
      cloudTranscriptionProvider: "custom",
      cloudTranscriptionBaseUrl: `${engine.url}/v1`,
      enableVariableSnapping: "true",
      customDictionary: JSON.stringify(["Hans", "Søren"]),
      [SPOKEN_LANGUAGES_KEY]: JSON.stringify(["da"]),
    });

    await toggleDictation(electronApp);
    await expect(recordingHalo(overlayWindow)).toHaveCount(1, { timeout: 30_000 });
    await overlayWindow.waitForTimeout(3_000);
    await toggleDictation(electronApp);
    await expect
      .poll(async () => (await readPastes(electronApp)).length, { timeout: 60_000 })
      .toBe(1);

    expect(engine.requests.filter((request) => request.method === "POST")).toHaveLength(1);
    expect((await readPastes(electronApp))[0].text).toBe(
      "i går var hans bil rød, og Søren kørte den."
    );
  } finally {
    await engine.close();
  }
});

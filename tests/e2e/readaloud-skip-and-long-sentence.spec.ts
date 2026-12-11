import { expect, test } from "./fixtures/electron-app";
test.use({ seedKokoroModel: true });

/**
 * Issue #153 in the real app with the real Kokoro engine: a skip pressed while
 * the pill shows "Preparing" plays the sentence skipped to, and a sentence of
 * 1,000 characters is read to its last word with its words highlighted. No
 * clipboard and no keys: the overlay's test surface drives the player.
 */

const THREE = [
  "The first sentence is the one the press would start on.",
  "The second sentence is where a skip during preparing should land.",
  "The third sentence closes the short text.",
].join(" ");

const CLAUSE = "the team looked at the numbers again and agreed that the plan still made sense";
const THOUSAND = `${Array.from({ length: 13 }, () => CLAUSE)
  .join(", ")
  .slice(0, 990)
  .trim()} and then they went home.`;

test("a skip during Preparing plays the sentence skipped to", async ({ overlayWindow }) => {
  test.setTimeout(90_000);
  await overlayWindow.waitForFunction(() => Boolean((window as any).__readAloudTest));

  const result = await overlayWindow.evaluate(async (text) => {
    const player = (window as any).__readAloudTest;
    const preparing = new Set(["splitting", "loading-engine", "synthesizing"]);
    void player.speak(text);
    // Wait for the sentences, then skip while the first is still being made.
    const until = async (check: (state: any) => boolean, ms: number) => {
      const deadline = Date.now() + ms;
      for (;;) {
        const state = player.getState();
        if (check(state) || Date.now() > deadline) return state;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    const before = await until((s) => s.sentenceCount === 3, 20_000);
    const skippedIn = before.status;
    player.seek(1);
    const after = await until((s) => s.playing, 30_000);
    player.stop();
    return { skippedIn, wasPreparing: preparing.has(skippedIn), after };
  }, THREE);

  expect(result.wasPreparing, `skip landed in ${result.skippedIn}`).toBe(true);
  expect(result.after.status).toBe("playing");
  expect(result.after.index).toBe(1);
});

test("four fast skips during Preparing play the sentence they land on", async ({
  overlayWindow,
}) => {
  test.setTimeout(90_000);
  await overlayWindow.waitForFunction(() => Boolean((window as any).__readAloudTest));
  await overlayWindow.evaluate(async () => await (window as any).electronAPI.readAloudLoadEngine());

  const result = await overlayWindow.evaluate(async (text) => {
    const player = (window as any).__readAloudTest;
    void player.speak(`${text} A fourth sentence. And a fifth one to end on.`);
    const deadline = Date.now() + 20_000;
    while (player.getState().sentenceCount !== 5 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const skippedIn = player.getState().status;
    for (let n = 0; n < 4; n++) {
      player.seek(1);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    const end = Date.now() + 30_000;
    let state = player.getState();
    while (!state.playing && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      state = player.getState();
    }
    player.stop();
    return { skippedIn, state };
  }, THREE);

  expect(result.skippedIn).not.toBe("playing");
  expect(result.state.status).toBe("playing");
  expect(result.state.index).toBe(4);
});

test("a 1,000 character sentence is read to its end with word timings", async ({
  overlayWindow,
}) => {
  test.setTimeout(240_000);
  await overlayWindow.waitForFunction(() => Boolean((window as any).__readAloudTest));
  await overlayWindow.evaluate(async () => await (window as any).electronAPI.readAloudLoadEngine());
  expect(THOUSAND.length).toBeGreaterThanOrEqual(1000);

  const result = await overlayWindow.evaluate(async (text) => {
    const player = (window as any).__readAloudTest;
    void player.speak(text);
    const pieces: string[] = [];
    const words: { index: number; text: string; slice: string }[] = [];
    const deadline = Date.now() + 200_000;
    let state = player.getState();
    while (state.status !== "finished" && state.status !== "error" && Date.now() < deadline) {
      if (state.currentSentence && !pieces[state.index])
        pieces[state.index] = state.currentSentence;
      const word = state.currentWord;
      const last = words.at(-1);
      if (word && !(last && last.index === state.index && last.text === word.text)) {
        words.push({
          index: state.index,
          text: word.text,
          slice: state.currentSentence.slice(word.start, word.end),
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
      state = player.getState();
    }
    return {
      status: state.status,
      error: state.error,
      sentenceCount: state.sentenceCount,
      pieces,
      words,
      statsAfter: player.getFirstBufferStats(),
    };
  }, THOUSAND);

  expect(result.error).toBeNull();
  expect(result.status).toBe("finished");
  expect(result.sentenceCount).toBeGreaterThanOrEqual(3);
  expect(result.pieces.join(" ").replace(/\s+/g, " ")).toBe(THOUSAND);
  // Every piece got word timings, and the highlight's offsets point at the word.
  for (let i = 0; i < result.sentenceCount; i++) {
    expect(
      result.words.some((word) => word.index === i),
      `piece ${i} has words`
    ).toBe(true);
  }
  for (const word of result.words) expect(word.slice).toBe(word.text);
  // The ending is spoken, not cut off.
  expect(result.words.at(-1)?.text).toBe("home.");
  // The finished read holds no audio.
  expect(result.statsAfter).toBeNull();
});

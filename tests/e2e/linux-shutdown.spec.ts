import { expect, test } from "./fixtures/electron-app";

/**
 * Ubuntu kills all the app's processes at once when it restarts, and the app
 * used to crash on the way down (#241). It now quits when the restart is
 * announced. A real restart needs a PC; this sends the announcement itself.
 */
test.skip(process.platform !== "linux", "Only Linux announces a shutdown to the app this way");

test("the app holds the restart back and quits the normal way", async ({ electronApp }) => {
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    electronApp.process().once("exit", (code, signal) => resolve({ code, signal }))
  );
  const held = await electronApp.evaluate(({ powerMonitor }) => {
    let prevented = false;
    powerMonitor.emit("shutdown", { preventDefault: () => (prevented = true) });
    return prevented;
  });

  expect(held).toBe(true);
  expect(await exited).toEqual({ code: 0, signal: null });
});

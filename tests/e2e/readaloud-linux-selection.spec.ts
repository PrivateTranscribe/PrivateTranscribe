import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { expect, test } from "./fixtures/electron-app";
import { installAppRequire } from "./fixtures/app-drive";
import { unlockTesterAccess } from "./fixtures/tester-access";

/**
 * Read Aloud on Linux reads the primary selection: the text the user selected
 * last, in any app (#193). Unlike the Windows route it sends no copy keystroke
 * and leaves the clipboard alone.
 *
 * `xclip` stands in for the other app. It owns the primary selection from its
 * own X11 client, the way a text editor does when the user selects a line, so
 * the app has to fetch the text across processes. Under xvfb-run nothing here
 * reaches the developer's own desktop.
 */
test.skip(process.platform !== "linux", "the primary selection is Linux only");

const hasXclip = spawnSync("sh", ["-c", "command -v xclip"]).status === 0;
const SELECTED = "Selected in another app, to be read out loud.";
const CLIPBOARD = "Copied earlier and not selected now.";

type CaptureResult = { text: string; source: string; detail: string };

let owner: ChildProcess | null = null;

test.afterEach(() => {
  owner?.kill();
  owner = null;
});

test("reads another app's selection and keeps the clipboard", async ({ electronApp: app }) => {
  // CI installs xclip, so a missing one there is a broken job, not a skip.
  test.skip(!hasXclip && !process.env.CI, "needs xclip to own the primary selection");
  expect(hasXclip, "xclip must be installed").toBe(true);

  // The clipboard first: on X11, Chromium puts a clipboard write in the primary
  // selection too, which would take it from xclip.
  await installAppRequire(app);
  await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), CLIPBOARD);

  // -quiet keeps xclip in the foreground, holding the selection until killed.
  owner = spawn("xclip", ["-selection", "primary", "-quiet", "-in"], {
    stdio: ["pipe", "ignore", "ignore"],
  });
  owner.stdin!.end(SELECTED);

  const read = async () =>
    app.evaluate(async () => {
      const g = globalThis as unknown as { __ptE2eRequire: (p: string) => any };
      const SelectionCapture = g.__ptE2eRequire("src/helpers/selectionCapture.js");
      const capture = new SelectionCapture();
      return (await capture.captureSelection()) as CaptureResult;
    });

  // xclip may need a moment to take the selection after it starts.
  await expect.poll(async () => (await read()).text, { timeout: 5000 }).toBe(SELECTED);
  expect(await read()).toMatchObject({ source: "selection", detail: "OK primary selection" });
  expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe(CLIPBOARD);

  // With nothing selected, it reads nothing rather than the clipboard.
  owner.kill();
  owner = null;
  await app.evaluate(({ clipboard }) => clipboard.selection.clear());
  await expect.poll(async () => (await read()).source, { timeout: 5000 }).toBe("none");
});

test("the Read Aloud page leaves out the Windows-only volume switch", async ({ controlPanel }) => {
  await unlockTesterAccess(controlPanel);
  await controlPanel.getByRole("button", { name: /^Read Aloud( Beta)?$/ }).click();
  await expect(controlPanel.getByTestId("readaloud-page")).toBeVisible();
  await expect(controlPanel.getByText("Reading speed", { exact: true })).toBeVisible();
  await expect(controlPanel.getByTestId("readaloud-duck-others-row")).toHaveCount(0);

  // Settings search does not offer the row either.
  await controlPanel.getByRole("button", { name: "Settings", exact: true }).click();
  await controlPanel.getByPlaceholder(/Search settings/).fill("Quiet other apps");
  await expect(controlPanel.getByRole("option", { name: /Quiet other apps/ })).toHaveCount(0);
});

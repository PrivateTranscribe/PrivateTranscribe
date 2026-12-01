import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures/electron-app";
import { unlockTesterAccess } from "./fixtures/tester-access";

test.use({ experimentalFeatures: true });

// Pressing Run on a second action re-enabled the first one's Run button while
// it was still running, so a shell command could be started twice.

const runButton = (page: Page, name: string) =>
  page
    .locator("div.rounded-lg.border", { has: page.getByText(name, { exact: true }) })
    .getByTitle("Test this action now");

test("a running action stays locked while another action runs", async ({
  electronApp,
  controlPanel: page,
}) => {
  await unlockTesterAccess(page);
  // Each run waits until the spec releases it; nothing is opened.
  await electronApp.evaluate(({ ipcMain }) => {
    const g = globalThis as any;
    g.__runs = [] as string[];
    g.__pending = [] as Array<() => void>;
    ipcMain.removeHandler("action-engine-execute");
    ipcMain.handle("action-engine-execute", async (_event, id: string) => {
      g.__runs.push(id);
      await new Promise<void>((resolve) => g.__pending.push(resolve));
      return { success: true, actionId: id, output: "done" };
    });
  });
  await page.evaluate(async () => {
    for (const name of ["First action", "Second action"]) {
      await window.electronAPI.actionEngineCreate!({
        name,
        description: "",
        triggerPhrase: name.toLowerCase(),
        triggerMode: "exact",
        actionType: "url",
        actionConfig: { url: "https://example.com" },
        enabled: true,
      });
    }
  });
  await page.getByRole("button", { name: "Action Engine", exact: true }).click();

  const first = runButton(page, "First action");
  const second = runButton(page, "Second action");
  await first.click();
  await expect(first).toBeDisabled();
  await second.click();
  await expect(second).toBeDisabled();
  await expect(first, "the first action is still running").toBeDisabled();

  await electronApp.evaluate(() =>
    (globalThis as any).__pending.forEach((done: () => void) => done())
  );
  await expect(first).toBeEnabled();
  await expect(second).toBeEnabled();
  expect(await electronApp.evaluate(() => (globalThis as any).__runs.length)).toBe(2);
});

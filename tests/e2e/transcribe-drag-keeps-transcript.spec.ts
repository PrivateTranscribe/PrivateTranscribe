import fs from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import { cloudFile } from "./fixtures/cloud-file";
import { expect, test } from "./fixtures/electron-app";

const shots = path.resolve("test-results/qa-file-drag");
const wav = path.resolve("tests/fixtures/multispeaker/control.wav");
const text = "The finished transcript must survive a file dragged over the page and away again.";

test.beforeAll(() => {
  fs.mkdirSync(shots, { recursive: true });
});

/**
 * Fire a drag over the drop zone the way Chromium does when a file from File
 * Explorer passes over it: dragover on the zone, then dragleave as it moves on
 * to the zone's own heading, dragover from there, and a last dragleave as it
 * leaves the zone without a drop.
 */
async function dragFileOverAndAway(page: Page) {
  const zone = page.locator('div[role="button"]').filter({ hasText: "Done" });
  await zone.evaluate(async (node) => {
    const heading = node.querySelector("h3") ?? node;
    // Chromium sends dragover about every 50 ms, so the page renders between
    // the events of a real drag.
    const nextFrame = () => new Promise((resolve) => setTimeout(resolve, 60));
    const fire = async (type: string, target: Element, relatedTarget: Element | null) => {
      target.dispatchEvent(
        new DragEvent(type, {
          bubbles: true,
          cancelable: true,
          dataTransfer: new DataTransfer(),
          relatedTarget,
        })
      );
      await nextFrame();
    };
    await fire("dragover", node, null);
    await fire("dragleave", node, heading);
    await fire("dragover", heading, null);
    await fire("dragleave", node, document.body);
  });
}

/** Drop something that holds no file, such as text selected in another app. */
async function dropTextOnZone(page: Page) {
  const zone = page.locator('div[role="button"]').filter({ hasText: "Done" });
  await zone.evaluate(async (node) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData("text/plain", "not a file");
    for (const type of ["dragover", "drop"]) {
      node.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  });
}

async function finishCloudRun(page: Page) {
  await page.locator('input[type="file"]').setInputFiles(wav);
  await expect
    .poll(() => page.evaluate(() => typeof (window as any).__finishTranscription))
    .toBe("function");
  await page.evaluate((value) => (window as any).__finishTranscription(value), text);
  await expect(page.locator("textarea")).toHaveValue(text);
}

test("a file dragged over the page and away keeps the finished transcript", async ({
  controlPanel,
  electronApp,
}) => {
  await cloudFile(controlPanel, electronApp);
  await finishCloudRun(controlPanel);

  await dragFileOverAndAway(controlPanel);

  await expect(controlPanel.getByRole("heading", { name: "Done" })).toBeVisible();
  await expect(controlPanel.locator("textarea")).toHaveValue(text);
  await expect(controlPanel.getByRole("button", { name: "Copy", exact: true })).toBeEnabled();
  await controlPanel.screenshot({
    path: path.join(shots, "after-drag-away.png"),
    animations: "disabled",
  });
});

test("a drop that holds no file keeps the finished transcript", async ({
  controlPanel,
  electronApp,
}) => {
  await cloudFile(controlPanel, electronApp);
  await finishCloudRun(controlPanel);

  await dropTextOnZone(controlPanel);

  await expect(controlPanel.getByRole("heading", { name: "Done" })).toBeVisible();
  await expect(controlPanel.locator("textarea")).toHaveValue(text);
});

test("a file dropped on a finished transcript still starts a new run", async ({
  controlPanel,
  electronApp,
}) => {
  await cloudFile(controlPanel, electronApp);
  await finishCloudRun(controlPanel);
  await controlPanel.evaluate(() => {
    (window as any).__finishTranscription = undefined;
  });

  const zone = controlPanel.locator('div[role="button"]').filter({ hasText: "Done" });
  await zone.evaluate(async (node) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(
      new File([new Uint8Array(2048)], "second take.wav", { type: "audio/wav" })
    );
    for (const type of ["dragover", "drop"]) {
      node.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  });

  await expect(controlPanel.getByText("second take.wav")).toBeVisible();
  await expect
    .poll(() => controlPanel.evaluate(() => typeof (window as any).__finishTranscription))
    .toBe("function");
  await controlPanel.evaluate(() => (window as any).__finishTranscription("The second file."));
  await expect(controlPanel.locator("textarea")).toHaveValue("The second file.");
});

test("a drag crossing the zone's own heading keeps the drop highlight", async ({
  controlPanel,
  electronApp,
}) => {
  await cloudFile(controlPanel, electronApp);
  await finishCloudRun(controlPanel);

  const zone = controlPanel.locator('div[role="button"]').filter({ hasText: "Done" });
  const handle = await zone.elementHandle();
  await controlPanel.evaluate(async (node) => {
    const heading = node!.querySelector("h3")!;
    const fire = async (type: string, relatedTarget: Element | null) => {
      node!.dispatchEvent(
        new DragEvent(type, {
          bubbles: true,
          cancelable: true,
          dataTransfer: new DataTransfer(),
          relatedTarget,
        })
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
    };
    await fire("dragover", null);
    await fire("dragleave", heading);
  }, handle);

  // Still dragging: the zone keeps its drop prompt instead of flicking back.
  await expect(
    controlPanel.getByRole("heading", { name: "Drop a file here or click to browse" })
  ).toBeVisible();
});

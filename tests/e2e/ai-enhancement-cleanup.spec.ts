import fs from "node:fs";
import path from "node:path";
import { expect, test } from "./fixtures/electron-app";
import { unlockTesterAccess } from "./fixtures/tester-access";
import { disclosure } from "./fixtures/tab-layout";

const evidence = path.resolve("test-results/ai-enhancement");
const localId = "qwen3.8-2b-distill-q4_k_m";

async function capture(page: import("@playwright/test").Page, name: string) {
  fs.mkdirSync(evidence, { recursive: true });
  await page.screenshot({ path: path.join(evidence, `after-${name}.png`), animations: "disabled" });
}

test.use({
  useThrowawayHome: true,
  appEnv: { PRIVATETRANSCRIBE_DIAG_DISABLE_OVERLAY_WINDOW: "1" },
});

test("cloud cleanup shows result, timing, errors and preserves its custom prompt", async ({
  controlPanel: page,
  electronApp,
}) => {
  await electronApp.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("get-openai-key");
    ipcMain.handle("get-openai-key", () => "e2e-fake-key");
  });
  // First: turning beta features on reloads the window, which would drop the fetch stub below.
  await unlockTesterAccess(page);
  await page.evaluate(() => {
    localStorage.setItem("useReasoningModel", "true");
    localStorage.setItem("reasoningModel", "gpt-5.6-luna");
    localStorage.setItem("openaiApiKey", "e2e-fake-key");
    localStorage.setItem(
      "customUnifiedPrompt",
      JSON.stringify("Preserve all names. You are {{agentName}}.")
    );
    (window as any).__cleanupRequests = [];
    const fetchOriginal = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (String(input).startsWith("https://api.openai.com/v1/")) {
        const body = JSON.parse(String(init?.body || "{}"));
        (window as any).__cleanupRequests.push(body);
        await new Promise((resolve) => setTimeout(resolve, 250));
        if ((window as any).__cleanupFail)
          return new Response(JSON.stringify({ error: { message: "API key rejected" } }), {
            status: 401,
          });
        return new Response(
          JSON.stringify({
            output_text: "Send the draft on Thursday and keep the budget at fifty kroner.",
          }),
          { status: 200 }
        );
      }
      return fetchOriginal(input, init);
    };
  });
  await page.getByRole("button", { name: "AI Enhancement", exact: true }).click();
  await expect(page.getByText("GPT-5.6 Luna", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("API key saved", { exact: true }).first()).toBeVisible();
  await capture(page, "cloud-ready");
  await page.getByRole("button", { name: "Try cleanup", exact: true }).click();
  await expect(page.getByTestId("cleanup-result")).toContainText("Thursday");
  await expect(page.getByText(/GPT-5.6 Luna · \d+\.\d{2} s/)).toBeVisible();
  const requests = await page.evaluate(() => (window as any).__cleanupRequests);
  expect(requests).toHaveLength(1);
  expect(requests[0].model).toBe("gpt-5.6-luna");
  expect(requests[0].reasoning).toEqual({ effort: "none" });
  expect(requests[0].input[0].content).toContain("Preserve all names");
  await capture(page, "cleanup-result");
  await page.getByRole("textbox", { name: "Text to clean up" }).fill("");
  await expect(page.getByRole("button", { name: "Try cleanup", exact: true })).toBeDisabled();
  await expect(page.getByTestId("cleanup-result")).toHaveCount(0);
  await capture(page, "empty-input");
  await page.getByRole("textbox", { name: "Text to clean up" }).fill("A new sample");
  await page.evaluate(() => {
    (window as any).__cleanupFail = true;
  });
  await page.getByRole("button", { name: "Try cleanup", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText(/key|401/i);
  await capture(page, "cleanup-error");
  await disclosure(page, "Change model or provider").click();
  await page.getByRole("combobox", { name: "Cloud cleanup model" }).click();
  await expect(page.getByRole("option", { name: "GPT-5.6 Terra" })).toBeVisible();
  await capture(page, "cloud-models-open");
  await page.keyboard.press("Escape");
});

test("a saved GPT-4.1 stays until OpenAI stops it, then moves once with a notice", async ({
  controlPanel: page,
}) => {
  await unlockTesterAccess(page);
  // Only the page's clock: the app reads the date there, and its timers still run.
  const openOn = async (date: string, saved?: string) => {
    if (saved) {
      await page.evaluate((model) => {
        localStorage.setItem("useReasoningModel", "true");
        localStorage.setItem("reasoningProvider", "openai");
        localStorage.setItem("reasoningModel", model);
      }, saved);
    }
    await page.clock.setFixedTime(new Date(date));
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "AI Enhancement", exact: true }).click();
  };
  const savedModel = () => page.evaluate(() => localStorage.getItem("reasoningModel"));
  const notice = page.getByText("AI cleanup now uses GPT-6 Luna");
  const offered = async () => {
    await disclosure(page, "Change model or provider").click();
    await page.getByRole("combobox", { name: "Cloud cleanup model" }).click();
    await expect(page.getByRole("option", { name: "GPT-6 Luna" })).toBeVisible();
    const names = await page.getByRole("option").allInnerTexts();
    return names.filter((name) => name.includes("GPT-4.1")).length;
  };

  // The last minute before: nothing changes, and both are still offered.
  await openOn("2027-01-13T23:59:00Z", "gpt-4.1");
  await expect(page.getByText("GPT-4.1", { exact: true }).first()).toBeVisible();
  expect(await savedModel()).toBe("gpt-4.1");
  await expect(notice).toHaveCount(0);
  await capture(page, "gpt-41-day-before");
  expect(await offered()).toBe(2);

  for (const [id, name] of [
    ["gpt-4.1", "GPT-4.1"],
    ["gpt-4.1-mini", "GPT-4.1 Mini"],
  ]) {
    await openOn("2027-01-14T00:00:00Z", id);
    expect(await savedModel()).toBe("gpt-6-luna");
    await expect(notice).toBeVisible();
    await expect(
      page.getByText(`OpenAI retired ${name}, so PrivateTranscribe switched to GPT-6 Luna.`)
    ).toBeVisible();
    await capture(page, `${id}-on-the-day`);

    // Told once: the next start says nothing.
    await openOn("2027-01-14T08:00:00Z");
    await expect(page.getByText("GPT-6 Luna", { exact: true }).first()).toBeVisible();
    await expect(notice).toHaveCount(0);
  }
  expect(await offered()).toBe(0);

  await openOn("2027-01-14T08:00:00Z", "gpt-5.6-luna");
  await expect(page.getByText("GPT-5.6 Luna", { exact: true }).first()).toBeVisible();
  expect(await savedModel()).toBe("gpt-5.6-luna");
  await expect(notice).toHaveCount(0);
});

test("a profile saved with a shut-down OpenAI model cleans text again after launch", async ({
  controlPanel,
  relaunchElectronApp,
}) => {
  test.setTimeout(180_000);
  // What a user who picked GPT-5 Mini before OpenAI shut it down on
  // 11 December 2026 has on disk.
  await unlockTesterAccess(controlPanel);
  await controlPanel.evaluate(() => {
    localStorage.setItem("useReasoningModel", "true");
    localStorage.setItem("reasoningProvider", "openai");
    localStorage.setItem("reasoningModel", "gpt-5-mini");
    localStorage.setItem("openaiApiKey", "e2e-fake-key");
  });

  const { electronApp, controlPanel: page } = await relaunchElectronApp();
  await electronApp.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("get-openai-key");
    ipcMain.handle("get-openai-key", () => "e2e-fake-key");
  });
  expect(await page.evaluate(() => localStorage.getItem("reasoningModel"))).toBe("gpt-6-luna");
  // Users pay with their own key, so the move is said once, by name.
  await expect(page.getByText("AI cleanup now uses GPT-6 Luna")).toBeVisible();
  await expect(
    page.getByText(
      "OpenAI retired GPT-5 Mini, so PrivateTranscribe switched to GPT-6 Luna. You can choose another model in AI Enhancement."
    )
  ).toBeVisible();
  await capture(page, "retired-model-notice");
  expect(await page.evaluate(() => localStorage.getItem("retiredModelNotices"))).toBeNull();

  // The Control Panel starts minimised, or hidden in the tray, and its page
  // still reports "visible" there, so a toast would time out unseen. A move
  // made while it is off screen waits until the window is shown.
  const notice = "Cloud transcription now uses GPT Transcribe";
  const queue = JSON.stringify([
    { setting: "transcription", fromName: "Whisper", toName: "GPT Transcribe" },
  ]);
  const panelWindow = (action: "minimize" | "hide") =>
    electronApp.evaluate(({ BrowserWindow }, act) => {
      const win = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().includes("panel=true")
      );
      win?.[act]();
    }, action);
  const panelShown = () =>
    electronApp.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().includes("panel=true")
      );
      return Boolean(win && win.isVisible() && !win.isMinimized());
    });
  for (const action of ["minimize", "hide"] as const) {
    await panelWindow(action);
    // Minimising is a request to the window manager. Under a bare X server,
    // as on the Linux CI runner, nothing answers it and the window stays on
    // screen, so that half only runs where a desktop does (#204). A desktop
    // session sets XDG_CURRENT_DESKTOP; there a minimise that fails, fails.
    const offScreen = await expect
      .poll(panelShown, { timeout: 3_000 })
      .toBe(false)
      .then(
        () => true,
        () => false
      );
    const noDesktop = process.platform === "linux" && !process.env.XDG_CURRENT_DESKTOP;
    if (!offScreen && action === "minimize" && noDesktop) {
      test.info().annotations.push({
        type: "skipped step",
        description: "no window manager minimised the Control Panel",
      });
      continue;
    }
    expect(offScreen, `the Control Panel is still on screen after ${action}`).toBe(true);
    // Written as this window's hourly check writes it.
    await page.evaluate((value) => {
      localStorage.setItem("retiredModelNotices", value);
      window.dispatchEvent(
        new CustomEvent("privatetranscribe-local-storage-change", {
          detail: { key: "retiredModelNotices", value },
        })
      );
    }, queue);
    await page.waitForTimeout(1500);
    expect(await page.evaluate(() => localStorage.getItem("retiredModelNotices"))).toBe(queue);
    await expect(page.getByText(notice)).toHaveCount(0);

    await page.evaluate(() => window.electronAPI.openControlPanel());
    await expect(page.getByText(notice)).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("retiredModelNotices"))).toBeNull();
    await page.getByText(notice).waitFor({ state: "detached", timeout: 20_000 });
  }

  // Stands in for api.openai.com, which refuses a model it has shut down.
  await page.evaluate(() => {
    (window as any).__cleanupRequests = [];
    const fetchOriginal = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (String(input).startsWith("https://api.openai.com/v1/")) {
        const body = JSON.parse(String(init?.body || "{}"));
        (window as any).__cleanupRequests.push(body);
        if (body.model !== "gpt-6-luna")
          return new Response(
            JSON.stringify({
              error: {
                message: `The model \`${body.model}\` does not exist or you do not have access to it.`,
                code: "model_not_found",
              },
            }),
            { status: 404 }
          );
        return new Response(JSON.stringify({ output_text: "Send the draft on Thursday." }), {
          status: 200,
        });
      }
      return fetchOriginal(input, init);
    };
  });

  await page.getByRole("button", { name: "AI Enhancement", exact: true }).click();
  await expect(page.getByText("GPT-6 Luna", { exact: true }).first()).toBeVisible();
  await page.getByRole("textbox", { name: "Text to clean up" }).fill("send the draft on thursday");
  await page.getByRole("button", { name: "Try cleanup", exact: true }).click();
  await expect(page.getByTestId("cleanup-result")).toHaveText("Send the draft on Thursday.");
  await capture(page, "retired-model-moved");

  const requests = await page.evaluate(() => (window as any).__cleanupRequests);
  expect(requests.map((request: { model: string }) => request.model)).toEqual(["gpt-6-luna"]);
  expect(requests[0].reasoning).toEqual({ effort: "none" });
  expect(requests[0].temperature).toBeUndefined();

  await disclosure(page, "Change model or provider").click();
  await page.getByRole("combobox", { name: "Cloud cleanup model" }).click();
  await expect(page.getByRole("option", { name: "GPT-6 Luna" })).toBeVisible();
  await expect(page.getByRole("option", { name: /GPT-5 (Mini|Nano)|GPT-4\.1 Nano/ })).toHaveCount(
    0
  );
  await page.keyboard.press("Escape");
});

test("local setup downloads the suggested model, tests it and keeps alternatives available", async ({
  controlPanel: page,
  electronApp,
}) => {
  await electronApp.evaluate(({ ipcMain }, modelId) => {
    let downloaded = false;
    ipcMain.removeHandler("model-get-all");
    ipcMain.handle("model-get-all", () => [{ id: modelId, isDownloaded: downloaded }]);
    ipcMain.removeHandler("model-download");
    ipcMain.handle("model-download", async (event, id) => {
      if (id !== modelId) throw new Error("Unexpected model");
      event.sender.send("model-download-progress", {
        modelId: id,
        progress: 50,
        downloadedSize: 656082112,
        totalSize: 1312164224,
      });
      await new Promise((resolve) => setTimeout(resolve, 700));
      downloaded = true;
      return { success: true };
    });
    ipcMain.removeHandler("process-local-reasoning");
    ipcMain.handle("process-local-reasoning", (_event, text, id, _name, config) => {
      if (id !== modelId || !config.customSystemPrompt?.includes("FAITHFUL CLEANUP"))
        throw new Error("Missing cleanup prompt");
      return { success: true, text: "Send the draft on Thursday." };
    });
  }, localId);
  await unlockTesterAccess(page);
  await page.getByRole("button", { name: "AI Enhancement", exact: true }).click();
  await page.getByRole("button", { name: "Enable AI enhancement" }).click();
  await page.getByRole("combobox", { name: "Enhance using", exact: true }).click();
  await page.getByRole("option", { name: "Local model", exact: true }).click();
  await expect(page.getByRole("button", { name: "Try cleanup", exact: true })).toBeDisabled();
  await capture(page, "local-download");
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect(page.getByRole("button", { name: "Try cleanup", exact: true })).toBeEnabled();
  expect(await page.evaluate(() => localStorage.getItem("reasoningModel"))).toBe(localId);
  await capture(page, "local-ready");
  await page.getByRole("button", { name: "Try cleanup", exact: true }).click();
  await expect(page.getByTestId("cleanup-result")).toHaveText("Send the draft on Thursday.");
  await capture(page, "local-result");
  await page.getByRole("button", { name: "Choose another local model" }).click();
  await expect(page.getByText("Qwen3 8B", { exact: true })).toBeVisible();
  await capture(page, "local-models-open");
  await page.getByRole("button", { name: "Show selected model" }).click();
  await expect(page.getByText("Qwen3 8B", { exact: true })).toBeHidden();
  await electronApp.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((win) => win.webContents.getURL().includes("panel=true"))
      ?.setSize(960, 760);
  });
  await capture(page, "local-small-window");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true
  );
});

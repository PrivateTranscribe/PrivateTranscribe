import type { Page, ElectronApplication } from "@playwright/test";

export async function cloudFile(page: Page, app: ElectronApplication) {
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("get-openai-key");
    ipcMain.handle("get-openai-key", () => "sk-e2e-offline-test");
  });
  await page.evaluate(() => {
    localStorage.setItem("useLocalWhisper", "false");
    localStorage.setItem("cloudTranscriptionProvider", "openai");
    // The default model. A model with a shutdown date would be moved to it on
    // that date, which changes the request the stub below reads.
    localStorage.setItem("cloudTranscriptionModel", "gpt-transcribe");
    localStorage.setItem("preferredLanguage", "da");
    localStorage.setItem("fileTranscriptionLanguage", "sv");
    localStorage.setItem("fileTranscriptionSpeakerDetection", "true");
    localStorage.setItem("allowLocalFallback", "false");
  });
  // PT_E2E_TODAY runs the app as on that date, to prove these specs hold
  // past a shutdown date in src/models/modelRegistryData.json "retiredModels".
  // Only the page's clock moves; the PC's stays as it is.
  if (process.env.PT_E2E_TODAY) {
    await page.clock.install({ time: new Date(`${process.env.PT_E2E_TODAY}T12:00:00Z`) });
  }
  await page.reload({ waitUntil: "domcontentloaded" });
  if (process.env.PT_E2E_TODAY) {
    const today = await page.evaluate(() => new Date().toISOString().slice(0, 10));
    if (today !== process.env.PT_E2E_TODAY)
      throw new Error(`PT_E2E_TODAY did not reach the page: it reads ${today}`);
  }
  await page.evaluate(() => {
    const realFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (String(input).includes("/audio/transcriptions")) {
        // gpt-transcribe sends languages[]; whisper-1 and gpt-4o sent language.
        const form = init?.body as FormData;
        (window as any).__sentLanguage = form.get("languages[]") ?? form.get("language");
        (window as any).__cloudAborted = false;
        return new Promise<Response>((resolve, reject) => {
          (window as any).__finishTranscription = (text: string) =>
            resolve(
              new Response(JSON.stringify({ text }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              })
            );
          init?.signal?.addEventListener(
            "abort",
            () => {
              (window as any).__cloudAborted = true;
              reject(new DOMException("Cancelled", "AbortError"));
            },
            { once: true }
          );
        });
      }
      return realFetch(input, init);
    };
  });
  await page.getByRole("button", { name: "Transcribe File", exact: true }).click();
}

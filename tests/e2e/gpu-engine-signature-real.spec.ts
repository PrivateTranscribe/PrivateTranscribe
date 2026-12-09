import fs from "fs";
import path from "path";
import { test, expect } from "./fixtures/electron-app";

/**
 * The GPU engine's signature gate with nothing faked: the real ~780 MB engine
 * download from the update server into a throwaway profile (checked against
 * its pinned hash, then against its signatures), Whisper started on the card,
 * one engine DLL altered on disk, the app refusing to start it, and the
 * Settings card reinstalling it.
 *
 * Opt-in (PT_E2E_REAL_GPU=1): it needs an NVIDIA card and the network, and it
 * downloads the engine twice. It never uses seedCudaEngine: that hardlinks the
 * engine installed on this PC, and altering a hardlinked file would break it.
 */

const OUT = process.env.PT_CAPTURE_DIR || "test-results/gpu-engine-signature";
const DOWNLOAD_TIMEOUT = 12 * 60_000;

test.skip(process.env.PT_E2E_REAL_GPU !== "1", "Set PT_E2E_REAL_GPU=1 on a PC with an NVIDIA card");
test.use({ seedRealWhisperModels: ["base"] });
test.setTimeout(30 * 60_000);

type CudaStatus = {
  version?: string | null;
  upToDate?: boolean;
  engineSignature?: { ok: boolean; kind?: string; message?: string } | null;
  engineStatus?: {
    effectiveEngine?: string;
    fallback?: {
      active?: boolean;
      nextRetryAt?: number | null;
      diagnostic?: { kind?: string; message?: string } | null;
    };
  };
};

test("an altered engine is refused, and reinstalling it from Settings restores the GPU", async ({
  controlPanel,
  userDataDir,
}) => {
  const api = <T>(fn: string, arg?: unknown) =>
    controlPanel.evaluate(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async ({ fn, arg }) => await (window as any).electronAPI[fn](arg),
      { fn, arg }
    ) as Promise<T>;
  const status = () => api<CudaStatus>("getCudaBinaryStatus");
  fs.mkdirSync(OUT, { recursive: true });

  // 1. The real download passes the pinned hash and the install-time check.
  const download = await test.step("download the engine", () =>
    controlPanel.evaluate(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async () => await (window as any).electronAPI.downloadCudaBinary()
    ));
  expect(download, JSON.stringify(download)).toMatchObject({ success: true });
  const installed = await status();
  expect(installed.version).toBe("v0.0.10");
  expect(installed.engineSignature).toEqual({ ok: true });

  // 2. The checked engine runs on the card.
  await api("whisperServerStart", "base");
  expect((await status()).engineStatus?.effectiveEngine).toBe("cuda");
  await api("whisperServerStop");

  // 3. Alter one byte in the middle of whisper.dll, the way a tampered file
  // would differ from what was signed.
  const dll = path.join(userDataDir, "bin", "whisper.dll");
  expect(fs.statSync(dll).nlink, "whisper.dll must be the profile's own copy").toBe(1);
  const bytes = fs.readFileSync(dll);
  const middle = Math.floor(bytes.length / 2);
  bytes[middle] = bytes[middle] ^ 0xff;
  fs.writeFileSync(dll, bytes);

  // 4. The app refuses to start it, falls back to the CPU and stops retrying.
  await api("whisperServerStart", "base");
  const refused = await status();
  expect(refused.engineStatus?.effectiveEngine).toBe("cpu");
  expect(refused.engineStatus?.fallback?.diagnostic?.kind).toBe("unsigned_engine");
  expect(refused.engineStatus?.fallback?.diagnostic?.message).toContain("whisper.dll");
  expect(refused.engineStatus?.fallback?.nextRetryAt ?? null).toBeNull();
  await api("whisperServerStop");

  // 5. The Settings card says so and offers the reinstall.
  await controlPanel.setViewportSize({ width: 1232, height: 788 });
  await controlPanel.getByRole("button", { name: "Settings", exact: true }).click();
  await controlPanel.getByPlaceholder(/Search settings/).fill("GPU engine");
  await controlPanel
    .getByRole("option", { name: /GPU engine/ })
    .first()
    .click();
  // The fallback toast says it too ("... did not run it"); the card says
  // "does not run it".
  await expect(controlPanel.getByText(/did not run it/)).toBeVisible();
  const card = controlPanel.getByText(/failed its signature check, so PrivateTranscribe does not/);
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(controlPanel.getByText("Not verified", { exact: true })).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  await controlPanel.screenshot({ path: path.join(OUT, "engine-not-verified.png") });

  // 6. Reinstall from the card: a fresh download replaces the altered file.
  await controlPanel.getByRole("button", { name: "Reinstall GPU engine" }).click();
  await expect(controlPanel.getByText(/CUDA engine installed/)).toBeVisible({
    timeout: DOWNLOAD_TIMEOUT,
  });
  expect((await status()).engineSignature).toEqual({ ok: true });
  await api("whisperServerStart", "base");
  const restored = await status();
  expect(restored.engineStatus?.effectiveEngine).toBe("cuda");
  expect(restored.engineStatus?.fallback?.diagnostic ?? null).toBeNull();
  await expect(controlPanel.getByText("Current", { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await controlPanel.getByRole("button", { name: "Refresh status" }).click();
  await controlPanel.screenshot({ path: path.join(OUT, "engine-reinstalled.png") });
  await api("whisperServerStop");
});

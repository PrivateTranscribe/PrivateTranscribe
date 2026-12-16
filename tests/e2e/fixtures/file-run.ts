import type { Page } from "@playwright/test";
import { expect } from "./electron-app";

/**
 * How long a file may take. A PC with no graphics card needs several minutes
 * for the long recordings, and no spec here is about speed. A run that fails
 * shows "Transcription failed" and ends the wait at once.
 */
export const FILE_RUN_TIMEOUT_MS = 900_000;

/** For a spec's own limit: its file runs, and the steps around them. */
export const FILE_SPEC_TIMEOUT_MS = 2 * FILE_RUN_TIMEOUT_MS;

/** Wait until the Transcribe page has finished the file, and has not failed. */
export async function expectFileDone(page: Page, timeout = FILE_RUN_TIMEOUT_MS): Promise<void> {
  const done = page.getByRole("heading", { name: "Done" });
  const failed = page.getByRole("heading", { name: "Transcription failed" });
  await expect(done.or(failed)).toBeVisible({ timeout });
  await expect(failed, "the file transcription failed").toHaveCount(0);
}

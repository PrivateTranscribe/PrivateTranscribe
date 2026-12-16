import type { Page } from "@playwright/test";
import { expect } from "./electron-app";

/**
 * How long a file may take. Every run keeps the limits a user would accept: a
 * file that needs more is a finding, not a slow test. PT_E2E_SLOW_PC=1 is for a
 * PC known to be slow, such as a virtual machine without a graphics card, where
 * the long recordings took up to 378 s.
 */
const SLOW_PC = process.env.PT_E2E_SLOW_PC === "1";

/** The wait for one file. */
export const fileTimeout = (usualMs: number) => (SLOW_PC ? 900_000 : usualMs);

/** A spec's own limit: its file runs, and the steps around them. */
export const fileSpecTimeout = (usualMs: number) => (SLOW_PC ? 1_800_000 : usualMs);

/** The suite's limit for a test, from playwright.config.ts. */
export const SUITE_TIMEOUT_MS = 90_000;

/**
 * Wait until the Transcribe page has finished the file, and has not failed. A
 * run that fails shows "Transcription failed" and ends the wait at once.
 */
export async function expectFileDone(page: Page, usualMs: number): Promise<void> {
  const done = page.getByRole("heading", { name: "Done" });
  const failed = page.getByRole("heading", { name: "Transcription failed" });
  await expect(done.or(failed)).toBeVisible({ timeout: fileTimeout(usualMs) });
  await expect(failed, "the file transcription failed").toHaveCount(0);
}

import { isValidApiUrl } from "../helpers/urlValidation";

export type ImportedValue<T> = { value: T } | { skipReason: string };

// The "Volume while recording" slider runs from 5% to 80%.
export const MUSIC_DUCK_LEVEL_MIN = 0.05;
export const MUSIC_DUCK_LEVEL_MAX = 0.8;
// The local AI "Idle shutdown" field takes 0 to 240 minutes; 0 keeps the model loaded.
export const LLAMA_IDLE_TIMEOUT_MAX_MINUTES = 240;

/**
 * A custom endpoint base URL from a settings file, checked by the rule the URL
 * field saves with. The field's setter drops a refused address without a
 * word, so an import checks first and reports it.
 */
export function resolveImportedBaseUrl(value: unknown): ImportedValue<string> {
  if (typeof value !== "string") return { skipReason: "must be a web address" };
  const check = isValidApiUrl(value);
  if (check.valid) return { value };
  return { skipReason: (check.reason || "is not an address the app can use").replace(/\.$/, "") };
}

/**
 * The volume share while recording. A value outside the slider's range is
 * refused rather than clamped: 50 more likely means 50% than 80%.
 */
export function resolveImportedMusicDuckLevel(value: unknown): ImportedValue<number> {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < MUSIC_DUCK_LEVEL_MIN ||
    value > MUSIC_DUCK_LEVEL_MAX
  ) {
    return { skipReason: "must be a number from 0.05 to 0.8 (5% to 80%)" };
  }
  return { value };
}

/** Minutes before the local AI model unloads, capped like the Idle shutdown field. */
export function resolveImportedLlamaIdleTimeout(value: unknown): ImportedValue<number> {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return { skipReason: "must be a whole number, 0 or more" };
  }
  return { value: Math.min(value, LLAMA_IDLE_TIMEOUT_MAX_MINUTES) };
}

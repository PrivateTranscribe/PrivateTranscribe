import modelDataRaw from "./modelRegistryData.json";
import { getCloudModel, getModelProvider, getTranscriptionModels } from "./ModelRegistry";

/** Which saved choice a retired model belongs to. */
export type RetiredModelSetting = "reasoning" | "transcription";

/**
 * A model its provider shut down, and the model a saved choice of it moves to.
 * The rows live in `retiredModels` in modelRegistryData.json, so the next
 * retirement is one more row there.
 */
export interface RetiredModel {
  setting: RetiredModelSetting;
  /** The provider that served it. A custom endpoint may serve the same name, so its choice stays. */
  provider: string;
  id: string;
  /** The provider's shutdown date, YYYY-MM-DD. */
  shutdown: string;
  replacementId: string;
}

const RETIRED_MODELS: RetiredModel[] =
  (modelDataRaw as unknown as { retiredModels?: RetiredModel[] }).retiredModels ?? [];

export function getRetiredModels(): RetiredModel[] {
  return RETIRED_MODELS;
}

/** The localStorage keys that hold each kind of saved model, and its provider. */
const STORAGE_KEYS: Record<RetiredModelSetting, { model: string; provider: string }> = {
  reasoning: { model: "reasoningModel", provider: "reasoningProvider" },
  transcription: { model: "cloudTranscriptionModel", provider: "cloudTranscriptionProvider" },
};

function isStillOffered(row: RetiredModel): boolean {
  if (row.setting === "reasoning") return getCloudModel(row.id) !== undefined;
  return getTranscriptionModels(row.provider).some((model) => model.id === row.id);
}

function resolvesToProvider(
  setting: RetiredModelSetting,
  modelId: string,
  savedProvider: string | null | undefined,
  provider: string
): boolean {
  if (setting === "reasoning") return getModelProvider(modelId, savedProvider) === provider;
  // The transcription provider defaults to OpenAI when none was saved.
  return (savedProvider || "openai") === provider;
}

function isoDate(today: Date): string {
  return today.toISOString().slice(0, 10);
}

/**
 * The model a saved choice should be using. A row applies once its shutdown
 * date has come, or straight away when the model is no longer in the list a
 * user picks from, so a row can be added ahead of its date. A replacement that
 * itself retired later is followed to the end of the chain.
 */
export function replaceRetiredModel(
  setting: RetiredModelSetting,
  modelId: string,
  savedProvider: string | null | undefined,
  today: Date = new Date(),
  rows: RetiredModel[] = RETIRED_MODELS
): string {
  const date = isoDate(today);
  const seen = new Set<string>();
  let current = modelId.trim();

  while (current && !seen.has(current)) {
    seen.add(current);
    const row = rows.find(
      (candidate) =>
        candidate.setting === setting &&
        candidate.id === current &&
        resolvesToProvider(setting, current, savedProvider, candidate.provider) &&
        (date >= candidate.shutdown || !isStillOffered(candidate))
    );
    if (!row) break;
    current = row.replacementId;
  }

  return current === modelId.trim() ? modelId : current;
}

type ModelStorage = Pick<Storage, "getItem" | "setItem">;

/**
 * Moves every saved model that its provider shut down to its replacement, so
 * cleanup and cloud transcription keep working without a visit to settings.
 * Both windows run this at startup, before anything reads the saved model.
 * Returns the keys it changed and their new values.
 */
export function moveRetiredModels(
  storage?: ModelStorage,
  today: Date = new Date()
): Record<string, string> {
  const changes: Record<string, string> = {};
  try {
    const store = storage ?? globalThis.localStorage;
    if (!store) return changes;

    for (const setting of Object.keys(STORAGE_KEYS) as RetiredModelSetting[]) {
      const keys = STORAGE_KEYS[setting];
      const saved = store.getItem(keys.model);
      if (!saved) continue;
      const replacement = replaceRetiredModel(setting, saved, store.getItem(keys.provider), today);
      if (replacement === saved) continue;
      store.setItem(keys.model, replacement);
      changes[keys.model] = replacement;
      console.info(`[models] Moved saved ${keys.model} from ${saved} to ${replacement}`);
    }
  } catch (error) {
    // A move that cannot run must not stop the app from starting.
    console.error("[models] Could not move retired models:", error);
  }
  return changes;
}

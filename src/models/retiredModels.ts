import { API_ENDPOINTS } from "../config/constants";
import { writeLocalStorageValue } from "../hooks/useLocalStorage";
import { RETIRED_MODEL_NOTICES_KEY, addRetiredModelMove } from "../utils/retiredModelNotice";
import {
  getCloudModel,
  getModelProvider,
  getRetiredModels,
  modelRegistry,
  type RetiredModel,
  type RetiredModelSetting,
} from "./ModelRegistry";

export { getRetiredModels, type RetiredModel, type RetiredModelSetting };

const RETIRED_MODELS = getRetiredModels();

/** Where ReasoningService remembers which OpenAI endpoint an address answers on. */
const OPENAI_ENDPOINT_PREF_KEY = "openAiEndpointPreference";

/**
 * Forgets the endpoint remembered for OpenAI's own address. Until this fix a
 * shut-down model's 404 made the app use chat completions there for good, so
 * a moved choice starts again from the Responses API.
 */
function forgetOpenAiEndpoint(store: ModelStorage): void {
  const raw = store.getItem(OPENAI_ENDPOINT_PREF_KEY);
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !(API_ENDPOINTS.OPENAI_BASE in parsed)) return;
    delete parsed[API_ENDPOINTS.OPENAI_BASE];
    store.setItem(OPENAI_ENDPOINT_PREF_KEY, JSON.stringify(parsed));
  } catch {
    // An unreadable value is ignored by ReasoningService as well.
  }
}

/** The localStorage keys that hold each kind of saved model, and its provider. */
const STORAGE_KEYS: Record<RetiredModelSetting, { model: string; provider: string }> = {
  reasoning: { model: "reasoningModel", provider: "reasoningProvider" },
  transcription: { model: "cloudTranscriptionModel", provider: "cloudTranscriptionProvider" },
};

/**
 * Whether the registry still lists the model at all. Reads the registry itself,
 * not the lists a user picks from: those drop a model on its shutdown date by
 * the real clock, which is not the date a caller asks about.
 */
function isStillOffered(row: RetiredModel): boolean {
  if (row.setting === "reasoning") return getCloudModel(row.id) !== undefined;
  return modelRegistry
    .getTranscriptionProviders()
    .some(
      (provider) =>
        provider.id === row.provider && provider.models.some((model) => model.id === row.id)
    );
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
 * itself retired later is followed to the end of the chain. The date is the
 * PC's clock, so a PC set to the wrong date moves a dated model early or late.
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

/** The name a list shows for a model, retired or current. */
function modelName(setting: RetiredModelSetting, modelId: string): string {
  const row = RETIRED_MODELS.find(
    (candidate) => candidate.setting === setting && candidate.id === modelId
  );
  if (row?.name) return row.name;
  if (setting === "reasoning") return getCloudModel(modelId)?.name ?? modelId;
  for (const provider of modelRegistry.getTranscriptionProviders()) {
    const model = provider.models.find((candidate) => candidate.id === modelId);
    if (model) return model.name;
  }
  return modelId;
}

/**
 * Everything a move does besides saving the new model: forgets the OpenAI
 * endpoint remembered for a cleanup model, and leaves the notice the Control
 * Panel shows once. A start and a settings import both call it, so an import
 * behaves like a start.
 */
export function recordRetiredModelMove(
  setting: RetiredModelSetting,
  from: string,
  to: string,
  storage?: ModelStorage
): void {
  const store = storage ?? globalThis.localStorage;
  if (!store) return;
  const write = storage
    ? (key: string, value: string) => store.setItem(key, value)
    : writeLocalStorageValue;
  if (setting === "reasoning") forgetOpenAiEndpoint(store);
  write(
    RETIRED_MODEL_NOTICES_KEY,
    addRetiredModelMove(store, {
      setting,
      fromName: modelName(setting, from.trim()),
      toName: modelName(setting, to),
    })
  );
  console.info(`[models] Moved saved ${STORAGE_KEYS[setting].model} from ${from} to ${to}`);
}

/**
 * Moves every saved model that its provider shut down to its replacement, so
 * cleanup and cloud transcription keep working without a visit to settings.
 * Both windows run this at startup, before anything reads the saved model.
 * Each move also waits as a notice until the Control Panel shows it once.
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
    // The app's own storage also tells this window's settings hooks; the other
    // window hears it through the storage event.
    const write = storage
      ? (key: string, value: string) => store.setItem(key, value)
      : writeLocalStorageValue;

    for (const setting of Object.keys(STORAGE_KEYS) as RetiredModelSetting[]) {
      const keys = STORAGE_KEYS[setting];
      const saved = store.getItem(keys.model);
      if (!saved) continue;
      const replacement = replaceRetiredModel(setting, saved, store.getItem(keys.provider), today);
      if (replacement === saved) continue;
      write(keys.model, replacement);
      changes[keys.model] = replacement;
      recordRetiredModelMove(setting, saved, replacement, storage);
    }
  } catch (error) {
    // A move that cannot run must not stop the app from starting.
    console.error("[models] Could not move retired models:", error);
  }
  return changes;
}

/** How often a running app looks again, so a shutdown date it runs across moves the choice within the hour. */
export const RETIRED_MODEL_CHECK_MS = 60 * 60 * 1000;

/**
 * Runs the move now and then every hour, so an app left running across a
 * shutdown date needs no restart. Returns a function that stops the checks.
 */
export function watchRetiredModels(): () => void {
  moveRetiredModels();
  const timer = setInterval(() => moveRetiredModels(), RETIRED_MODEL_CHECK_MS);
  return () => clearInterval(timer);
}

type RemoveResult = { success: boolean; error?: string } | undefined;

type ModelDeleteApi = {
  deleteAllWhisperModels?: () => Promise<RemoveResult>;
  deleteAllParakeetModels?: () => Promise<RemoveResult>;
};

/**
 * Deletes every downloaded speech model, whichever engine is chosen. The model
 * list only offers to delete a Parakeet model while Parakeet is the engine, and
 * a PC too slow for it switches back to Whisper first (#249).
 *
 * Both engines are always tried. The first error is the one reported.
 */
export async function removeDownloadedModels(
  api: ModelDeleteApi | undefined
): Promise<{ success: boolean; error?: string }> {
  const results = await Promise.allSettled([
    api?.deleteAllWhisperModels?.(),
    api?.deleteAllParakeetModels?.(),
  ]);
  for (const result of results) {
    if (result.status === "rejected") {
      return { success: false, error: result.reason?.message };
    }
    if (!result.value?.success) return { success: false, error: result.value?.error };
  }
  return { success: true };
}

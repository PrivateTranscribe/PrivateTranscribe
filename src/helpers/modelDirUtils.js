const { app } = require("electron");
const os = require("os");
const path = require("path");
const fs = require("fs");

const OLD_CACHE_DIR = "Privoca";
const NEW_CACHE_DIR = "PrivateTranscribe";

/**
 * Migrate models from old .cache/Privoca dir to .cache/PrivateTranscribe if needed.
 * Safe to call multiple times — no-ops if already migrated.
 *
 * Async: the cross-filesystem fallback copies model files that can be several
 * GB, which must never run synchronously on the Electron main process.
 */
async function migrateModelDirIfNeeded() {
  try {
    const homeDir = app?.getPath?.("home") || os.homedir();
    const oldBase = path.join(homeDir, ".cache", OLD_CACHE_DIR);
    const newBase = path.join(homeDir, ".cache", NEW_CACHE_DIR);

    if (!fs.existsSync(oldBase)) return;

    await fs.promises.mkdir(newBase, { recursive: true });

    // Move each service subfolder (e.g. whisper-models, llama-models)
    for (const entry of await fs.promises.readdir(oldBase)) {
      const src = path.join(oldBase, entry);
      const dest = path.join(newBase, entry);
      if (fs.existsSync(dest)) continue; // Never overwrite user data in the new cache.
      try {
        await fs.promises.rename(src, dest);
      } catch {
        // rename fails across filesystems — fall back to copy+delete
        await fs.promises.cp(src, dest, { recursive: true });
        await fs.promises.rm(src, { recursive: true, force: true });
      }
    }

    // Remove old dir if now empty
    try {
      await fs.promises.rmdir(oldBase);
    } catch {
      // Not empty or already gone — fine
    }
  } catch (err) {
    // Migration failure is non-fatal; log and continue
    console.warn("[modelDirUtils] Migration failed:", err.message);
  }
}

function getModelsDirForService(service) {
  const homeDir = app?.getPath?.("home") || os.homedir();
  return path.join(homeDir, ".cache", NEW_CACHE_DIR, `${service}-models`);
}

/**
 * What deleting every model of an engine came to. One that could not be deleted
 * makes the whole a failure, so the user is not told that all of them are gone.
 *
 * @param {Array<{ name: string, error: Error }>} failures
 */
function deletedModelsResult({ deletedCount, freedBytes, failures }) {
  return {
    success: failures.length === 0,
    ...(failures.length > 0 && {
      error: `Could not delete ${failures.map(({ name }) => name).join(", ")} (${failures[0].error.message})`,
    }),
    deleted_count: deletedCount,
    freed_bytes: freedBytes,
    freed_mb: Math.round(freedBytes / (1024 * 1024)),
  };
}

module.exports = { deletedModelsResult, getModelsDirForService, migrateModelDirIfNeeded };

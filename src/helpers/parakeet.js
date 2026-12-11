const fs = require("fs");
const fsPromises = require("fs").promises;
const path = require("path");
const debugLogger = require("./debugLogger");
const {
  downloadFile,
  createDownloadSignal,
  isRetryable,
  verifySha256,
} = require("./downloadUtils");
const ParakeetClient = require("./parakeetClient");
const { isModelDirComplete } = ParakeetClient;
const { getModelsDirForService } = require("./modelDirUtils");

const modelRegistryData = require("../models/modelRegistryData.json");

/** True when `filePath` holds exactly the pinned file; wrong bytes are deleted. */
async function isVerifiedFile(filePath, file, signal) {
  let stats;
  try {
    stats = await fsPromises.stat(filePath);
  } catch {
    return false;
  }
  if (stats.size !== file.bytes) return false;
  try {
    await verifySha256(filePath, file.sha256, { signal });
    return true;
  } catch (error) {
    if (error.isAbort) throw error;
    return false;
  }
}

/** downloadFile checks the hash; this checks the size the registry pins next to it. */
async function assertFileSize(filePath, file) {
  const size = await fsPromises.stat(filePath).then(
    (stats) => stats.size,
    () => -1
  );
  if (size === file.bytes) return;
  await fsPromises.unlink(filePath).catch(() => {});
  throw Object.assign(
    new Error(`${file.relPath} is ${size} bytes, but its pin says ${file.bytes}`),
    { code: "SIZE_MISMATCH", expectedBytes: file.bytes, actualBytes: size }
  );
}

function getValidModelNames() {
  return Object.keys(modelRegistryData.parakeetModels);
}

function toAudioBuffer(audioBlob) {
  if (Buffer.isBuffer(audioBlob)) return audioBlob;
  if (ArrayBuffer.isView(audioBlob)) {
    return Buffer.from(audioBlob.buffer, audioBlob.byteOffset, audioBlob.byteLength);
  }
  if (audioBlob instanceof ArrayBuffer) return Buffer.from(audioBlob);
  if (typeof audioBlob === "string") return Buffer.from(audioBlob, "base64");
  if (audioBlob && audioBlob.buffer && typeof audioBlob.byteLength === "number") {
    return Buffer.from(audioBlob.buffer, audioBlob.byteOffset || 0, audioBlob.byteLength);
  }
  throw new Error(`Unsupported audio data type: ${typeof audioBlob}`);
}

/**
 * Parakeet model files (registry lookup, pinned download, status, delete)
 * plus the engine, which runs in a utility process behind parakeetClient.js.
 */
class ParakeetManager {
  constructor() {
    this.currentDownloadProcess = null;
    this.engine = new ParakeetClient({ getModelDir: (modelName) => this.getModelPath(modelName) });
  }

  getModelsDir() {
    return getModelsDirForService("parakeet");
  }

  validateModelName(modelName) {
    const validModels = getValidModelNames();
    if (!validModels.includes(modelName)) {
      throw new Error(
        `Invalid Parakeet model: ${modelName}. Valid models: ${validModels.join(", ")}`
      );
    }
    return true;
  }

  getModelPath(modelName) {
    this.validateModelName(modelName);
    return path.join(this.getModelsDir(), modelName);
  }

  isModelDownloaded(modelName) {
    return isModelDirComplete(path.join(this.getModelsDir(), modelName));
  }

  async startServer(modelName) {
    this.validateModelName(modelName);
    // The renderer calls this when a recording starts. Parakeet dictation goes
    // through the same speech detector as Whisper, so start it now.
    this.prewarmSpeechDetector();
    return this.engine.start(modelName);
  }

  prewarmSpeechDetector() {
    try {
      require("./dictationSpeechRunner").prewarmDictationSpeech();
    } catch (error) {
      // Only an early start: the dictation forks its own detector as before.
      debugLogger.debug("Speech detector pre-start failed", { error: error.message });
    }
  }

  async stopServer() {
    require("./dictationSpeechRunner").disposeSpareDictationSpeech();
    return this.engine.stop();
  }

  setServerIdleTimeoutMinutes(minutes) {
    return this.engine.setIdleTimeoutMinutes(minutes);
  }

  getServerStatus() {
    return this.engine.getStatus();
  }

  async speedTest(modelName = ParakeetClient.DEFAULT_MODEL) {
    this.validateModelName(modelName);
    return this.engine.speedTest(modelName);
  }

  async transcribeLocalParakeet(audioBlob, options = {}) {
    const model = options.model || ParakeetClient.DEFAULT_MODEL;
    this.validateModelName(model);

    const audioBuffer = toAudioBuffer(audioBlob);
    if (!audioBuffer || audioBuffer.length === 0) {
      throw new Error("Audio buffer is empty - no audio data received");
    }

    debugLogger.logSTTPipeline("transcribeLocalParakeet - start", {
      model,
      bufferSize: audioBuffer.length,
    });

    const startTime = Date.now();
    const result = await this.engine.transcribe(audioBuffer, {
      model,
      signal: options.signal,
      languages: options.language ? [options.language] : options.allowedLanguages,
    });

    debugLogger.logSTTPipeline("transcribeLocalParakeet - completed", {
      elapsed: Date.now() - startTime,
      noSpeech: Boolean(result.noSpeech),
      textLength: result.text?.length || 0,
    });

    return result;
  }

  /** The pinned files of `modelName`: one Hugging Face commit, a size and SHA-256 each. */
  getModelFiles(modelName) {
    this.validateModelName(modelName);
    return modelRegistryData.parakeetModels[modelName].files;
  }

  /**
   * Fetch each pinned file into a staging folder, check its size and SHA-256,
   * then rename the folder to the model path in one step. The engine only ever
   * sees a complete, verified set. A cancel or a dropped connection keeps the
   * staging folder so the next try resumes; a bad file throws it away.
   */
  async downloadParakeetModel(modelName, progressCallback = null) {
    this.validateModelName(modelName);
    const files = this.getModelFiles(modelName);

    const modelPath = this.getModelPath(modelName);
    const modelsDir = this.getModelsDir();

    await fsPromises.mkdir(modelsDir, { recursive: true });

    if (this.isModelDownloaded(modelName)) {
      return { model: modelName, downloaded: true, path: modelPath, success: true };
    }

    // The archive this replaced could leave a partial download of up to 487 MB.
    for (const leftover of [`${modelName}.tar.bz2`, `${modelName}.tar.bz2.tmp`]) {
      await fsPromises.rm(path.join(modelsDir, leftover), { force: true }).catch(() => {});
    }

    const stagingDir = path.join(modelsDir, `temp-download-${modelName}`);
    const grandTotal = files.reduce((sum, file) => sum + file.bytes, 0);
    const { signal, abort } = createDownloadSignal();
    this.currentDownloadProcess = { abort };

    const report = (downloadedBytes) => {
      if (!progressCallback) return;
      progressCallback({
        type: "progress",
        model: modelName,
        downloaded_bytes: downloadedBytes,
        total_bytes: grandTotal,
        percentage: grandTotal > 0 ? Math.round((downloadedBytes / grandTotal) * 100) : 0,
      });
    };

    try {
      await fsPromises.mkdir(stagingDir, { recursive: true });
      let completedBytes = 0;

      for (const file of files) {
        const destPath = path.join(stagingDir, file.relPath);

        // A file a cancelled try finished is used again only if it still checks out.
        if (await isVerifiedFile(destPath, file, signal)) {
          completedBytes += file.bytes;
          report(completedBytes);
          continue;
        }

        const fileStartBytes = completedBytes;
        await downloadFile(file.url, destPath, {
          timeout: 600000,
          signal,
          sha256: file.sha256,
          onProgress: (downloadedBytes) => report(fileStartBytes + downloadedBytes),
        });
        await assertFileSize(destPath, file);
        completedBytes += file.bytes;
      }

      if (signal.aborted) {
        throw Object.assign(new Error("Download cancelled"), { isAbort: true });
      }

      if (progressCallback) {
        progressCallback({ type: "installing", model: modelName, percentage: 100 });
      }

      // A folder that failed isModelDirComplete is a broken install, never one to keep.
      await fsPromises.rm(modelPath, { recursive: true, force: true });
      await fsPromises.rename(stagingDir, modelPath);
      debugLogger.info("Parakeet model installed", { modelName, modelPath });

      if (progressCallback) {
        progressCallback({ type: "complete", model: modelName, percentage: 100 });
      }

      return { model: modelName, downloaded: true, path: modelPath, success: true };
    } catch (error) {
      // Keep the staging folder only where a retry can resume: a cancel or a
      // dropped connection. A bad hash, a wrong size or an HTTP error starts over.
      if (!error.isAbort && !isRetryable(error)) {
        await fsPromises
          .rm(stagingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
          .catch(() => {});
      }
      if (error.isAbort) {
        throw new Error("Download interrupted by user");
      }
      throw error;
    } finally {
      this.currentDownloadProcess = null;
    }
  }

  async cancelDownload() {
    if (this.currentDownloadProcess) {
      this.currentDownloadProcess.abort();
      this.currentDownloadProcess = null;
      return { success: true, message: "Download cancelled" };
    }
    return { success: false, error: "No active download to cancel" };
  }

  async checkModelStatus(modelName) {
    const modelPath = this.getModelPath(modelName);

    if (this.isModelDownloaded(modelName)) {
      try {
        const encoderPath = path.join(modelPath, "encoder.int8.onnx");
        const stats = fs.statSync(encoderPath);
        return {
          model: modelName,
          downloaded: true,
          path: modelPath,
          size_bytes: stats.size,
          size_mb: Math.round(stats.size / (1024 * 1024)),
          success: true,
        };
      } catch {
        return { model: modelName, downloaded: false, success: true };
      }
    }

    return { model: modelName, downloaded: false, success: true };
  }

  async listParakeetModels() {
    const models = getValidModelNames();
    const modelInfo = [];

    for (const model of models) {
      const status = await this.checkModelStatus(model);
      modelInfo.push(status);
    }

    return {
      models: modelInfo,
      cache_dir: this.getModelsDir(),
      success: true,
    };
  }

  async deleteParakeetModel(modelName) {
    const modelPath = this.getModelPath(modelName);

    if (fs.existsSync(modelPath)) {
      try {
        const encoderPath = path.join(modelPath, "encoder.int8.onnx");
        let freedBytes = 0;

        if (fs.existsSync(encoderPath)) {
          const stats = fs.statSync(encoderPath);
          freedBytes = stats.size;
        }

        // The engine holds the weights open, and Windows refuses to delete open files.
        await this.engine.stop();
        // Async rm — model dirs are ~680MB and must not block the main process.
        await fs.promises.rm(modelPath, { recursive: true, force: true });

        return {
          model: modelName,
          deleted: true,
          freed_bytes: freedBytes,
          freed_mb: Math.round(freedBytes / (1024 * 1024)),
          success: true,
        };
      } catch (error) {
        return { model: modelName, deleted: false, error: error.message, success: false };
      }
    }

    return { model: modelName, deleted: false, error: "Model not found", success: false };
  }

  async deleteAllParakeetModels() {
    const modelsDir = this.getModelsDir();
    let totalFreed = 0;
    let deletedCount = 0;

    try {
      if (!fs.existsSync(modelsDir)) {
        return { success: true, deleted_count: 0, freed_bytes: 0, freed_mb: 0 };
      }
      await this.engine.stop();

      const entries = fs.readdirSync(modelsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const dirPath = path.join(modelsDir, entry.name);
          try {
            // Estimate size from encoder file
            const encoderPath = path.join(dirPath, "encoder.int8.onnx");
            if (fs.existsSync(encoderPath)) {
              const stats = fs.statSync(encoderPath);
              totalFreed += stats.size;
            }

            await fs.promises.rm(dirPath, { recursive: true, force: true });
            deletedCount++;
          } catch {
            // Continue with other models if one fails
          }
        }
      }

      return {
        success: true,
        deleted_count: deletedCount,
        freed_bytes: totalFreed,
        freed_mb: Math.round(totalFreed / (1024 * 1024)),
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }
}

module.exports = ParakeetManager;

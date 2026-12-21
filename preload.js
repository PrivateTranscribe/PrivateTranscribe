const { contextBridge, ipcRenderer } = require("electron");

/**
 * Helper to register an IPC listener and return a cleanup function.
 * Ensures renderer code can easily remove listeners to avoid leaks.
 */
const registerListener = (channel, handlerFactory) => {
  return (callback) => {
    if (typeof callback !== "function") {
      return () => {};
    }

    const listener =
      typeof handlerFactory === "function"
        ? handlerFactory(callback)
        : (event, ...args) => callback(event, ...args);

    ipcRenderer.on(channel, listener);
    return () => {
      ipcRenderer.removeListener(channel, listener);
    };
  };
};

contextBridge.exposeInMainWorld("electronAPI", {
  pasteText: (text, options) => ipcRenderer.invoke("paste-text", text, options),
  hideWindow: () => ipcRenderer.invoke("hide-window"),
  showDictationPanel: () => ipcRenderer.invoke("show-dictation-panel"),
  getOverlayState: () => ipcRenderer.invoke("get-overlay-state"),
  setOverlayMode: (mode) => ipcRenderer.invoke("set-overlay-mode", mode),
  snoozeOverlay: (durationMs) => ipcRenderer.invoke("snooze-overlay", durationMs),
  migrateLegacyOverlayDisabled: (disabled) =>
    ipcRenderer.invoke("migrate-legacy-overlay-disabled", disabled),
  onOverlayStateChanged: registerListener(
    "overlay-state-changed",
    (callback) => (_event, state) => callback(state)
  ),
  setOverlaySnapToTaskbar: (enabled) => ipcRenderer.invoke("set-overlay-snap-to-taskbar", enabled),
  getOverlaySnapToTaskbar: () => ipcRenderer.invoke("get-overlay-snap-to-taskbar"),
  notifyDictationCompleted: () => ipcRenderer.invoke("notify-dictation-completed"),
  setOverlayRecording: (active) => ipcRenderer.send("overlay-recording", active),
  setDictationState: (state) => ipcRenderer.send("dictation-state", state),
  openControlPanel: (destination) => ipcRenderer.invoke("open-control-panel", destination),
  isControlPanelShown: () => ipcRenderer.invoke("is-control-panel-shown"),
  onControlPanelShown: registerListener("control-panel-shown", (callback) => () => callback()),
  onControlPanelNavigate: registerListener(
    "control-panel-navigate",
    (callback) => (_event, destination) => callback(destination)
  ),
  onToggleDictation: registerListener("toggle-dictation", (callback) => () => callback()),
  onStartDictation: registerListener(
    "start-dictation",
    (callback) => (_event, holdToken) => callback(holdToken)
  ),
  onStopDictation: registerListener("stop-dictation", (callback) => () => callback()),
  onCancelDictation: registerListener(
    "cancel-dictation",
    (callback) => (_event, holdToken) => callback(holdToken)
  ),
  onDiscardDictation: registerListener("discard-dictation", (callback) => () => callback()),
  onHybridDictationKeyDown: registerListener(
    "hybrid-dictation-key-down",
    (callback) => () => callback()
  ),
  onHybridDictationKeyUp: registerListener(
    "hybrid-dictation-key-up",
    (callback) => () => callback()
  ),
  onWindowDragReset: registerListener(
    "window-drag-reset",
    (callback) => (_event, data) => callback(data)
  ),
  onMainWindowShown: registerListener("main-window-shown", (callback) => () => callback()),
  onSystemResumed: registerListener(
    "system-resumed",
    (callback) => (_event, data) => callback(data)
  ),
  notifyDictationOverlayReady: () => ipcRenderer.invoke("dictation-overlay-ready"),

  // Database functions
  saveTranscription: (text, durationSeconds, options) =>
    ipcRenderer.invoke("db-save-transcription", text, durationSeconds, options),
  recordTranscriptionActivity: (text, durationSeconds) =>
    ipcRenderer.invoke("db-record-transcription-activity", text, durationSeconds),
  getTranscriptions: (limit) => ipcRenderer.invoke("db-get-transcriptions", limit),
  getHistoryRecoveryNotice: () => ipcRenderer.invoke("db-get-recovery-notice"),
  dismissHistoryRecoveryNotice: () => ipcRenderer.invoke("db-dismiss-recovery-notice"),
  clearTranscriptions: () => ipcRenderer.invoke("db-clear-transcriptions"),
  deleteTranscription: (id) => ipcRenderer.invoke("db-delete-transcription", id),
  trimTranscriptions: (limit) => ipcRenderer.invoke("db-trim-transcriptions", limit),
  setHistoryLimit: (limit) => ipcRenderer.invoke("set-history-limit", limit),
  getHistoryLimit: () => ipcRenderer.invoke("get-history-limit"),
  // Dictionary functions
  getDictionary: () => ipcRenderer.invoke("db-get-dictionary"),
  setDictionary: (words) => ipcRenderer.invoke("db-set-dictionary", words),

  // Correction memory
  getCorrectionMemory: (limit) => ipcRenderer.invoke("db-get-correction-memory", limit),
  confirmCorrection: (source, target, options) =>
    ipcRenderer.invoke("db-confirm-correction", source, target, options),
  deleteCorrection: (source) => ipcRenderer.invoke("db-delete-correction", source),

  // Stats functions
  getStats: () => ipcRenderer.invoke("db-get-stats"),
  resetStats: () => ipcRenderer.invoke("db-reset-stats"),
  getStreakDates: () => ipcRenderer.invoke("db-get-streak-dates"),

  onTranscriptionAdded: (callback) => {
    const listener = (_event, transcription) => callback?.(transcription);
    ipcRenderer.on("transcription-added", listener);
    return () => ipcRenderer.removeListener("transcription-added", listener);
  },
  onTranscriptionDeleted: (callback) => {
    const listener = (_event, data) => callback?.(data);
    ipcRenderer.on("transcription-deleted", listener);
    return () => ipcRenderer.removeListener("transcription-deleted", listener);
  },
  onTranscriptionsCleared: (callback) => {
    const listener = (_event, data) => callback?.(data);
    ipcRenderer.on("transcriptions-cleared", listener);
    return () => ipcRenderer.removeListener("transcriptions-cleared", listener);
  },
  onTranscriptionsReloaded: (callback) => {
    const listener = (_event, items) => callback?.(items);
    ipcRenderer.on("transcriptions-reloaded", listener);
    return () => ipcRenderer.removeListener("transcriptions-reloaded", listener);
  },

  // Environment variables
  getOpenAIKey: () => ipcRenderer.invoke("get-openai-key"),
  saveOpenAIKey: (key) => ipcRenderer.invoke("save-openai-key", key),
  setApiKeySavesPending: (pending) => ipcRenderer.send("api-key-saves-pending", pending),
  onFlushApiKeySaves: registerListener("flush-api-key-saves", (callback) => () => callback()),
  getKeyProtection: () => ipcRenderer.invoke("get-key-protection"),
  createProductionEnvFile: (key) => ipcRenderer.invoke("create-production-env-file", key),

  // Clipboard functions
  readClipboard: () => ipcRenderer.invoke("read-clipboard"),
  writeClipboard: (text) => ipcRenderer.invoke("write-clipboard", text),
  showNotification: (title, body) => ipcRenderer.invoke("show-notification", title, body),
  checkPasteTools: () => ipcRenderer.invoke("check-paste-tools"),

  // Context capture (best-effort; returns {available:false} if unsupported)
  getActiveWindowContext: () => ipcRenderer.invoke("get-active-window-context"),
  // File identifier extraction for Smart Context (opt-in, local only)
  extractFileIdentifiers: (filename, options) =>
    ipcRenderer.invoke("extract-file-identifiers", filename, options),
  // File content extraction for LLM Context Enhancement (opt-in, local only)
  extractFileContext: (filename, options) =>
    ipcRenderer.invoke("extract-file-context", filename, options),

  // Local Whisper functions (whisper.cpp)
  transcribeLocalWhisper: (audioBlob, options) =>
    ipcRenderer.invoke("transcribe-local-whisper", audioBlob, options),
  transcribeFileV2: (audioBlob, options) =>
    ipcRenderer.invoke("transcribe-file-v2", audioBlob, options),
  // Stops a running file transcription. Pass the jobId the same call was started
  // with; omit it to stop whatever is running.
  cancelFileTranscription: (jobId) => ipcRenderer.invoke("cancel-file-transcription", jobId),
  onFileTranscriptionProgress: registerListener("file-transcription-progress"),
  checkDiarizationModelStatus: () => ipcRenderer.invoke("check-diarization-model-status"),
  downloadDiarizationModels: () => ipcRenderer.invoke("download-diarization-models"),
  onDiarizationDownloadProgress: registerListener("diarization-download-progress"),
  checkWhisperInstallation: () => ipcRenderer.invoke("check-whisper-installation"),
  downloadWhisperModel: (modelName) => ipcRenderer.invoke("download-whisper-model", modelName),
  onWhisperDownloadProgress: registerListener("whisper-download-progress"),
  checkModelStatus: (modelName) => ipcRenderer.invoke("check-model-status", modelName),
  listWhisperModels: () => ipcRenderer.invoke("list-whisper-models"),
  deleteWhisperModel: (modelName) => ipcRenderer.invoke("delete-whisper-model", modelName),
  deleteAllWhisperModels: () => ipcRenderer.invoke("delete-all-whisper-models"),
  cancelWhisperDownload: () => ipcRenderer.invoke("cancel-whisper-download"),
  checkFFmpegAvailability: () => ipcRenderer.invoke("check-ffmpeg-availability"),
  getAudioDiagnostics: () => ipcRenderer.invoke("get-audio-diagnostics"),

  // Whisper server functions (faster repeated transcriptions)
  whisperServerStart: (modelName) => ipcRenderer.invoke("whisper-server-start", modelName),
  whisperServerStop: () => ipcRenderer.invoke("whisper-server-stop"),
  whisperServerStatus: () => ipcRenderer.invoke("whisper-server-status"),
  whisperServerSetIdleTimeoutMinutes: (minutes) =>
    ipcRenderer.invoke("whisper-server-set-idle-timeout-minutes", minutes),

  // Local Parakeet (NVIDIA) functions
  transcribeLocalParakeet: (audioBlob, options) =>
    ipcRenderer.invoke("transcribe-local-parakeet", audioBlob, options),
  downloadParakeetModel: (modelName) => ipcRenderer.invoke("download-parakeet-model", modelName),
  onParakeetDownloadProgress: registerListener("parakeet-download-progress"),
  checkParakeetModelStatus: (modelName) =>
    ipcRenderer.invoke("check-parakeet-model-status", modelName),
  listParakeetModels: () => ipcRenderer.invoke("list-parakeet-models"),
  deleteParakeetModel: (modelName) => ipcRenderer.invoke("delete-parakeet-model", modelName),
  deleteAllParakeetModels: () => ipcRenderer.invoke("delete-all-parakeet-models"),
  cancelParakeetDownload: () => ipcRenderer.invoke("cancel-parakeet-download"),

  // Parakeet engine: load/unload the model in its utility process
  parakeetServerStart: (modelName) => ipcRenderer.invoke("parakeet-server-start", modelName),
  parakeetServerStop: () => ipcRenderer.invoke("parakeet-server-stop"),
  parakeetServerStatus: () => ipcRenderer.invoke("parakeet-server-status"),
  parakeetSpeedTest: (modelName) => ipcRenderer.invoke("parakeet-speed-test", modelName),
  parakeetServerSetIdleTimeoutMinutes: (minutes) =>
    ipcRenderer.invoke("parakeet-server-set-idle-timeout-minutes", minutes),

  // Read Aloud (Kokoro TTS) functions
  readAloudCheckModelStatus: (modelId) =>
    ipcRenderer.invoke("readaloud-check-model-status", modelId),
  readAloudDownloadModel: (modelId) => ipcRenderer.invoke("readaloud-download-model", modelId),
  onReadAloudDownloadProgress: registerListener("readaloud-download-progress"),
  readAloudCancelDownload: () => ipcRenderer.invoke("readaloud-cancel-download"),
  readAloudDeleteModel: (modelId) => ipcRenderer.invoke("readaloud-delete-model", modelId),
  readAloudLoadEngine: (modelId) => ipcRenderer.invoke("readaloud-load-engine", modelId),
  readAloudEngineStatus: () => ipcRenderer.invoke("readaloud-engine-status"),
  readAloudSplit: (text) => ipcRenderer.invoke("readaloud-split", text),
  readAloudSynth: (options) => ipcRenderer.invoke("readaloud-synth", options),
  readAloudReadSelection: () => ipcRenderer.invoke("readaloud-read-selection"),
  /**
   * The player telling the main process which sentence it is on, so the
   * in-place highlight in the source app can follow. `{status, index, sentence}`.
   */
  readAloudReportSentence: (payload) => ipcRenderer.invoke("readaloud-sentence", payload),
  readAloudHighlightStatus: () => ipcRenderer.invoke("readaloud-highlight-status"),
  /** `{active}`: the sentence is (or is no longer) highlighted where it lives. */
  onReadAloudHighlight: registerListener("readaloud-highlight"),
  /** Exists so tests can exercise the real non-English guard without desktop capture. */
  readAloudLanguageCheck: (text) => ipcRenderer.invoke("readaloud-language-check", text),
  /** Round-trip cost of the copy worker's line protocol; injects nothing. */
  readAloudCaptureProbe: () => ipcRenderer.invoke("readaloud-capture-probe"),
  readAloudSyncHotkey: (settings) => ipcRenderer.invoke("readaloud-sync-hotkey", settings),

  /** Agent Mode: hold the key, ramble, release. The overlay owns the recording. */
  onStartAgentDictation: registerListener("start-agent-dictation", (callback) => () => callback()),
  onStopAgentDictation: registerListener("stop-agent-dictation", (callback) => () => callback()),
  agentModeSyncHotkey: (settings) => ipcRenderer.invoke("agent-mode-sync-hotkey", settings),
  agentModeHotkeyStatus: () => ipcRenderer.invoke("agent-mode-hotkey-status"),
  agentModeRewriteStatus: (refresh = false) =>
    ipcRenderer.invoke("agent-mode-rewrite-status", refresh),
  agentModeRewrite: (text) => ipcRenderer.invoke("agent-mode-rewrite", text),
  enhanceWithClaudeCode: (text, systemPrompt) =>
    ipcRenderer.invoke("enhance-with-claude-code", text, systemPrompt),
  /**
   * Tell the main process whether a read is on screen, so the transient
   * pause/skip shortcuts are held only for the length of it — and so every
   * other app is quieted for exactly that long.
   *
   * `duckOthers` rides along because it lives in localStorage, which the main
   * process cannot read; omitting it means on, matching the toggle's default.
   */
  readAloudSetPlaybackActive: (active, options = {}) =>
    ipcRenderer.invoke("readaloud-playback-active", Boolean(active), {
      duckOthers: options?.duckOthers !== false,
      hotkeys: options?.hotkeys,
    }),
  onReadAloudSpeak: registerListener("readaloud-speak"),
  /** Fired instead of `readaloud-speak` when a capture produced nothing to read. */
  onReadAloudNotice: registerListener("readaloud-notice"),
  /** One press of a transient playback shortcut: pause/resume, or skip a sentence. */
  onReadAloudControl: registerListener("readaloud-control"),
  /**
   * Dev-only switch for the headless Read Aloud test surface. Off unless the
   * app was launched with PRIVATETRANSCRIBE_DIAG_ENABLE_READALOUD_TEST=1, so a
   * shipped build never exposes window.__readAloudTest.
   */
  readAloudTestEnabled: process.env.PRIVATETRANSCRIBE_DIAG_ENABLE_READALOUD_TEST === "1",
  /**
   * Diagnostic switch that makes the first press synthesize the whole first
   * sentence again, the way it did before first-chunk playback. It exists so
   * the first-audio harness can measure the baseline and the chunked path in
   * one run, differing only in this flag.
   */
  readAloudFirstChunkDisabled: process.env.PRIVATETRANSCRIBE_DIAG_DISABLE_FIRST_CHUNK === "1",

  // Converse (voice loop): a persistent `claude` process whose reply is spoken
  // sentence by sentence through the Read Aloud engine.
  converseStart: (options) => ipcRenderer.invoke("converse-start", options),
  converseSendUtterance: (text) => ipcRenderer.invoke("converse-send-utterance", text),
  converseGetState: () => ipcRenderer.invoke("converse-get-state"),
  converseInterrupt: (reason) => ipcRenderer.invoke("converse-interrupt-turn", reason),
  converseStop: () => ipcRenderer.invoke("converse-stop"),
  converseCheckFolderTrust: (cwd) => ipcRenderer.invoke("converse-check-folder-trust", cwd),
  converseTrustFolder: (cwd, shownFiles) =>
    ipcRenderer.invoke("converse-trust-folder", cwd, shownFiles),
  converseForgetFolder: (cwd) => ipcRenderer.invoke("converse-forget-folder", cwd),
  conversePermissionAutoAnswer: (behavior) =>
    ipcRenderer.invoke("converse-permission-auto-answer", behavior),
  conversePermissionAnswer: (id, behavior) =>
    ipcRenderer.invoke("converse-permission-answer", id, behavior),
  onConversePermissionRequest: registerListener("converse-permission-request"),
  onConverseSentence: registerListener("converse-sentence"),
  onConverseTurnEnd: registerListener("converse-turn-end"),
  onConverseInterrupt: registerListener("converse-interrupt"),
  /** Renderer -> main: where playback actually is. Fire-and-forget, not a request. */
  converseReportPlayerState: (state) => ipcRenderer.send("converse-player-state", state),

  // Local llama-server functions
  llamaServerSetIdleTimeoutMinutes: (minutes) =>
    ipcRenderer.invoke("llama-server-set-idle-timeout-minutes", minutes),

  // Window control functions
  windowMinimize: () => ipcRenderer.invoke("window-minimize"),
  windowMaximize: () => ipcRenderer.invoke("window-maximize"),
  windowClose: () => ipcRenderer.invoke("window-close"),
  windowIsMaximized: () => ipcRenderer.invoke("window-is-maximized"),
  getPlatform: () => process.platform,
  appQuit: () => ipcRenderer.invoke("app-quit"),

  // Cleanup function
  cleanupApp: () => ipcRenderer.invoke("cleanup-app"),
  updateHotkey: (hotkey) => ipcRenderer.invoke("update-hotkey", hotkey),
  setHotkeyListeningMode: (enabled, newHotkey) =>
    ipcRenderer.invoke("set-hotkey-listening-mode", enabled, newHotkey),
  getHotkeyModeInfo: () => ipcRenderer.invoke("get-hotkey-mode-info"),
  startWindowDrag: () => ipcRenderer.invoke("start-window-drag"),
  stopWindowDrag: () => ipcRenderer.invoke("stop-window-drag"),
  setMainWindowInteractivity: (interactive) =>
    ipcRenderer.invoke("set-main-window-interactivity", interactive),
  setMainWindowInteractiveRegions: (source, regions) =>
    ipcRenderer.invoke("set-main-window-interactive-regions", source, regions),
  // Set by windowManager.js for the overlay on GNOME Wayland (#240).
  overlayIsShaped: process.argv.includes("--overlay-is-shaped"),
  setOverlayDrawnRegions: (regions) => ipcRenderer.invoke("set-overlay-drawn-regions", regions),
  refreshMainWindowInteractivity: () => ipcRenderer.invoke("refresh-main-window-interactivity"),
  resizeMainWindow: (sizeKey) => ipcRenderer.invoke("resize-main-window", sizeKey),

  // Update functions
  checkForUpdates: () => ipcRenderer.invoke("check-for-updates"),
  downloadUpdate: () => ipcRenderer.invoke("download-update"),
  installUpdate: () => ipcRenderer.invoke("install-update"),
  getAppVersion: () => ipcRenderer.invoke("get-app-version"),
  isOfficialBuild: () => ipcRenderer.invoke("is-official-build"),
  getUpdateStatus: () => ipcRenderer.invoke("get-update-status"),
  getUpdateInfo: () => ipcRenderer.invoke("get-update-info"),

  // Update event listeners
  onUpdateAvailable: registerListener("update-available"),
  onUpdateNotAvailable: registerListener("update-not-available"),
  onUpdateDownloaded: registerListener("update-downloaded"),
  onUpdateDownloadProgress: registerListener("update-download-progress"),
  onUpdateError: registerListener("update-error"),

  // Audio event listeners
  onNoAudioDetected: registerListener("no-audio-detected"),

  // External link opener
  openExternal: (url) => ipcRenderer.invoke("open-external", url),

  // Early access feedback
  submitFeedback: (payload) => ipcRenderer.invoke("submit-feedback", payload),

  // Model management functions
  modelGetAll: () => ipcRenderer.invoke("model-get-all"),
  modelCheck: (modelId) => ipcRenderer.invoke("model-check", modelId),
  modelDownload: (modelId) => ipcRenderer.invoke("model-download", modelId),
  modelDelete: (modelId) => ipcRenderer.invoke("model-delete", modelId),
  modelDeleteAll: () => ipcRenderer.invoke("model-delete-all"),
  modelCheckRuntime: () => ipcRenderer.invoke("model-check-runtime"),
  modelCancelDownload: (modelId) => ipcRenderer.invoke("model-cancel-download", modelId),
  onModelDownloadProgress: registerListener("model-download-progress"),

  // Anthropic API
  getAnthropicKey: () => ipcRenderer.invoke("get-anthropic-key"),
  saveAnthropicKey: (key) => ipcRenderer.invoke("save-anthropic-key", key),

  // Gemini API
  getGeminiKey: () => ipcRenderer.invoke("get-gemini-key"),
  saveGeminiKey: (key) => ipcRenderer.invoke("save-gemini-key", key),

  // Groq API
  getGroqKey: () => ipcRenderer.invoke("get-groq-key"),
  saveGroqKey: (key) => ipcRenderer.invoke("save-groq-key", key),

  // Custom endpoint API keys
  getCustomTranscriptionKey: () => ipcRenderer.invoke("get-custom-transcription-key"),
  saveCustomTranscriptionKey: (key) => ipcRenderer.invoke("save-custom-transcription-key", key),
  getCustomReasoningKey: () => ipcRenderer.invoke("get-custom-reasoning-key"),
  saveCustomReasoningKey: (key) => ipcRenderer.invoke("save-custom-reasoning-key", key),

  // Dictation key persistence (file-based for reliable startup)
  getDictationKey: () => ipcRenderer.invoke("get-dictation-key"),
  saveDictationKey: (key) => ipcRenderer.invoke("save-dictation-key", key),

  // Analytics
  analyticsNeedsConsent: () => ipcRenderer.invoke("analytics-needs-consent"),
  analyticsGetConsent: () => ipcRenderer.invoke("analytics-get-consent"),
  analyticsSetConsent: (granted) => ipcRenderer.invoke("analytics-set-consent", granted),
  analyticsTrack: (event, extra) => ipcRenderer.invoke("analytics-track", event, extra),

  saveAllKeysToEnv: () => ipcRenderer.invoke("save-all-keys-to-env"),
  syncStartupPreferences: (prefs) => ipcRenderer.invoke("sync-startup-preferences", prefs),

  // Local reasoning
  processLocalReasoning: (text, modelId, agentName, config) =>
    ipcRenderer.invoke("process-local-reasoning", text, modelId, agentName, config),
  cancelLocalReasoning: () => ipcRenderer.invoke("cancel-local-reasoning"),
  checkLocalReasoningAvailable: () => ipcRenderer.invoke("check-local-reasoning-available"),

  // Anthropic reasoning
  processAnthropicReasoning: (text, modelId, agentName, config) =>
    ipcRenderer.invoke("process-anthropic-reasoning", text, modelId, agentName, config),

  // llama-server
  llamaServerStart: (modelId) => ipcRenderer.invoke("llama-server-start", modelId),
  llamaServerStop: () => ipcRenderer.invoke("llama-server-stop"),
  llamaServerStatus: () => ipcRenderer.invoke("llama-server-status"),

  getLogLevel: () => ipcRenderer.invoke("get-log-level"),
  log: (entry) => ipcRenderer.invoke("app-log", entry),
  getRuntimeVersions: () => ({
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  }),

  // Debug logging management
  getDebugState: () => ipcRenderer.invoke("get-debug-state"),
  setDebugLogging: (enabled) => ipcRenderer.invoke("set-debug-logging", enabled),
  openLogsFolder: () => ipcRenderer.invoke("open-logs-folder"),

  // System settings helpers for microphone/audio permissions
  openMicrophoneSettings: () => ipcRenderer.invoke("open-microphone-settings"),
  getMicrophoneAccess: () => ipcRenderer.invoke("microphone-access-get"),
  allowMicrophone: () => ipcRenderer.invoke("microphone-access-allow"),
  openSoundInputSettings: () => ipcRenderer.invoke("open-sound-input-settings"),
  openAccessibilitySettings: () => ipcRenderer.invoke("open-accessibility-settings"),
  openWhisperModelsFolder: () => ipcRenderer.invoke("open-whisper-models-folder"),
  openUninstallLocation: () => ipcRenderer.invoke("open-uninstall-location"),

  // Globe key listener for hotkey capture (macOS only)
  onGlobeKeyPressed: (callback) => {
    const listener = () => callback?.();
    ipcRenderer.on("globe-key-pressed", listener);
    return () => ipcRenderer.removeListener("globe-key-pressed", listener);
  },

  // Hotkey registration events (for notifying user when hotkey fails)
  onHotkeyFallbackUsed: (callback) => {
    const listener = (_event, data) => callback?.(data);
    ipcRenderer.on("hotkey-fallback-used", listener);
    return () => ipcRenderer.removeListener("hotkey-fallback-used", listener);
  },
  onHotkeyRegistrationFailed: (callback) => {
    const listener = (_event, data) => callback?.(data);
    ipcRenderer.on("hotkey-registration-failed", listener);
    return () => ipcRenderer.removeListener("hotkey-registration-failed", listener);
  },
  onWindowsPushToTalkUnavailable: registerListener("windows-ptt-unavailable"),

  // Fired once, after React has committed its first real screen and the
  // compositor has drawn it. The main process holds the window back until this
  // arrives, so a window is never shown while it is still an empty root.
  notifyRendererPainted: () => ipcRenderer.send("renderer-painted"),

  // Notify main process of activation mode changes (for Windows Push-to-Talk)
  notifyActivationModeChanged: (mode) => ipcRenderer.send("activation-mode-changed", mode),
  gnomeHoldAskAgain: (options) => ipcRenderer.invoke("gnome-hold-ask-again", options),
  gnomePasteAllow: () => ipcRenderer.invoke("gnome-paste-allow"),
  gnomeKeyOwner: (accelerator) => ipcRenderer.invoke("gnome-key-owner", accelerator),
  notifyHotkeyChanged: (hotkey) => ipcRenderer.send("hotkey-changed", hotkey),
  notifyTranscriptionSettingsChanged: (settings) =>
    ipcRenderer.send("transcription-settings-changed", settings),
  onTranscriptionSettingsChanged: registerListener(
    "transcription-settings-changed",
    (callback) => (_event, settings) => callback?.(settings)
  ),

  // Auto-start management
  getAutoStartEnabled: () => ipcRenderer.invoke("get-auto-start-enabled"),
  setAutoStartEnabled: (enabled) => ipcRenderer.invoke("set-auto-start-enabled", enabled),
  getAutoStartLaunchMode: () => ipcRenderer.invoke("get-auto-start-launch-mode"),
  getAutoStartLaunchLimits: () => ipcRenderer.invoke("get-auto-start-launch-limits"),
  setAutoStartLaunchMode: (mode) => ipcRenderer.invoke("set-auto-start-launch-mode", mode),

  // Hardware detection
  detectHardware: () => ipcRenderer.invoke("detect-hardware"),
  clearHardwareCache: () => ipcRenderer.invoke("clear-hardware-cache"),

  // Benchmark (transcription speed test)
  benchmarkRun: (options) => ipcRenderer.invoke("benchmark-run", options),
  benchmarkGetLatest: (provider) => ipcRenderer.invoke("benchmark-get-latest", provider),
  benchmarkRunComparison: (options) => ipcRenderer.invoke("benchmark-run-comparison", options),
  benchmarkGetLatestComparison: () => ipcRenderer.invoke("benchmark-get-latest-comparison"),

  // Audio ducking — lower/mute system volume while transcribing
  duckSystemAudio: (options) => ipcRenderer.invoke("duck-system-audio", options),
  restoreSystemAudio: () => ipcRenderer.invoke("restore-system-audio"),

  // Media pause — pause playing media while recording, resume when done
  mediaPause: () => ipcRenderer.invoke("media-pause"),
  mediaResume: () => ipcRenderer.invoke("media-resume"),

  // Voice-call mute — hold a voice app's push-to-mute key while dictating
  voiceMuteStart: (options) => ipcRenderer.invoke("voice-mute-start", options),
  voiceMuteStop: () => ipcRenderer.invoke("voice-mute-stop"),
  voiceMuteSetEnabled: (enabled) => ipcRenderer.invoke("voice-mute-set-enabled", enabled),
  voiceMuteStatus: () => ipcRenderer.invoke("voice-mute-status"),
  voiceMuteTest: (options) => ipcRenderer.invoke("voice-mute-test", options),

  // Call transcripts (experimental feature)
  callGetState: () => ipcRenderer.invoke("call-get-state"),
  callListApps: () => ipcRenderer.invoke("call-apps"),
  callPlan: (options) => ipcRenderer.invoke("call-plan", options),
  callStart: (options) => ipcRenderer.invoke("call-start", options),
  callStop: () => ipcRenderer.invoke("call-stop"),
  callTakeStartRequest: () => ipcRenderer.invoke("call-take-start-request"),
  callSetOffers: (enabled) => ipcRenderer.invoke("call-set-offers", enabled),
  callList: (query) => ipcRenderer.invoke("call-list", query),
  callGet: (id) => ipcRenderer.invoke("call-get", id),
  callDelete: (id) => ipcRenderer.invoke("call-delete", id),
  callDeleteSound: (id) => ipcRenderer.invoke("call-delete-sound", id),
  callFinishText: (id, options) => ipcRenderer.invoke("call-finish-text", id, options),
  callNameSpeakers: (id, options) => ipcRenderer.invoke("call-name-speakers", id, options),
  callCancelNaming: () => ipcRenderer.invoke("call-cancel-naming"),
  callRenameSpeaker: (id, speaker, name) =>
    ipcRenderer.invoke("call-rename-speaker", id, speaker, name),
  onCallState: registerListener("call-state", (callback) => (_event, state) => callback(state)),
  onCallLevels: registerListener("call-levels", (callback) => (_event, levels) => callback(levels)),
  onCallLine: registerListener("call-line", (callback) => (_event, line) => callback(line)),
  onCallsChanged: registerListener("calls-changed", (callback) => () => callback()),
  // Used only by the hidden page that opens the microphone for a call
  sendCallMicChunk: (chunk) => ipcRenderer.send("call-mic-chunk", chunk),
  reportCallMicProblem: (code) => ipcRenderer.send("call-mic-problem", code),

  // Native file-open dialog (used by Action Engine app-picker and other UI)
  showOpenDialog: (options) => ipcRenderer.invoke("show-open-dialog", options),

  // Action Engine (beta feature)
  actionEngineList: () => ipcRenderer.invoke("action-engine-list"),
  actionEngineCreate: (payload) => ipcRenderer.invoke("action-engine-create", payload),
  actionEngineUpdate: (id, patch) => ipcRenderer.invoke("action-engine-update", id, patch),
  actionEngineDelete: (id) => ipcRenderer.invoke("action-engine-delete", id),
  actionEngineToggle: (id, enabled) => ipcRenderer.invoke("action-engine-toggle", id, enabled),
  actionEngineExecute: (id, runOptions) =>
    ipcRenderer.invoke("action-engine-execute", id, runOptions),
  actionEngineMatch: (transcript) => ipcRenderer.invoke("action-engine-match", transcript),
  onActionEngineDictationMode: registerListener("action-engine-dictation-mode"),
  // Action run history
  actionEngineRunsList: (limit) => ipcRenderer.invoke("action-engine-runs-list", limit),
  actionEngineRunsClear: () => ipcRenderer.invoke("action-engine-runs-clear"),
  actionEngineRunsPrune: (maxRuns) => ipcRenderer.invoke("action-engine-runs-prune", maxRuns),
  // Installed app discovery for the "Open application" action picker
  actionEngineListApps: () => ipcRenderer.invoke("action-engine-list-apps"),

  // CUDA binary download
  getCudaBinaryStatus: () => ipcRenderer.invoke("get-cuda-binary-status"),
  getLatestCudaVersion: () => ipcRenderer.invoke("get-latest-cuda-version"),
  downloadCudaBinary: () => ipcRenderer.invoke("download-cuda-binary"),
  cancelCudaBinaryDownload: () => ipcRenderer.invoke("cancel-cuda-binary-download"),
  onCudaBinaryDownloadProgress: registerListener("cuda-binary-download-progress"),
  setWhisperForceCpu: (value) => ipcRenderer.invoke("set-whisper-force-cpu", value),
  retryWhisperCuda: () => ipcRenderer.invoke("retry-whisper-cuda"),
  setWhisperThreads: (value) => ipcRenderer.invoke("set-whisper-threads", value),
  getCpuThreadInfo: () => ipcRenderer.invoke("get-cpu-thread-info"),
  onWhisperEngineFallbackChanged: registerListener("whisper-engine-fallback-changed"),
});

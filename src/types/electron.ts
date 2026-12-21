/** GNOME Wayland's hold shortcut: whether the portal can bind it, and why not. */
export type GnomeHoldState = {
  /** False until the portal check ends; until then "not available" isn't known. */
  probed?: boolean;
  available: boolean;
  active: boolean;
  declined?: boolean;
  deferred?: boolean;
  /** GNOME's bind failed or the shortcut was lost; the key taps until asked again. */
  failed?: boolean;
  /** GNOME's Add Keyboard Shortcuts window is open now. */
  asking?: boolean;
};

export type LocalTranscriptionProvider = "whisper" | "nvidia";

export type {
  Action,
  ActionCreatePayload,
  ActionUpdatePayload,
  ActionMatchResult,
  ActionExecuteResult,
} from "./actionEngine";

export interface TranscriptionItem {
  id: number;
  text: string;
  timestamp: string;
  created_at: string;
  include_in_stats: number; // 1 = real dictation (counts toward streak/stats), 0 = file upload etc.
}

export interface WhisperCheckResult {
  installed: boolean;
  working: boolean;
  error?: string;
}

export interface WhisperModelResult {
  success: boolean;
  model: string;
  downloaded: boolean;
  size_mb?: number;
  error?: string;
}

export interface WhisperModelDeleteResult {
  success: boolean;
  model: string;
  deleted: boolean;
  freed_mb?: number;
  error?: string;
}

export interface WhisperModelsListResult {
  success: boolean;
  models: Array<{ model: string; downloaded: boolean; size_mb?: number }>;
  cache_dir: string;
}

export interface FFmpegAvailabilityResult {
  available: boolean;
  path?: string;
  error?: string;
}

export interface AudioDiagnosticsResult {
  platform: string;
  arch: string;
  resourcesPath: string | null;
  isPackaged: boolean;
  ffmpeg: { available: boolean; path: string | null; error: string | null };
  whisperBinary: { available: boolean; path: string | null; error: string | null };
  whisperServer: { available: boolean; path: string | null };
  modelsDir: string;
  models: string[];
}

export interface UpdateCheckResult {
  updateAvailable: boolean;
  version?: string;
  releaseDate?: string;
  files?: any[];
  releaseNotes?: string;
  message?: string;
}

export interface UpdateStatusResult {
  updateAvailable: boolean;
  updateDownloaded: boolean;
  isDevelopment: boolean;
}

export interface UpdateInfoResult {
  version?: string;
  releaseDate?: string;
  releaseNotes?: string | null;
  files?: any[];
}

export interface UpdateResult {
  success: boolean;
  message: string;
}

export interface AppVersionResult {
  version: string;
  buildType: "development" | "unpacked" | "installed";
}

export interface WhisperDownloadProgressData {
  type: string;
  model: string;
  percentage?: number;
  downloaded_bytes?: number;
  total_bytes?: number;
  error?: string;
  result?: any;
}

export interface ParakeetModelResult {
  success: boolean;
  model: string;
  downloaded: boolean;
  path?: string;
  size_bytes?: number;
  size_mb?: number;
  error?: string;
}

export interface ParakeetModelDeleteResult {
  success: boolean;
  model: string;
  deleted: boolean;
  freed_bytes?: number;
  freed_mb?: number;
  error?: string;
}

export interface ParakeetModelsListResult {
  success: boolean;
  models: Array<{ model: string; downloaded: boolean; size_mb?: number }>;
  cache_dir: string;
}

export interface ParakeetDownloadProgressData {
  type: string;
  model: string;
  percentage?: number;
  downloaded_bytes?: number;
  total_bytes?: number;
  error?: string;
}

export interface ParakeetTranscriptionResult {
  success: boolean;
  text?: string;
  /** True when the recording held no speech; nothing was decoded or should be pasted. */
  noSpeech?: boolean;
  durationSec?: number;
  decodeMs?: number;
  message?: string;
  error?: string;
}

/** Result of loading the Parakeet model into its utility process. */
export interface ParakeetEngineStartResult {
  success: boolean;
  modelName?: string;
  alreadyLoaded?: boolean;
  numThreads?: number;
  loadMs?: number;
  reason?: string;
  code?: string | null;
}

export interface ParakeetEngineStatus {
  available: boolean;
  running: boolean;
  loading: boolean;
  modelName: string | null;
  numThreads: number | null;
  loadMs: number | null;
  idleTimeoutMinutes: number;
  lastUsedTime: number | null;
  stoppedDueToIdle: boolean;
  error: string | null;
}

/** One timed decode of the bundled 10 s clip, after a warm-up decode. */
export interface ParakeetSpeedTestResult {
  success: boolean;
  decodeMs?: number;
  audioSec?: number;
  thresholdMs?: number;
  passed?: boolean;
  error?: string;
  message?: string;
}

/** Progress for a Kokoro model download, aggregated across the model's files. */
export interface KokoroDownloadProgressData {
  type: string;
  model: string;
  percentage?: number;
  downloaded_bytes?: number;
  total_bytes?: number;
  error?: string;
}

export interface KokoroModelStatus {
  model: string;
  installed: boolean;
  /** Registry-relative paths that are absent or truncated. */
  missingFiles: string[];
  totalBytes: number;
  dir: string;
}

export interface KokoroEngineStatus {
  loaded: boolean;
  loading: boolean;
  coldStartMs: number;
  error: string | null;
}

export interface KokoroSynthResult {
  pcm: Float32Array;
  sampleRate: number;
  synthMs: number;
  wordTimings?: { text: string; start: number; end: number; startTime: number; endTime: number }[];
}

/**
 * Which agent answered a Converse turn. "mock" means the deterministic canned
 * reply — either asked for, or fallen back to after the live CLI returned an
 * API error. A mock run can never be mistaken for a live one.
 */
export type ConverseAgentMode = "live" | "mock";

export type ConverseSessionState = "idle" | "thinking" | "speaking" | "listening" | "stopped";

/** One entry of the Converse state log; `at` is a Date.now() timestamp. */
export interface ConverseTransition {
  state: ConverseSessionState;
  at: number;
  reason: string;
}

/** Renderer -> main playback report; the session's only evidence audio played. */
export interface ConversePlayerReport {
  gen: number;
  /** The Kokoro voice this turn is being spoken in. */
  voice?: string;
  playing: boolean;
  playIndex: number;
  known: number;
  total: number | null;
  cached: number;
  drained: boolean;
  lastSynthMs: number | null;
  error: string | null;
}

export interface ConverseState {
  state: ConverseSessionState;
  running: boolean;
  stateForMs?: number;
  agentMode?: ConverseAgentMode;
  model?: string;
  /** Raw error text from the agent, kept verbatim (e.g. a rate-limit message). */
  lastError?: string | null;
  turnGen?: number;
  /** Project directory the session runs in; the key its session id is stored under. */
  cwd?: string;
  /** The `claude` session this conversation is in, once the CLI has named it. */
  sessionId?: string | null;
  /** The id passed to `--resume` at start, or null for a fresh conversation. */
  resumedFrom?: string | null;
  /** "folder" when Claude Code loads the folder's own setup, "user-only" when not. */
  projectSetup?: "user-only" | "folder" | null;
  stateLog?: ConverseTransition[];
  player?: ConversePlayerReport | null;
  agent?: Record<string, unknown>;
  lastUtterance?: { text: string; at: number; gen: number } | null;
  lastResponse?: { gen?: number; text: string; sentences: string[]; at?: number } | null;
  /** Sentences per recent generation; the transcript is built from this. */
  recentResponses?: { gen: number; sentences: string[] }[];
  lastInterrupt?: Record<string, unknown> | null;
  /** Whether the CLI's own permission questions can reach the user at all. */
  permissionRelay?: boolean;
  /** Every permission question the harness asked, with how each was answered. */
  permissionLog?: ConversePermissionEntry[];
}

/**
 * One permission question the `claude` process asked, as the relay recorded it.
 *
 * This log is the truth the Converse page renders from: an entry with
 * `answeredWith === null` is still waiting on the user, and everything else is
 * settled. The page never decides an outcome itself — not even when its own
 * countdown reaches zero.
 */
export interface ConversePermissionEntry {
  id: number;
  at: number;
  tool_name: string;
  input: unknown;
  tool_use_id: string | null;
  answeredWith: "allow" | "deny" | null;
  answeredAt: number | null;
  /** Who decided: the user, a standing answer, the deny timeout, or a stop. */
  answeredBy?: "user" | "auto" | "timeout" | "session-stopped" | null;
  /** When this question denies itself, absolute. The countdown reads this. */
  deadline?: number;
  timeoutMs?: number;
}

/** Outcome of copying the foreground app's selection. See selectionCapture.js. */
export interface SelectionCaptureResult {
  text: string;
  /**
   * `selection` - Ctrl+C actually produced new text.
   * `clipboard` - the copy produced nothing, so the pre-existing clipboard was
   *   used instead.
   * `none` - nothing to read.
   * `unsupported` - not Windows, or the capture worker is unavailable.
   */
  source: "selection" | "clipboard" | "none" | "unsupported";
  /** How long the worker waited for the trigger modifiers to be released. */
  waitedMs: number | null;
  /** Wall time of the whole capture, for the trigger-lag timing harness. */
  elapsedMs?: number;
  /** Raw worker reply, e.g. "OK waited=120ms" or "ERR timeout". */
  detail: string;
}

export interface PasteToolsResult {
  platform: "darwin" | "win32" | "linux";
  available: boolean;
  method: string | null;
  requiresPermission: boolean;
  isWayland?: boolean;
  xwaylandAvailable?: boolean;
  tools?: string[];
  recommendedInstall?: string;
  /** GNOME Wayland: whether the user allowed pasting in GNOME's window. */
  gnomePaste?: GnomePasteState;
}

export interface GnomePasteState {
  allowed: boolean;
  declined: boolean;
  /** The last answer from GNOME's window, after gnomePasteAllow. */
  outcome?: string;
}

export interface ActiveWindowContextResult {
  available: boolean;

  /**
   * Human-readable reason for unavailable context.
   * Example: "xdotool not installed" | "sensitive app/window".
   */
  reason?: string;

  /**
   * If true, context capture was intentionally blocked for privacy reasons.
   * (E.g., password managers, OS credential prompts.)
   */
  blocked?: boolean;

  platform?: "darwin" | "win32" | "linux";
  method?: string;

  // Platform-specific, best-effort fields
  appName?: string;
  processName?: string;
  appClass?: string;
  windowTitle?: string;
  windowId?: string;

  // Windows best-effort UIA (focused element) text
  uiaText?: string;
  uiaMethod?: string;
}

export interface FileIdentifiersResult {
  /** Whether identifier extraction succeeded. */
  blocked: boolean;
  /** Identifiers extracted from the file. */
  identifiers: string[];
  /** Base filename that was found and read. */
  filename?: string;
  /** Human-readable reason when blocked or extraction failed. */
  reason?: string;
}

export interface HardwareDetectionCPU {
  count: number;
  model: string;
  speed: number;
  physicalCores?: number | null;
  /** null when the check could not tell. */
  avx2?: boolean | null;
}

export interface HardwareDetectionGPU {
  available: boolean;
  vendor: "nvidia" | "amd" | "intel" | "apple" | "unknown" | null;
  model: string | null;
  vram: number | null;
  cuda: { available: boolean; version: string | null };
  metal: { available: boolean; version: string | null };
  directml: { available: boolean };
  rocm: { available: boolean; version: string | null };
}

export type HardwareGpuCategory =
  | "nvidia_cuda" // NVIDIA GPU + CUDA runtime available → Whisper on the GPU
  | "nvidia_no_cuda" // NVIDIA GPU detected but CUDA not usable → recovery steps provided
  | "non_nvidia_gpu" // AMD/Intel/other GPU → Whisper on CPU
  | "metal" // macOS Metal GPU (Apple Silicon or Intel Mac) → Whisper with Metal
  | "cpu_only"; // No usable GPU → Whisper on CPU

export interface HardwareRecommendations {
  transcriptionProvider: string;
  localTranscriptionProvider: "whisper" | "nvidia";
  whisperModel: string;
  parakeetModel?: string;
  /**
   * Classifies the detected GPU/acceleration scenario.
   * Used by the UI to render distinct setup states and recovery guidance.
   */
  gpuCategory: HardwareGpuCategory;
  reasoning: string[];
  /**
   * Actionable recovery steps shown when gpuCategory === 'nvidia_no_cuda'.
   * Empty array for all other categories.
   */
  recoverySteps: string[];
  /** Whether this PC passes the hardware check for Parakeet on the CPU, and why not. */
  parakeetHardware?: { eligible: boolean; reasons: string[] };
}

export interface MicrophoneAccessState {
  allowed: boolean;
  decided: boolean;
  source: string | null;
}

export interface HardwareDetectionResult {
  timestamp: number;
  platform: string;
  arch: string;
  cpu: HardwareDetectionCPU;
  gpu: HardwareDetectionGPU;
  memory?: { totalBytes: number };
  /**
   * Recommendations are best-effort.
   *
   * The main process should usually provide a non-null object, but renderer UI
   * must handle null safely (e.g. detection ran but recommendations failed).
   */
  recommendations: HardwareRecommendations | null;
}

export interface BenchmarkResult {
  id: string;
  provider: "whisper" | "nvidia";
  model: string;
  gpuCategory: HardwareGpuCategory;
  /** Duration of the test audio sample in seconds. */
  audioDurationSec: number;
  /** Wall-clock time for the transcription engine to process the sample. */
  elapsedMs: number;
  /** audio seconds / processing seconds - higher is faster. */
  realtimeFactor: number;
  gpuModel: string | null;
  cpuModel: string | null;
  cpuCores: number | null;
  createdAt: string;
}

export interface ComparisonBenchmarkResult {
  id: string;
  cpuResult: BenchmarkResult;
  gpuResult: BenchmarkResult;
  /** GPU real-time factor / CPU real-time factor - how many times faster GPU is. */
  speedup: number;
  createdAt: string;
}

export interface AggregateStats {
  total_words: number;
  total_transcriptions: number;
  total_seconds: number;
  average_wpm: number;
  updated_at?: string;
}

export interface SaveTranscriptionOptions {
  includeInStats?: boolean;
}

export interface FeedbackAttachmentPayload {
  name: string;
  type: string;
  size: number;
  dataUrl: string;
}

export interface FeedbackSubmitPayload {
  message: string;
  category?: "bug" | "confusing" | "feature" | "general";
  attachments?: FeedbackAttachmentPayload[];
  appVersion?: string;
  source?: string;
}

export interface FeedbackSubmitResult {
  success: boolean;
  error?: string;
  code?: string;
}

export interface TranscriptionSettingsBroadcast {
  useLocalWhisper?: string;
  whisperModel?: string;
  localTranscriptionProvider?: LocalTranscriptionProvider;
  whisperForceCpu?: string;
  parakeetModel?: string;
  allowOpenAIFallback?: string;
  allowLocalFallback?: string;
  fallbackWhisperModel?: string;
  preferredLanguage?: string;
  translateToEnglish?: string;
  cloudTranscriptionProvider?: string;
  cloudTranscriptionModel?: string;
  cloudTranscriptionBaseUrl?: string;
  openaiApiKey?: string;
  groqApiKey?: string;
  customTranscriptionApiKey?: string;
}

export interface OverlayState {
  /** "shown" = visible, "snoozed" = temporarily hidden, "off" = persistently disabled */
  mode: "shown" | "snoozed" | "off";
  /** Epoch ms when a snooze auto-restores the overlay; null unless mode is "snoozed" */
  snoozeUntil: number | null;
}

/** Why a call stopped being written down. "stopped" is the user's own Stop. */
export type CallEndReason =
  | "stopped"
  | "app-closed"
  | "left-call"
  | "nobody-spoke"
  | "sound-lost"
  | "detector-failed"
  | "disk-full"
  | "suspended"
  | "app-quit";

export interface SavedCall {
  id: number;
  app: string;
  /** A language code, or "auto". */
  language: string;
  engine: "parakeet" | "whisper";
  model: string;
  status: "recording" | "finishing" | "interrupted" | "done";
  /** Epoch ms. */
  startedAt: number;
  durationMs: number;
  endReason: CallEndReason | null;
  /** Names the user gave, by speaker number. */
  speakerNames: Record<number, string>;
  /** How many others were told apart; null until that has run. */
  speakerCount: number | null;
  /** Epoch ms the sound is deleted, or null when it is gone. */
  soundUntil: number | null;
}

export interface CallListItem extends SavedCall {
  excerpt: string | null;
  /** How many lines match the search; absent without one. */
  matches?: number;
}

export interface CallLine {
  id: number;
  callId: number;
  track: "you" | "them";
  startMs: number;
  endMs: number;
  text: string;
  speaker: number | null;
}

export interface CallDetail {
  call: SavedCall;
  lines: CallLine[];
  /** Lines that were heard but have no text yet. */
  unfinished: number;
}

export interface CallState {
  status: "idle" | "starting" | "recording" | "finishing";
  call: SavedCall | null;
  /** False when the text is written after the call. */
  live: boolean;
  waiting: number;
  behindMs: number;
  dictating: boolean;
  micProblem: "blocked" | "missing" | "failed" | null;
  appSilent: boolean;
  /** Windows hands over only everything on the app's output device together. */
  wholeOutput: boolean;
  supported: boolean;
  naming: { callId: number; startedAt: number } | null;
  startRequested: boolean;
}

/** An app that uses sound now, so a call in it can be written down. */
export interface CallApp {
  pid: number;
  /** The process names its sound comes under. */
  processes: string[];
  /** Set for the voice apps the app knows, such as "discord". */
  id: string | null;
  label: string;
  browser: boolean;
  /** Most likely where the call is. */
  likely: boolean;
}

export interface CallPlan {
  ready: boolean;
  engine: "parakeet" | "whisper";
  model: string;
  live?: boolean;
}

export type CallStartResult =
  | { ok: true; callId: number }
  | {
      ok: false;
      code: "unsupported" | "busy" | "model-missing" | "app-not-running" | "capture-failed";
    };

export type CallNamingResult =
  | { ok: true; speakerCount: number }
  | {
      ok: false;
      code: "busy" | "sound-deleted" | "no-speech" | "model-missing" | "cancelled" | "failed";
    };

export type ControlPanelPage =
  | "home"
  | "history"
  | "calls"
  | "transcribe"
  | "dictation"
  | "dictionary"
  | "read-aloud"
  | "ai-enhancement"
  | "correction-memory"
  | "action-engine"
  | "settings";

export type ControlPanelSettingsTab = "general" | "permissions" | "beta" | "developer";

export interface ControlPanelDestination {
  page: ControlPanelPage;
  settingsTab?: ControlPanelSettingsTab;
}

/** A voice app currently streaming from the microphone, i.e. actually in a call. */
export interface VoiceCallApp {
  id: string;
  label: string;
  pid: number;
  pushToMute: boolean;
}

/** An API key save. `success` is false when the key could not be written to disk. */
export interface ApiKeySaveResult {
  success: boolean;
  error?: string;
}

declare global {
  interface Window {
    electronAPI: {
      // Basic window operations
      pasteText: (text: string) => Promise<{
        delivered: boolean;
        dispatched?: boolean;
        fallback?: "clipboard";
        method?: string;
      }>;
      hideWindow: () => Promise<void>;
      showDictationPanel: () => Promise<void>;
      getOverlayState?: () => Promise<OverlayState>;
      setOverlayMode?: (mode: "shown" | "off") => Promise<OverlayState>;
      snoozeOverlay?: (durationMs: number) => Promise<OverlayState>;
      migrateLegacyOverlayDisabled?: (disabled: boolean) => Promise<{ migrated: boolean }>;
      onOverlayStateChanged?: (callback: (state: OverlayState) => void) => (() => void) | void;
      setOverlaySnapToTaskbar?: (
        enabled: boolean
      ) => Promise<{ success: boolean; enabled: boolean }>;
      getOverlaySnapToTaskbar?: () => Promise<{ enabled: boolean }>;
      notifyDictationOverlayReady?: () => Promise<{ success: boolean }>;
      setOverlayRecording?: (active: boolean) => void;
      setDictationState?: (state: { recording: boolean; processing: boolean }) => void;
      openControlPanel?: (destination?: ControlPanelDestination) => Promise<{ success: boolean }>;
      /** Shown and not minimised. The document's visibilityState cannot tell. */
      isControlPanelShown?: () => Promise<boolean>;
      onControlPanelShown?: (callback: () => void) => (() => void) | void;
      onControlPanelNavigate?: (
        callback: (destination: ControlPanelDestination) => void
      ) => (() => void) | void;
      onToggleDictation: (callback: () => void) => (() => void) | void;
      onStartDictation?: (callback: (holdToken?: number) => void) => (() => void) | void;
      onStopDictation?: (callback: () => void) => (() => void) | void;
      onCancelDictation?: (callback: (holdToken?: number) => void) => (() => void) | void;
      onDiscardDictation?: (callback: () => void) => (() => void) | void;
      onHybridDictationKeyDown?: (callback: () => void) => (() => void) | void;
      onHybridDictationKeyUp?: (callback: () => void) => (() => void) | void;
      onWindowDragReset?: (callback: (data?: { reason?: string }) => void) => (() => void) | void;
      /** Fires on OS power resume / screen unlock only (not ordinary window show). */
      onSystemResumed?: (callback: (data?: { reason?: string }) => void) => (() => void) | void;

      // Database operations
      saveTranscription: (
        text: string,
        durationSeconds?: number | null,
        options?: SaveTranscriptionOptions
      ) => Promise<{ id: number; success: boolean }>;
      recordTranscriptionActivity?: (
        text: string,
        durationSeconds?: number | null
      ) => Promise<{ success: boolean }>;
      getTranscriptions: (limit?: number) => Promise<TranscriptionItem[]>;
      getHistoryRecoveryNotice?: () => Promise<{
        savedPath: string | null;
        inMemory: boolean;
        at: string | null;
      } | null>;
      dismissHistoryRecoveryNotice?: () => Promise<{ success: boolean }>;
      clearTranscriptions: () => Promise<{ cleared: number; success: boolean }>;
      deleteTranscription: (id: number) => Promise<{ success: boolean }>;
      trimTranscriptions?: (
        limit: number
      ) => Promise<{ trimmed?: number; cleared?: number; success: boolean }>;
      setHistoryLimit?: (limit: number) => Promise<{ success: boolean }>;
      getHistoryLimit?: () => Promise<number | null>;
      // Dictionary operations
      getDictionary: () => Promise<string[]>;
      setDictionary: (words: string[]) => Promise<{ success: boolean }>;
      getCorrectionMemory: (limit?: number) => Promise<any[]>;
      /** replace: drop every other target stored for this source first. */
      confirmCorrection: (
        source: string,
        target: string,
        options?: { replace?: boolean }
      ) => Promise<{ success: boolean; error?: string; reason?: string }>;
      deleteCorrection: (source: string) => Promise<{ success: boolean; error?: string }>;

      // Stats operations
      getStats: () => Promise<AggregateStats>;
      resetStats: () => Promise<{ success: boolean }>;
      /** Returns one representative UTC timestamp for each local dictation day. */
      getStreakDates: () => Promise<string[]>;

      // Optional, consent-based analytics. Properties never include audio or transcript text.
      analyticsNeedsConsent?: () => Promise<boolean>;
      analyticsGetConsent?: () => Promise<"granted" | "denied" | null>;
      analyticsSetConsent?: (granted: boolean) => Promise<{ saved?: boolean } | void>;
      analyticsTrack?: (
        event: string,
        properties?: Record<string, string | number | boolean>
      ) => Promise<{ sent: boolean; reason?: string }>;

      // Database event listeners
      onTranscriptionAdded?: (callback: (item: TranscriptionItem) => void) => (() => void) | void;
      onTranscriptionDeleted?: (callback: (payload: { id: number }) => void) => (() => void) | void;
      onTranscriptionsCleared?: (
        callback: (payload: { cleared: number }) => void
      ) => (() => void) | void;
      onTranscriptionsReloaded?: (
        callback: (items: TranscriptionItem[]) => void
      ) => (() => void) | void;

      // API key management
      submitFeedback?: (payload: FeedbackSubmitPayload) => Promise<FeedbackSubmitResult>;
      getOpenAIKey: () => Promise<string>;
      saveOpenAIKey: (key: string) => Promise<ApiKeySaveResult>;
      /** Tells the main process a key is not on disk yet, so a quit waits for it. */
      setApiKeySavesPending?: (pending: boolean) => void;
      onFlushApiKeySaves?: (callback: () => void) => () => void;
      getKeyProtection?: () => Promise<"none" | "protected" | "obfuscated" | "plain">;
      createProductionEnvFile: (key: string) => Promise<ApiKeySaveResult & { path: string }>;
      getAnthropicKey: () => Promise<string | null>;
      saveAnthropicKey: (key: string) => Promise<ApiKeySaveResult>;
      saveAllKeysToEnv: () => Promise<{ success: boolean; path: string }>;
      syncStartupPreferences: (prefs: {
        useLocalWhisper: boolean;
        localTranscriptionProvider: LocalTranscriptionProvider;
        model?: string;
        whisperServerIdleTimeoutMinutes?: number;
        parakeetServerIdleTimeoutMinutes?: number;
        llamaServerIdleTimeoutMinutes?: number;
        reasoningEnabled?: boolean;
        reasoningProvider: string;
        reasoningModel?: string;
      }) => Promise<void>;

      // Clipboard operations
      readClipboard: () => Promise<string>;
      writeClipboard: (text: string) => Promise<{ success: boolean }>;
      checkPasteTools: () => Promise<PasteToolsResult>;

      // Context capture (best-effort; returns {available:false} if unsupported)
      getActiveWindowContext: () => Promise<ActiveWindowContextResult>;
      // File identifier extraction for Smart Context (opt-in, local only)
      // `folder` is the project folder the editor's title names; only a file inside it is read.
      extractFileIdentifiers: (
        filename: string,
        options?: { folder?: string }
      ) => Promise<FileIdentifiersResult>;
      // File content extraction for LLM Context Enhancement (opt-in, local only)
      extractFileContext: (
        filename: string,
        options?: { maxChars?: number; folder?: string }
      ) => Promise<{
        blocked?: boolean;
        reason?: string;
        filename?: string;
        excerpt?: string;
        truncated?: boolean;
        originalLength?: number;
      }>;

      // Audio
      onNoAudioDetected: (callback: (event: any, data?: any) => void) => (() => void) | void;

      // Whisper operations (whisper.cpp)
      transcribeLocalWhisper: (audioBlob: Blob | ArrayBuffer, options?: any) => Promise<any>;
      transcribeFileV2: (audioBlob: Blob | ArrayBuffer, options?: any) => Promise<any>;
      cancelFileTranscription: (
        jobId?: string | null
      ) => Promise<{ success: boolean; cancelled: boolean; jobs: number }>;
      onFileTranscriptionProgress: (
        callback: (
          event: any,
          data: {
            stage: string;
            percentage: number;
            chunksTotal?: number;
            chunksCompleted?: number;
          }
        ) => void
      ) => (() => void) | void;
      checkDiarizationModelStatus: () => Promise<any>;
      downloadDiarizationModels: () => Promise<any>;
      onDiarizationDownloadProgress: (
        callback: (event: any, data: any) => void
      ) => (() => void) | void;
      checkWhisperInstallation: () => Promise<WhisperCheckResult>;
      downloadWhisperModel: (modelName: string) => Promise<WhisperModelResult>;
      onWhisperDownloadProgress: (
        callback: (event: any, data: WhisperDownloadProgressData) => void
      ) => (() => void) | void;
      checkModelStatus: (modelName: string) => Promise<WhisperModelResult>;
      listWhisperModels: () => Promise<WhisperModelsListResult>;
      deleteWhisperModel: (modelName: string) => Promise<WhisperModelDeleteResult>;
      deleteAllWhisperModels: () => Promise<{
        success: boolean;
        deleted_count?: number;
        freed_bytes?: number;
        freed_mb?: number;
        error?: string;
      }>;
      cancelWhisperDownload: () => Promise<{
        success: boolean;
        message?: string;
        error?: string;
      }>;

      // whisper-server operations (persistent local server for fast repeat transcriptions)
      whisperServerStart: (modelName: string) => Promise<any>;
      whisperServerStop: () => Promise<any>;
      whisperServerStatus: () => Promise<any>;
      whisperServerSetIdleTimeoutMinutes: (minutes: number) => Promise<any>;

      parakeetServerSetIdleTimeoutMinutes: (minutes: number) => Promise<any>;
      parakeetServerStart: (modelName: string) => Promise<ParakeetEngineStartResult>;
      parakeetServerStop: () => Promise<{ success: boolean }>;
      parakeetServerStatus: () => Promise<ParakeetEngineStatus>;
      parakeetSpeedTest: (modelName?: string) => Promise<ParakeetSpeedTestResult>;
      llamaServerSetIdleTimeoutMinutes: (minutes: number) => Promise<any>;

      // Parakeet operations (NVIDIA's model on sherpa-onnx, in a utility process)
      transcribeLocalParakeet: (
        audioBlob: ArrayBuffer,
        options?: { model?: string; language?: string }
      ) => Promise<ParakeetTranscriptionResult>;
      downloadParakeetModel: (modelName: string) => Promise<ParakeetModelResult>;
      onParakeetDownloadProgress: (
        callback: (event: any, data: ParakeetDownloadProgressData) => void
      ) => (() => void) | void;
      checkParakeetModelStatus: (modelName: string) => Promise<ParakeetModelResult>;
      listParakeetModels: () => Promise<ParakeetModelsListResult>;
      deleteParakeetModel: (modelName: string) => Promise<ParakeetModelDeleteResult>;
      deleteAllParakeetModels: () => Promise<{
        success: boolean;
        deleted_count?: number;
        freed_bytes?: number;
        freed_mb?: number;
        error?: string;
      }>;
      cancelParakeetDownload: () => Promise<{
        success: boolean;
        message?: string;
        error?: string;
      }>;

      // Read Aloud (Kokoro TTS) — engine runs in the main process, renderer plays PCM
      readAloudCheckModelStatus: (modelId?: string) => Promise<KokoroModelStatus>;
      readAloudDownloadModel: (modelId?: string) => Promise<{
        model: string;
        downloaded: boolean;
        path: string;
        success: boolean;
      }>;
      onReadAloudDownloadProgress: (
        callback: (event: any, data: KokoroDownloadProgressData) => void
      ) => (() => void) | void;
      readAloudCancelDownload: () => Promise<{
        success: boolean;
        message?: string;
        error?: string;
      }>;
      readAloudDeleteModel: (modelId?: string) => Promise<{
        model: string;
        deleted: boolean;
        freed_bytes?: number;
        freed_mb?: number;
        error?: string;
        success: boolean;
      }>;
      readAloudLoadEngine: (modelId?: string) => Promise<KokoroEngineStatus>;
      readAloudEngineStatus: () => Promise<KokoroEngineStatus>;
      readAloudSplit: (text: string) => Promise<string[]>;
      readAloudSynth: (options: {
        text: string;
        voice?: string;
        speed?: number;
        withWordTimings?: boolean;
      }) => Promise<KokoroSynthResult>;
      /**
       * Copy the foreground app's selection and push it to the overlay to speak.
       * The result describes the capture itself; the speaking happens over the
       * `readaloud-speak` event.
       */
      readAloudReadSelection: () => Promise<SelectionCaptureResult>;
      /**
       * Real main-process decision on whether `text` is confidently
       * non-English and should be blocked from synthesis. Exists so tests can
       * exercise the actual guard (dynamic `tinyld` import and all) without
       * desktop selection capture.
       */
      readAloudLanguageCheck: (text: string) => Promise<{
        block: boolean;
        language?: string;
        languageName?: string;
      }>;
      /**
       * Round-trip cost of the copy worker's line protocol. Injects no
       * keystrokes and never touches the clipboard; exists for the
       * trigger-lag timing harness.
       */
      readAloudCaptureProbe: () => Promise<{
        ok: boolean;
        rttMs: number | null;
        detail: string;
      }>;
      /**
       * Register or unregister the Read Aloud global shortcut to match the
       * renderer's saved settings. The main process refuses to register while
       * the voice model is missing, and reports that as `reason`.
       */
      readAloudSyncHotkey: (settings: { enabled: boolean; hotkey: string }) => Promise<{
        registered: boolean;
        hotkey: string;
        reason?: string;
      }>;
      /**
       * Report whether a read is currently on screen. While it is, the main
       * process holds the transient playback shortcuts
       * (Ctrl+Alt+Space / Left / Right); when it is not, nothing is bound.
       */
      readAloudSetPlaybackActive: (
        active: boolean,
        options?: {
          duckOthers?: boolean;
          hotkeys?: { toggle: string; back: string; forward: string };
        }
      ) => Promise<{
        active: boolean;
        registered: string[];
        reason?: string;
        /** Per-app ducking counters, so a test can prove the wiring without audio. */
        ducking?: {
          supported: boolean;
          ducked: boolean;
          sessions: number;
          duckRequests: number;
          restoreRequests: number;
          duckCalls: number;
          restoreCalls: number;
          repairs: number;
          lastReason: string | null;
        };
      }>;
      /**
       * Text captured from the foreground app, for the overlay to speak.
       * `source` mirrors SelectionCaptureResult: a `clipboard` read is the
       * pre-existing clipboard rather than the selection, and the overlay says
       * so instead of passing it off as what the user highlighted.
       */
      onReadAloudSpeak: (
        callback: (
          event: any,
          data: { text: string; source?: SelectionCaptureResult["source"] }
        ) => void
      ) => (() => void) | void;
      /**
       * Sent instead of `readaloud-speak` when a capture produced no text, so
       * the hotkey always answers with something the user can see.
       */
      onReadAloudNotice: (
        callback: (event: any, data: { reason: "empty-selection" | "unsupported" }) => void
      ) => (() => void) | void;
      /**
       * One press of a transient playback shortcut, forwarded from the main
       * process because the overlay is where the player lives.
       */
      onReadAloudControl: (
        callback: (event: any, data: { op: "toggle" | "back" | "forward" }) => void
      ) => (() => void) | void;
      /** True only when PRIVATETRANSCRIBE_DIAG_ENABLE_READALOUD_TEST=1 at launch. */
      readAloudTestEnabled: boolean;
      /**
       * True only when PRIVATETRANSCRIBE_DIAG_DISABLE_FIRST_CHUNK=1 at launch:
       * the first press synthesizes the whole first sentence, which is the
       * baseline the first-audio gate measures against.
       */
      readAloudFirstChunkDisabled: boolean;

      // Converse (voice loop) — one persistent `claude` process per session,
      // its reply spoken sentence by sentence through the Read Aloud engine.
      /**
       * Start a session. `mock: true` replaces the CLI with a deterministic
       * canned reply; the mode is reported back as `agentMode` so a run can
       * never be mistaken for a live one.
       */
      converseStart: (options?: {
        model?: string;
        cwd?: string;
        mock?: boolean;
        /**
         * Continue the last `claude` session recorded for this cwd instead of
         * starting a fresh conversation. The id survives an app restart; the
         * state reports it back as `resumedFrom`.
         */
        resume?: boolean;
        /**
         * Relay the harness's own permission questions to the app. The app
         * adds no rules; unanswered questions deny themselves.
         */
        permissionRelay?: boolean;
        /**
         * Also pass `--strict-mcp-config`, which makes the CLI ignore the
         * user's own project MCP servers. Off for real sessions; only a
         * hermetic test turns it on.
         */
        strictMcpConfig?: boolean;
        /** Path to a `--settings` file for the spawned CLI (tests only). */
        settingsFile?: string | null;
      }) => Promise<ConverseState>;
      /** Inject a user turn as text. The microphone path will call this too. */
      converseSendUtterance: (text: string) => Promise<{
        accepted: boolean;
        reason?: string;
        state: string;
        turnGen?: number;
        /** True when the agent was mid-turn and the utterance runs next. */
        queued?: boolean;
        agentMode?: ConverseAgentMode;
      }>;
      converseGetState: () => Promise<ConverseState>;
      converseInterrupt: (reason?: string) => Promise<{
        turnGen: number;
        from: string;
        state: string;
      }>;
      converseStop: () => Promise<ConverseState>;
      conversePermissionAutoAnswer: (
        behavior: "allow" | "deny" | null
      ) => Promise<{ armed: "allow" | "deny" | null; reason?: string }>;
      conversePermissionAnswer: (
        id: number,
        behavior: "allow" | "deny"
      ) => Promise<{ answered: boolean; reason?: string }>;
      onConversePermissionRequest: (
        callback: (
          event: any,
          data: {
            id: number;
            tool_name: string;
            input: unknown;
            at: number;
            deadline?: number;
            timeoutMs?: number;
          }
        ) => void
      ) => (() => void) | void;
      onConverseSentence: (
        callback: (event: any, data: { gen: number; index: number; text: string }) => void
      ) => (() => void) | void;
      onConverseTurnEnd: (
        callback: (event: any, data: { gen: number; total: number }) => void
      ) => (() => void) | void;
      onConverseInterrupt: (
        callback: (event: any, data: { gen: number; reason: string }) => void
      ) => (() => void) | void;
      converseReportPlayerState: (state: ConversePlayerReport) => void;

      // Local AI model management
      modelGetAll: () => Promise<any[]>;
      modelCheck: (modelId: string) => Promise<boolean>;
      modelDownload: (modelId: string) => Promise<void>;
      modelDelete: (
        modelId: string
      ) => Promise<{ success: boolean; freed_mb?: number; error?: string }>;
      modelDeleteAll: () => Promise<{ success: boolean; error?: string; code?: string }>;
      modelCheckRuntime: () => Promise<boolean>;
      modelCancelDownload: (modelId: string) => Promise<{ success: boolean; error?: string }>;
      onModelDownloadProgress: (callback: (event: any, data: any) => void) => (() => void) | void;

      // Local reasoning
      agentModeRewriteStatus?: (refresh?: boolean) => Promise<{
        available: boolean;
        bin: string | null;
        reason?: "not-found" | "diagnostic-flag";
      }>;
      enhanceWithClaudeCode?: (
        text: string,
        systemPrompt: string
      ) => Promise<{ ok: boolean; text?: string; reason?: string; message?: string }>;
      processLocalReasoning: (
        text: string,
        modelId: string,
        agentName: string | null,
        config: any
      ) => Promise<{ success: boolean; text?: string; error?: string }>;
      cancelLocalReasoning?: () => Promise<{ success: boolean; cancelled: boolean }>;
      checkLocalReasoningAvailable: () => Promise<boolean>;

      // Anthropic reasoning
      processAnthropicReasoning: (
        text: string,
        modelId: string,
        agentName: string | null,
        config: any
      ) => Promise<{ success: boolean; text?: string; error?: string }>;

      // Window control operations
      windowMinimize: () => Promise<void>;
      windowMaximize: () => Promise<void>;
      windowClose: () => Promise<void>;
      windowIsMaximized: () => Promise<boolean>;
      getPlatform: () => string;
      startWindowDrag: () => Promise<void>;
      stopWindowDrag: () => Promise<void>;
      setMainWindowInteractivity: (interactive: boolean) => Promise<void>;
      setMainWindowInteractiveRegions?: (
        source: string,
        regions: Array<{ x: number; y: number; width: number; height: number }>
      ) => Promise<{ success: boolean }>;
      /** GNOME Wayland only: the overlay window is cut to what it draws (#240). */
      overlayIsShaped?: boolean;
      setOverlayDrawnRegions: (
        regions: Array<{ x: number; y: number; width: number; height: number }>
      ) => Promise<{ success: boolean }>;
      refreshMainWindowInteractivity: () => Promise<void>;

      // App management
      appQuit: () => Promise<void>;
      cleanupApp: () => Promise<{ success: boolean; message: string }>;

      // Update operations
      checkForUpdates: () => Promise<UpdateCheckResult>;
      downloadUpdate: () => Promise<UpdateResult>;
      installUpdate: () => Promise<UpdateResult>;
      getAppVersion: () => Promise<AppVersionResult>;
      /** False for copies built from source, which never check for updates or send analytics. */
      isOfficialBuild?: () => Promise<boolean>;
      getUpdateStatus: () => Promise<UpdateStatusResult>;
      getUpdateInfo: () => Promise<UpdateInfoResult | null>;

      // Update event listeners
      onUpdateAvailable: (callback: (event: any, info: any) => void) => (() => void) | void;
      onUpdateNotAvailable: (callback: (event: any, info: any) => void) => (() => void) | void;
      onUpdateDownloaded: (callback: (event: any, info: any) => void) => (() => void) | void;
      onUpdateDownloadProgress: (
        callback: (event: any, progressObj: any) => void
      ) => (() => void) | void;
      onUpdateError: (callback: (event: any, error: any) => void) => (() => void) | void;

      // External URL operations
      openExternal: (url: string) => Promise<{ success: boolean; error?: string } | void>;

      // Hotkey management
      updateHotkey: (key: string) => Promise<{ success: boolean; message: string }>;
      setHotkeyListeningMode?: (
        enabled: boolean,
        newHotkey?: string | null
      ) => Promise<{ success: boolean }>;
      getHotkeyModeInfo?: () => Promise<{
        isUsingGnome: boolean;
        gnomeHold?: GnomeHoldState;
      }>;

      // Voice-call mute - holds a voice app's push-to-mute key while dictating
      voiceMuteStart?: (options: {
        key: string;
      }) => Promise<{ muted: boolean; reason?: string; apps?: VoiceCallApp[] }>;
      voiceMuteStop?: () => Promise<{ released: boolean }>;
      voiceMuteSetEnabled?: (enabled: boolean) => Promise<{ ok: boolean }>;
      voiceMuteStatus?: () => Promise<{
        supported: boolean;
        activeApps: VoiceCallApp[];
        muted: boolean;
      }>;
      voiceMuteTest?: (options: {
        key: string;
        holdMs?: number;
      }) => Promise<{ ok: boolean; reason?: string }>;

      // Call transcripts (experimental feature, Windows only)
      callGetState?: () => Promise<CallState>;
      callListApps?: () => Promise<CallApp[]>;
      callPlan?: (options: {
        language: string;
        spokenLanguages: string[];
        dictationModel: string | null;
      }) => Promise<CallPlan>;
      callStart?: (options: {
        app: number;
        language: string;
        spokenLanguages: string[];
        dictationModel: string | null;
      }) => Promise<CallStartResult>;
      callStop?: () => Promise<void>;
      /** The pid of the app to start with, once per click on the offer. */
      callTakeStartRequest?: () => Promise<number | null>;
      callSetOffers?: (enabled: boolean) => Promise<void>;
      callList?: (query?: string) => Promise<CallListItem[]>;
      callGet?: (id: number) => Promise<CallDetail | null>;
      callDelete?: (id: number) => Promise<boolean>;
      callDeleteSound?: (id: number) => Promise<boolean>;
      callFinishText?: (
        id: number,
        options: { spokenLanguages: string[] }
      ) => Promise<{ ok: true } | { ok: false; code: "busy" | "model-missing" }>;
      callNameSpeakers?: (
        id: number,
        options: { count?: number; spokenLanguages: string[] }
      ) => Promise<CallNamingResult>;
      callCancelNaming?: () => Promise<void>;
      callRenameSpeaker?: (id: number, speaker: number, name: string) => Promise<SavedCall | null>;
      onCallState?: (callback: (state: CallState) => void) => () => void;
      onCallLevels?: (callback: (levels: { you: number; them: number }) => void) => () => void;
      onCallLine?: (callback: (line: CallLine) => void) => () => void;
      onCallsChanged?: (callback: () => void) => () => void;
      sendCallMicChunk: (chunk: ArrayBuffer) => void;
      reportCallMicProblem: (code: string) => void;

      // Globe key listener for hotkey capture (macOS only)
      onGlobeKeyPressed?: (callback: () => void) => () => void;

      // Hotkey registration events
      onHotkeyFallbackUsed?: (
        callback: (data: { original: string; fallback: string; message: string }) => void
      ) => () => void;
      onHotkeyRegistrationFailed?: (
        callback: (data: { hotkey: string; error: string; suggestions: string[] }) => void
      ) => () => void;

      // Gemini API key management
      getGeminiKey: () => Promise<string | null>;
      saveGeminiKey: (key: string) => Promise<ApiKeySaveResult>;

      // Groq API key management
      getGroqKey: () => Promise<string | null>;
      saveGroqKey: (key: string) => Promise<ApiKeySaveResult>;

      // Custom endpoint API keys
      getCustomTranscriptionKey?: () => Promise<string | null>;
      saveCustomTranscriptionKey?: (key: string) => Promise<ApiKeySaveResult>;
      getCustomReasoningKey?: () => Promise<string | null>;
      saveCustomReasoningKey?: (key: string) => Promise<ApiKeySaveResult>;

      // Dictation key persistence (file-based for reliable startup)
      getDictationKey?: () => Promise<string | null>;
      saveDictationKey?: (key: string) => Promise<void>;

      // Debug logging
      getLogLevel?: () => Promise<string>;
      log?: (entry: {
        level: string;
        message: string;
        meta?: any;
        scope?: string;
        source?: string;
      }) => Promise<void>;
      getRuntimeVersions?: () => {
        electron?: string;
        chrome?: string;
        node?: string;
      };
      getDebugState: () => Promise<{
        enabled: boolean;
        logPath: string | null;
        logLevel: string;
      }>;
      setDebugLogging: (enabled: boolean) => Promise<{
        success: boolean;
        enabled?: boolean;
        logPath?: string | null;
        error?: string;
      }>;
      openLogsFolder: () => Promise<{ success: boolean; error?: string }>;

      // FFmpeg availability
      checkFFmpegAvailability: () => Promise<FFmpegAvailabilityResult>;
      getAudioDiagnostics: () => Promise<AudioDiagnosticsResult>;

      // System settings helpers
      openMicrophoneSettings?: () => Promise<{ success: boolean; error?: string }>;
      /** The in-app microphone consent the main process enforces. */
      getMicrophoneAccess?: () => Promise<MicrophoneAccessState>;
      /** Record the user's Allow. Accepted from the control panel only. */
      allowMicrophone?: () => Promise<MicrophoneAccessState & { error?: string }>;
      openSoundInputSettings?: () => Promise<{ success: boolean; error?: string }>;
      openAccessibilitySettings?: () => Promise<{ success: boolean; error?: string }>;
      openWhisperModelsFolder?: () => Promise<{ success: boolean; error?: string }>;
      openUninstallLocation?: () => Promise<{ success: boolean; error?: string }>;

      // Windows Push-to-Talk notifications
      notifyActivationModeChanged?: (mode: "tap" | "push" | "tapHold") => void;
      gnomeHoldAskAgain?: (options?: { ifDeferred?: boolean }) => Promise<GnomeHoldState>;
      /** Opens GNOME's Remote Desktop window so the app may paste. */
      gnomePasteAllow?: () => Promise<GnomePasteState | null>;
      gnomeKeyOwner?: (accelerator: string) => Promise<string | null>;
      notifyHotkeyChanged?: (hotkey: string) => void;
      notifyTranscriptionSettingsChanged?: (settings: TranscriptionSettingsBroadcast) => void;
      onTranscriptionSettingsChanged?: (
        callback: (settings: TranscriptionSettingsBroadcast) => void
      ) => (() => void) | void;

      // Auto-start at login
      getAutoStartEnabled?: () => Promise<boolean>;
      setAutoStartEnabled?: (
        enabled: boolean
      ) => Promise<{ success: boolean; enabled?: boolean; error?: string }>;
      getAutoStartLaunchMode?: () => Promise<"tray" | "minimized" | "window">;
      getAutoStartLaunchLimits?: () => Promise<{ minimizedOpensWindow: boolean }>;
      setAutoStartLaunchMode?: (mode: "tray" | "minimized" | "window") => Promise<{
        success: boolean;
        launchMode?: "tray" | "minimized" | "window";
        error?: string;
      }>;

      // Hardware detection
      detectHardware?: () => Promise<{
        success: boolean;
        detection?: HardwareDetectionResult;
        error?: string;
      }>;
      clearHardwareCache?: () => Promise<{ success: boolean }>;

      // Benchmark (transcription speed test)
      benchmarkRun?: (options: {
        provider: "whisper" | "nvidia";
        model?: string;
      }) => Promise<{ success: boolean; result?: BenchmarkResult; error?: string }>;
      benchmarkGetLatest?: (
        provider?: string
      ) => Promise<{ success: boolean; result?: BenchmarkResult | null; error?: string }>;
      benchmarkRunComparison?: (options?: { cpuModel?: string; gpuModel?: string }) => Promise<{
        success: boolean;
        result?: ComparisonBenchmarkResult;
        error?: string;
      }>;
      benchmarkGetLatestComparison?: () => Promise<{
        success: boolean;
        result?: ComparisonBenchmarkResult | null;
        error?: string;
      }>;

      // Native file-open dialog
      showOpenDialog?: (options?: {
        title?: string;
        defaultPath?: string;
        properties?: Array<"openFile" | "openDirectory" | "multiSelections">;
        filters?: Array<{ name: string; extensions: string[] }>;
      }) => Promise<{ canceled: boolean; filePaths: string[] }>;

      // Action Engine (beta feature)
      actionEngineList?: () => Promise<{
        success: boolean;
        actions?: import("./actionEngine").Action[];
        error?: string;
      }>;
      actionEngineCreate?: (payload: import("./actionEngine").ActionCreatePayload) => Promise<{
        success: boolean;
        action?: import("./actionEngine").Action;
        error?: string;
      }>;
      actionEngineUpdate?: (
        id: string,
        patch: import("./actionEngine").ActionUpdatePayload
      ) => Promise<{
        success: boolean;
        action?: import("./actionEngine").Action;
        error?: string;
      }>;
      actionEngineDelete?: (id: string) => Promise<{ success: boolean; error?: string }>;
      actionEngineToggle?: (
        id: string,
        enabled: boolean
      ) => Promise<{
        success: boolean;
        action?: import("./actionEngine").Action;
        error?: string;
      }>;
      actionEngineExecute?: (
        id: string,
        runOptions?: { triggeredBy?: "manual" | "transcript"; triggerText?: string | null }
      ) => Promise<import("./actionEngine").ActionExecuteResult>;
      actionEngineMatch?: (transcript: string) => Promise<{
        success: boolean;
        matches?: import("./actionEngine").ActionMatchResult[];
        error?: string;
      }>;
      onActionEngineDictationMode?: (
        callback: (event: unknown, mode: string) => void
      ) => () => void;
      // Action run history
      actionEngineRunsList?: (limit?: number) => Promise<{
        success: boolean;
        runs?: import("./actionEngine").ActionRun[];
        error?: string;
      }>;
      actionEngineRunsClear?: () => Promise<{ success: boolean; error?: string }>;
      /** Delete oldest runs so that at most maxRuns records remain. 0 = unlimited (no-op). */
      actionEngineRunsPrune?: (
        maxRuns: number
      ) => Promise<{ success: boolean; pruned?: number; error?: string }>;
      /** Returns a sorted list of installed apps for the "Open application" action picker. */
      actionEngineListApps?: () => Promise<{
        success: boolean;
        apps?: Array<{ name: string; path: string }>;
        error?: string;
      }>;

      // CUDA binary download
      getCudaBinaryStatus?: () => Promise<{
        installed: boolean;
        path: string | null;
        platform: string;
        supported: boolean;
        version: string | null;
        upToDate: boolean;
        expectedVersion: string;
        forceCpu: boolean;
        engineStatus?: {
          desiredMode?: "cpu" | "gpu";
          effectiveEngine?: "cuda" | "cpu" | "unknown" | "stopped";
          fallback?: {
            active?: boolean;
            reason?: string | null;
            since?: number | null;
            failureCount?: number;
            nextRetryAt?: number | null;
            diagnostic?: unknown;
          };
          transition?: "starting" | "transcribing" | "idle" | "stopped";
          activeTranscriptions?: number;
          stoppedDueToIdle?: boolean;
        } | null;
        cudaAutoUpdateFailed?: boolean;
      }>;
      /**
       * Newest engine on the update CDN; null when offline/unknown. Installs stay
       * pinned to expectedVersion. Goes online, so only the GPU engine card asks.
       */
      getLatestCudaVersion?: () => Promise<string | null>;
      downloadCudaBinary?: () => Promise<{ success: boolean; error?: string }>;
      cancelCudaBinaryDownload?: () => Promise<{ success: boolean }>;
      setWhisperForceCpu?: (value: boolean) => Promise<{ success: boolean; error?: string }>;
      /** Skip the CUDA retry backoff so the next start tries the graphics card. */
      retryWhisperCuda?: () => Promise<{ success: boolean; armed?: boolean; error?: string }>;
      /** `0` means auto. Resolved value comes back so the UI can show it. */
      setWhisperThreads?: (
        value: number
      ) => Promise<{ success: boolean; resolved?: number; error?: string }>;
      getCpuThreadInfo?: () => Promise<{
        success: boolean;
        physicalCores: number;
        logicalCores: number;
        autoThreads: number;
        maxAutoThreads: number;
      }>;
      /** Fired when the GPU→CPU transcription fallback engages (active: true) or recovers. */
      onWhisperEngineFallbackChanged?: (
        callback: (
          event: unknown,
          data: {
            active?: boolean;
            recovered?: boolean;
            /** The GPU engine started but found no usable graphics card. */
            gpuEngineOnCpu?: boolean;
            reason?: string;
            kind?: string;
            message?: string;
            failureCount?: number;
            nextRetryAt?: number | null;
          }
        ) => void
      ) => () => void;
      onCudaBinaryDownloadProgress?: (
        callback: (
          event: unknown,
          data: {
            progress?: number;
            percent?: number;
            phase?: string;
            downloadedBytes?: number;
            bytesDownloaded?: number;
            totalBytes?: number;
            /** Set on the last event of a failed download (phase "failed"). */
            error?: string | null;
          }
        ) => void
      ) => () => void;
    };

    api?: {
      sendDebugLog: (message: string) => void;
    };
  }
}

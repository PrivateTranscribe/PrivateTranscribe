const { ipcMain, app, shell, dialog, BrowserWindow } = require("electron");
const path = require("path");
const fs = require("fs");
const http = require("http");
const https = require("https");
const { execFile } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);
const { requestAppReset, relaunchOptions } = require("./appReset");
const debugLogger = require("./debugLogger");
const microphoneAccess = require("./microphoneAccess");
const { isOfficialBuild } = require("./officialBuild");
const { getSystemPrompt } = require("./prompts");
const { buildAnthropicRequestBody, readAnthropicText } = require("./anthropicReasoning");
const GnomeShortcutManager = require("./gnomeShortcut");
const {
  findGnomeKeyOwner,
  getGnomeShortcutRegistry,
  readGnomeKeyOwners,
  usesGnomeShortcuts,
} = require("./gnomeShortcutRegistry");
const HardwareDetector = require("./hardwareDetector");
const { writePrivateFile } = require("./privateFile");
const ReadAloudHotkey = require("./readAloudHotkey");
const { createRepeatGuard } = require("./keyRepeatGuard");
const AgentModeHotkey = require("./agentModeHotkey");
const { AgentPromptRewriter } = require("./agentPromptRewriter");
const ReadAloudPlaybackKeys = require("./readAloudPlaybackKeys");
const ReadAloudDucking = require("./readAloudDucking");
const { buildExcludedPids } = require("./readAloudDucking");
const { checkReadAloudLanguage } = require("./readAloudLanguageGuard");
const { ConverseSession } = require("./converseSession");
const { checkFolderTrust, trustFolder, forgetFolder } = require("./converseAgent");
const { resolveConverseStartOptions, assertConverseTestHooks } = require("./converseStartGuard");
const audioDuckingManager = require("./audioDuckingManager");
const mediaController = require("./mediaController");
const micWatcher = require("./micWatcher");
const voiceMuter = require("./voiceMuter");
const { createVoiceMuteDictation } = require("./voiceMuteDictation");
const { formatTranscript } = require("./transcriptFormatter");
const { describeFileTranscriptionError } = require("./fileTranscriptionError");
const { isCancelledError, WHISPER_BUSY_WITH_FILE } = require("./whisperServer");
const { createOpenDialogFolderMemory } = require("./openDialogFolderMemory");
const {
  MAX_AUTO_THREADS,
  getPhysicalCoreCount,
  logicalCoreCount,
  resolveWhisperThreads,
} = require("./cpuThreads");
const {
  DEFAULT_AUTO_START_LAUNCH_MODE,
  normalizeAutoStartLaunchMode,
  buildAutoStartLaunchOptions,
  buildAutoStartSetOptions,
  canRegisterAutoStart,
  canStartMinimized,
  resolveAutoStartEnabled,
} = require("./autoStartLoginItemSettings");
const {
  readAutoStartRegistryState,
  registryAutoStartEnabled,
} = require("./windowsAutoStartRegistry");
const linuxAutoStart = require("./linuxAutoStart");

// Shared with the window navigation guard so the two openExternal paths cannot
// drift apart. See navigationGuard.js for the protocol allowlist rationale.
const { isAllowedExternalUrl } = require("./navigationGuard");

function createIpcRequestTimeout(timeoutMs) {
  const durationMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : undefined;
  if (!durationMs) {
    return { signal: undefined, clear: () => {}, didExpire: () => false, durationMs: null };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), durationMs);
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
    didExpire: () => controller.signal.aborted,
    durationMs,
  };
}

function truncateReasoningError(error) {
  const message = error instanceof Error ? error.message : String(error || "Unknown error");
  return message.length > 500 ? `${message.slice(0, 500)}...` : message;
}

/**
 * Returns true if the filename looks like a safe GGUF model file name.
 * Rejects paths that contain directory separators or traversal sequences.
 */
function isSafeModelFilename(filename) {
  if (typeof filename !== "string" || filename.length === 0) return false;
  // Allow only: word characters, hyphens, dots, and spaces - no slashes or null bytes.
  if (!/^[\w\-. ]+$/.test(filename)) return false;
  // Reject any path traversal attempt.
  if (filename.includes("..")) return false;
  return true;
}

function safeSend(sender, channel, payload) {
  if (!sender || sender.isDestroyed()) return;
  sender.send(channel, payload);
}

function postJson(urlString, payload, headers = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlString);
    } catch {
      reject(new Error("Feedback endpoint is not a valid URL."));
      return;
    }

    if (!["https:", "http:"].includes(parsed.protocol)) {
      reject(new Error("Feedback endpoint must use HTTPS or HTTP."));
      return;
    }

    const body = JSON.stringify(payload);
    const client = parsed.protocol === "https:" ? https : http;
    const request = client.request(
      parsed,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          ...headers,
        },
        timeout: 15000,
      },
      (response) => {
        let responseBody = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          responseBody += chunk;
        });
        response.on("end", () => {
          if (response.statusCode && response.statusCode >= 200 && response.statusCode < 300) {
            resolve({ statusCode: response.statusCode, body: responseBody });
            return;
          }
          reject(new Error(`Feedback endpoint returned ${response.statusCode || "unknown"}.`));
        });
      }
    );

    request.on("timeout", () => {
      request.destroy(new Error("Feedback request timed out."));
    });
    request.on("error", reject);
    request.write(body);
    request.end();
  });
}

function sanitizeFeedbackAttachments(rawAttachments) {
  if (!Array.isArray(rawAttachments)) return [];

  const allowedTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
  return rawAttachments
    .slice(0, 3)
    .map((attachment) => {
      const value = attachment && typeof attachment === "object" ? attachment : {};
      const name = typeof value.name === "string" ? value.name.trim().slice(0, 120) : "screenshot";
      const type = typeof value.type === "string" ? value.type.trim() : "";
      const dataUrl = typeof value.dataUrl === "string" ? value.dataUrl : "";
      const size = Number.isFinite(value.size) ? Number(value.size) : 0;

      if (!allowedTypes.has(type) || !dataUrl.startsWith(`data:${type};base64,`)) {
        return null;
      }
      if (size <= 0 || size > 5 * 1024 * 1024) {
        return null;
      }
      return { name: name || "screenshot", type, size, dataUrl };
    })
    .filter(Boolean);
}

function buildFeedbackPayload(rawPayload) {
  const payload = rawPayload && typeof rawPayload === "object" ? rawPayload : {};
  const message = typeof payload.message === "string" ? payload.message.trim() : "";

  if (message.length < 5) {
    throw new Error("Please write a little more feedback before sending.");
  }

  if (message.length > 5000) {
    throw new Error("Feedback is too long. Please keep it under 5000 characters.");
  }

  const analyticsManager = require("./analyticsManager");
  const allowedCategories = new Set(["bug", "confusing", "feature", "general"]);
  const category = allowedCategories.has(payload.category) ? payload.category : "general";

  // Hardware specs make "it doesn't work" reports reproducible (e.g. an old CPU
  // being handed a model that is too heavy). Only non-identifying machine specs
  // are included - no hostname, username, or serials. GPU is added by the caller
  // from the cached hardware detection when available.
  const os = require("os");
  let cpu = null;
  let memoryGb = null;
  try {
    const cpus = os.cpus();
    cpu = {
      model: cpus[0]?.model || "Unknown",
      threads: cpus.length,
      speedMhz: cpus[0]?.speed || 0,
    };
    memoryGb = Math.round((os.totalmem() / 1024 ** 3) * 10) / 10;
  } catch {
    // Hardware probing is best-effort; never block feedback on it.
  }

  return {
    message,
    category,
    contact: typeof payload.contact === "string" ? payload.contact.trim().slice(0, 300) : null,
    source: typeof payload.source === "string" ? payload.source.slice(0, 80) : "unknown",
    appVersion:
      typeof payload.appVersion === "string" && payload.appVersion.trim()
        ? payload.appVersion.trim().slice(0, 80)
        : app.getVersion(),
    deviceId: analyticsManager.getDeviceIdForExplicitFeedback(),
    submittedAt: new Date().toISOString(),
    attachments: sanitizeFeedbackAttachments(payload.attachments),
    systemInfo: {
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      cpu,
      memoryGb,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      isPackaged: app.isPackaged,
    },
  };
}

/**
 * Every process this app owns, for the Read Aloud duck's exclusion list.
 *
 * Our playback session belongs to Chromium's audio service, not to the main
 * process, so process.pid alone is not enough — ducking "everything else" would
 * otherwise quiet our own voice, which is the exact bug this feature exists to
 * avoid. Wrapped because getAppMetrics() can throw before the app is ready.
 */
function safeAppMetrics() {
  try {
    return app.getAppMetrics() || [];
  } catch {
    return [];
  }
}

class IPCHandlers {
  constructor(managers) {
    this.environmentManager = managers.environmentManager;
    this.databaseManager = managers.databaseManager;
    this.clipboardManager = managers.clipboardManager;
    this.whisperManager = managers.whisperManager;
    this.parakeetManager = managers.parakeetManager;
    this.kokoroManager = managers.kokoroManager || null;
    this.selectionCapture = managers.selectionCapture || null;
    this.windowManager = managers.windowManager;
    // The in-place highlight tells the overlay when the sentence is visible
    // where it lives, so the overlay can drop its own copy of it.
    this.readAloudHighlight = managers.readAloudHighlight || null;
    if (this.readAloudHighlight) {
      this.readAloudHighlight.onActiveChange = (active) => {
        const overlay = this.windowManager?.mainWindow;
        if (overlay && !overlay.isDestroyed()) {
          safeSend(overlay.webContents, "readaloud-highlight", { active: Boolean(active) });
        }
      };
    }
    this.updateManager = managers.updateManager;
    this.windowsKeyManager = managers.windowsKeyManager;
    this.actionEngineManager = managers.actionEngineManager || null;
    this.benchmarkManager = managers.benchmarkManager || null;
    this.callManager = managers.callManager || null;
    this.getCudaAutoUpdateState = managers.getCudaAutoUpdateState || null;
    this.clearCudaAutoUpdateFailure = managers.clearCudaAutoUpdateFailure || null;
    this.hardwareDetector = new HardwareDetector();
    // The Read Aloud global shortcut. Registration is driven by the renderer
    // (readaloud-sync-hotkey) because the toggle and the accelerator live in
    // localStorage, which the main process cannot read.
    // On GNOME Wayland, Electron's global keys fire only while one of the app's
    // windows has focus, so Read Aloud's keys are GNOME custom shortcuts there.
    const appShortcuts = usesGnomeShortcuts() ? getGnomeShortcutRegistry() : undefined;
    // Where a held key repeats (X11, GNOME's custom shortcuts), each key gets
    // a guard so a hold counts once (#214).
    const keyRepeatGuard = () =>
      createRepeatGuard({
        ozonePlatform: app.commandLine.getSwitchValue("ozone-platform"),
        gnomeShortcuts: usesGnomeShortcuts(),
      });
    this.readAloudHotkey = new ReadAloudHotkey(() => this.readSelectionAndSpeak(), {
      shortcuts: appShortcuts,
      repeatGuard: keyRepeatGuard(),
    });
    // Agent Mode's hold-to-talk key. Same reason the registration is renderer
    // driven: the toggle and the key live in localStorage.
    this.agentModeHoldActive = false;
    this.agentPromptRewriter = new AgentPromptRewriter();
    this.agentModeHotkey = new AgentModeHotkey({
      onHoldStart: () => {
        this.agentModeHoldActive = true;
        return Promise.resolve(this.windowManager.sendStartAgentDictation())
          .then(() => {
            // The key can be released while a hidden overlay is still loading.
            // Re-send stop after startup completes so audio cannot stay ducked.
            if (!this.agentModeHoldActive) {
              this.windowManager.sendStopAgentDictation();
            }
          })
          .catch((error) => {
            this.agentModeHoldActive = false;
            this.windowManager.sendStopAgentDictation();
            debugLogger.warn("[AgentMode] Failed to start hold dictation", {
              error: error?.message || String(error),
            });
          });
      },
      onHoldEnd: () => {
        this.agentModeHoldActive = false;
        this.windowManager.sendStopAgentDictation();
      },
    });
    // Pause and skip, held only while a read is on screen. The overlay owns
    // playback, so a press is forwarded to it rather than acted on here.
    this.readAloudPlaybackKeys = new ReadAloudPlaybackKeys((op) => this.sendReadAloudControl(op), {
      shortcuts: appShortcuts,
      createRepeatGuard: keyRepeatGuard,
    });
    // Quiet every OTHER app while a read is on screen. Deliberately NOT
    // audioDuckingManager: that one moves the master volume, which sits above
    // our own playback and would quiet the voice along with everything else.
    this.readAloudDucking = new ReadAloudDucking({
      // Evaluated at duck time, not here: the renderer and the Chromium audio
      // service that actually owns our playback session may not exist yet when
      // IPCHandlers is constructed.
      getExcludedPids: () => buildExcludedPids(process.pid, safeAppMetrics()),
    });
    try {
      this.readAloudDucking.configure({ userDataPath: app.getPath("userData") });
    } catch (error) {
      debugLogger.warn("[ReadAloudDucking] No userData path; crash repair disabled", {
        error: error?.message,
      });
    }
    // The live Converse session, created by `converse-start`. One at a time:
    // it owns a persistent `claude` child process.
    this.converseSession = null;
    // Current history limit - set from the control panel via set-history-limit
    // and saved, so it holds from the first dictation after a restart.
    this.historyLimit = parseSavedHistoryLimit(process.env.HISTORY_LIMIT) ?? 50;
    // In-flight file transcriptions, by job id, so `cancel-file-transcription`
    // can reach the http.request inside the decode loop. The page starts one at
    // a time, but keying by id means a stale Cancel from an abandoned run can
    // never stop the run that replaced it.
    this.fileTranscriptionJobs = new Map();
    this.setupHandlers();

    // Surface GPU→CPU fallback transitions to every window so the user gets
    // immediate feedback instead of a silent engine downgrade.
    if (this.whisperManager?.setEngineFallbackListener) {
      this.whisperManager.setEngineFallbackListener((payload) => {
        this.broadcastToWindows("whisper-engine-fallback-changed", payload);
      });
    }

    // The CUDA engine download can start without any window asking for it (the
    // silent startup auto-update). Broadcasting to every window instead of only
    // the requester is what keeps Settings honest: it shows the ~750 MB
    // download that is actually running rather than an "Update available"
    // button that errors when clicked.
    if (this.whisperManager?.setCudaDownloadProgressListener) {
      this.whisperManager.setCudaDownloadProgressListener((progress) => {
        this.broadcastToWindows("cuda-binary-download-progress", progress);
      });
    }

    void this.repairStrandedVolumes();
  }

  /**
   * Undo a duck that a previous run never finished.
   *
   * Kristian's report: transcription ducking sometimes never restores — an
   * error path, or the app closed mid-duck — and the master volume stays down
   * until he fixes it by hand. Both duckers now write what they changed to disk
   * before they change it; this is the other half. The master-volume repair
   * only fires when the system STILL looks ducked, so a user who already
   * dragged the slider back up does not get it yanked a second time.
   */
  async repairStrandedVolumes() {
    try {
      audioDuckingManager.configure({ userDataPath: app.getPath("userData") });
    } catch (error) {
      debugLogger.warn("[AudioDucking] No userData path; crash repair disabled", {
        error: error?.message,
      });
      return;
    }
    try {
      await audioDuckingManager.repairFromDisk();
    } catch (error) {
      debugLogger.warn("[AudioDucking] Startup repair threw", { error: error?.message });
    }
    try {
      await this.readAloudDucking.repairFromDisk();
    } catch (error) {
      debugLogger.warn("[ReadAloudDucking] Startup repair threw", { error: error?.message });
    }
  }

  _getDictionarySafe() {
    try {
      return this.databaseManager.getDictionary();
    } catch {
      return [];
    }
  }

  /** Stop every engine that holds model weights open, so a reset can delete them. */
  async releaseModelFiles() {
    this.kokoroManager?.unloadEngine?.();
    const modelManager = require("./modelManagerBridge").default;
    await Promise.allSettled([
      this.whisperManager?.stopServer?.(),
      this.parakeetManager?.stopServer?.(),
      modelManager.stopServer(),
    ]);
  }

  _syncStartupEnv(setVars, clearVars = []) {
    let changed = false;
    for (const [key, value] of Object.entries(setVars)) {
      if (process.env[key] !== value) {
        process.env[key] = value;
        changed = true;
      }
    }
    for (const key of clearVars) {
      if (process.env[key]) {
        delete process.env[key];
        changed = true;
      }
    }
    if (changed) {
      debugLogger.debug("Synced startup env vars", {
        set: Object.keys(setVars),
        cleared: clearVars.filter((k) => !process.env[k]),
      });
      this.environmentManager.saveAllKeysToEnvFile().catch((error) => {
        debugLogger.warn("Failed to persist startup env vars", { error: error.message });
      });
    }
  }

  _getAutoStartPreferencesPath() {
    return path.join(app.getPath("userData"), "auto-start-preferences.json");
  }

  _readAutoStartLaunchMode() {
    try {
      const raw = fs.readFileSync(this._getAutoStartPreferencesPath(), "utf8");
      const parsed = JSON.parse(raw);
      return normalizeAutoStartLaunchMode(parsed?.launchMode);
    } catch {
      return DEFAULT_AUTO_START_LAUNCH_MODE;
    }
  }

  _writeAutoStartLaunchMode(launchMode) {
    const normalized = normalizeAutoStartLaunchMode(launchMode);
    fs.writeFileSync(
      this._getAutoStartPreferencesPath(),
      JSON.stringify({ launchMode: normalized }, null, 2),
      "utf8"
    );
    return normalized;
  }

  _buildAutoStartSetOptions(
    enabled,
    launchMode = this._readAutoStartLaunchMode(),
    startupApproved = undefined
  ) {
    return buildAutoStartSetOptions({
      enabled,
      startupApproved,
      platform: process.platform,
      isPackaged: app.isPackaged,
      execPath: process.execPath,
      appPath: app.getAppPath(),
      launchMode,
    });
  }

  _canRegisterAutoStart() {
    return canRegisterAutoStart({
      platform: process.platform,
      isPackaged: app.isPackaged,
      appPath: app.getAppPath(),
    });
  }

  _buildAutoStartLaunchOptions(launchMode = this._readAutoStartLaunchMode()) {
    return buildAutoStartLaunchOptions({
      platform: process.platform,
      isPackaged: app.isPackaged,
      execPath: process.execPath,
      appPath: app.getAppPath(),
      launchMode,
    });
  }

  // Writes the login entry. Electron's setLoginItemSettings has no Linux support, so
  // there the app writes its own XDG autostart file (#184).
  _writeLoginItem(enabled, launchMode, startupApproved = undefined) {
    if (process.platform === "linux") {
      linuxAutoStart.setAutostartEnabled(enabled, {
        launchMode,
        command: linuxAutoStart.launchCommand({
          execPath: process.execPath,
          isPackaged: app.isPackaged,
          appPath: app.getAppPath(),
        }),
      });
      return;
    }
    app.setLoginItemSettings(this._buildAutoStartSetOptions(enabled, launchMode, startupApproved));
  }

  _getAutoStartEnabled(launchMode = this._readAutoStartLaunchMode()) {
    if (process.platform === "linux") {
      return linuxAutoStart.isAutostartEnabled();
    }

    // Report what the OS will actually do, not what Electron infers. On Windows read the
    // Run key and the StartupApproved flag directly: getLoginItemSettings reports
    // executableWillLaunchAtLogin true for an app with no Run entry at all, which pinned
    // this toggle to "on" and made auto-start impossible to switch on. Reading the registry
    // also catches an entry the user disabled in Task Manager, which launchItems misses
    // because it silently omits quoted paths — and Electron writes ours quoted.
    if (process.platform === "win32") {
      const state = readAutoStartRegistryState({ execPath: process.execPath });
      if (state) {
        return registryAutoStartEnabled(state);
      }
      // Registry unreadable — fall through rather than report a confident "off".
    }

    const loginSettings = app.getLoginItemSettings(this._buildAutoStartLaunchOptions(launchMode));
    return resolveAutoStartEnabled(loginSettings, process.platform);
  }

  setupHandlers() {
    // Window control handlers
    ipcMain.handle("window-minimize", () => {
      if (this.windowManager.controlPanelWindow) {
        this.windowManager.controlPanelWindow.minimize();
      }
    });

    ipcMain.handle("window-maximize", () => {
      if (this.windowManager.controlPanelWindow) {
        if (this.windowManager.controlPanelWindow.isMaximized()) {
          this.windowManager.controlPanelWindow.unmaximize();
        } else {
          this.windowManager.controlPanelWindow.maximize();
        }
      }
    });

    ipcMain.handle("window-close", () => {
      if (this.windowManager.controlPanelWindow) {
        this.windowManager.controlPanelWindow.close();
      }
    });

    ipcMain.handle("window-is-maximized", () => {
      if (this.windowManager.controlPanelWindow) {
        return this.windowManager.controlPanelWindow.isMaximized();
      }
      return false;
    });

    ipcMain.handle("app-quit", () => {
      app.quit();
    });

    ipcMain.handle("hide-window", () => {
      if (process.platform === "darwin") {
        this.windowManager.hideDictationPanel();
        if (app.dock) app.dock.show();
      } else {
        this.windowManager.hideDictationPanel();
      }
    });

    ipcMain.handle("show-dictation-panel", async () => {
      // Explicitly bringing the overlay back also clears any snooze/off state.
      this.windowManager.setOverlayMode("shown");
      await this.windowManager.showDictationPanel();
    });

    ipcMain.handle("get-overlay-state", () => {
      return this.windowManager.getOverlayState();
    });

    ipcMain.handle("set-overlay-mode", (_event, mode) => {
      // Only the persistent modes are settable directly; snoozing goes
      // through "snooze-overlay" so a duration is always supplied.
      const nextMode = mode === "off" ? "off" : "shown";
      return this.windowManager.setOverlayMode(nextMode);
    });

    ipcMain.handle("snooze-overlay", (_event, durationMs) => {
      return this.windowManager.snoozeOverlay(Number(durationMs));
    });

    ipcMain.handle("migrate-legacy-overlay-disabled", (_event, disabled) => {
      return { migrated: this.windowManager.migrateLegacyOverlayDisabled(Boolean(disabled)) };
    });

    ipcMain.handle("set-overlay-snap-to-taskbar", (_event, enabled) => {
      this.windowManager.setOverlaySnapToTaskbar(Boolean(enabled));
      return { success: true, enabled: this.windowManager.isOverlaySnapToTaskbarEnabled() };
    });

    ipcMain.handle("get-overlay-snap-to-taskbar", () => {
      return { enabled: this.windowManager.isOverlaySnapToTaskbarEnabled() };
    });

    ipcMain.on("overlay-recording", (event, active) => {
      if (event.sender === this.windowManager.mainWindow?.webContents) {
        this.windowManager.setOverlayRecording(active === true);
      }
    });

    ipcMain.handle("notify-dictation-completed", () => {
      // When overlay is disabled, destroy the hidden window after dictation
      // to eliminate DWM lag while gaming.
      if (this.windowManager.isOverlayDisabled()) {
        this.windowManager.hideDictationPanel();
      }
      return { success: true };
    });

    ipcMain.handle("dictation-overlay-ready", (event) => {
      if (event.sender === this.windowManager.mainWindow?.webContents) {
        this.windowManager.markMainWindowRendererReady();
      }
      return { success: true };
    });

    ipcMain.handle("open-control-panel", async (_event, destination) => {
      await this.windowManager.openControlPanel(destination);
      return { success: true };
    });

    ipcMain.handle("is-control-panel-shown", () => this.windowManager.isControlPanelShown());

    ipcMain.handle("set-main-window-interactivity", (event, shouldCapture) => {
      this.windowManager.setMainWindowInteractivity(Boolean(shouldCapture));
      return { success: true };
    });

    ipcMain.handle("set-main-window-interactive-regions", (event, source, regions) => {
      if (event.sender !== this.windowManager.mainWindow?.webContents) {
        return { success: false };
      }
      return this.windowManager.setMainWindowInteractiveRegions(source, regions);
    });

    ipcMain.handle("set-overlay-drawn-regions", (event, regions) => {
      if (event.sender !== this.windowManager.mainWindow?.webContents) {
        return { success: false };
      }
      return this.windowManager.setOverlayDrawnRegions(regions);
    });

    ipcMain.handle("refresh-main-window-interactivity", () => {
      this.windowManager.refreshMainWindowInteractivity("renderer");
      return { success: true };
    });

    ipcMain.handle("resize-main-window", (_event, _sizeKey) => {
      // No-op: window now uses a fixed transparent container; see windowManager.resizeMainWindow.
      return { success: true };
    });

    // Environment handlers
    ipcMain.handle("get-openai-key", async (event) => {
      return this.environmentManager.getOpenAIKey();
    });

    ipcMain.handle("save-openai-key", async (event, key) => {
      return this.environmentManager.saveOpenAIKey(key);
    });

    ipcMain.handle("get-key-protection", async () => {
      return this.environmentManager.getKeyProtection();
    });

    ipcMain.handle("create-production-env-file", async (event, apiKey) => {
      return this.environmentManager.createProductionEnvFile(apiKey);
    });

    ipcMain.handle("set-history-limit", async (event, limit) => {
      const parsed = parseInt(limit, 10);
      // Clamp to [0, 100 000]: 0 = disabled (no history), upper bound prevents runaway values.
      this.historyLimit = isNaN(parsed) || parsed < 0 ? 50 : Math.min(parsed, 100_000);
      this._syncStartupEnv({ HISTORY_LIMIT: String(this.historyLimit) });
      try {
        const result = this.databaseManager.trimTranscriptions(this.historyLimit);
        return { success: true, ...result };
      } catch (error) {
        debugLogger.error("Failed to enforce history limit:", error.message);
        return { success: false, error: error.message };
      }
    });

    // The saved limit, or null before one was ever set. A window that lost its
    // own settings takes this instead of trimming history to its default.
    ipcMain.handle("get-history-limit", async () => {
      return parseSavedHistoryLimit(process.env.HISTORY_LIMIT);
    });

    ipcMain.handle("db-save-transcription", async (event, text, durationSeconds, options = {}) => {
      // If historyLimit is 0, the user has opted out of history - don't write to DB
      if (this.historyLimit === 0) {
        return { success: true, skipped: true };
      }
      try {
        // The retention limit is enforced in the same commit as the save, so
        // a transcript beyond the limit is never on disk on its own. A trim
        // that fails is non-fatal: the save itself stands.
        const result = this.databaseManager.saveTranscription(text, durationSeconds, {
          ...options,
          trimTo: this.historyLimit,
        });
        if (result?.trimFailed) {
          debugLogger.error("Failed to trim transcriptions after save");
        }
        if (result?.success && result?.transcription) {
          setImmediate(() => {
            this.broadcastToWindows("transcription-added", result.transcription);
          });
        }
        return result;
      } catch (err) {
        debugLogger.error("[IPC:db-save-transcription] error:", err.message);
        return { success: false, error: err.message };
      }
    });

    // A damaged history file found at startup was moved aside; the control
    // panel asks for this when it opens and shows it until dismissed.
    ipcMain.handle("db-get-recovery-notice", async () => {
      return this.databaseManager.getRecoveryNotice?.() ?? null;
    });

    ipcMain.handle("db-dismiss-recovery-notice", async () => {
      return this.databaseManager.dismissRecoveryNotice?.() ?? { success: true };
    });

    ipcMain.handle("db-record-transcription-activity", async (event, text, durationSeconds) => {
      try {
        return this.databaseManager.recordTranscriptionActivity(text, durationSeconds);
      } catch (err) {
        debugLogger.error("[IPC:db-record-transcription-activity] error:", err.message);
        return { success: false, error: err.message };
      }
    });

    ipcMain.handle("db-get-transcriptions", async (event, limit = 50) => {
      const safeLimit = Math.max(1, Math.min(parseInt(limit, 10) || 50, 10_000));
      try {
        return this.databaseManager.getTranscriptions(safeLimit);
      } catch (err) {
        debugLogger.error("[IPC:db-get-transcriptions] error:", err.message);
        // The list itself, as on success: the history store keeps what comes back.
        return [];
      }
    });

    ipcMain.handle("db-clear-transcriptions", async (event) => {
      try {
        const result = this.databaseManager.clearTranscriptions();
        if (result?.success) {
          setImmediate(() => {
            this.broadcastToWindows("transcriptions-cleared", {
              cleared: result.cleared,
            });
          });
        }
        return result;
      } catch (err) {
        debugLogger.error("[IPC:db-clear-transcriptions] error:", err.message);
        return { success: false, error: err.message };
      }
    });

    ipcMain.handle("db-delete-transcription", async (event, id) => {
      try {
        const result = this.databaseManager.deleteTranscription(id);
        if (result?.success) {
          setImmediate(() => {
            this.broadcastToWindows("transcription-deleted", { id });
          });
        }
        return result;
      } catch (err) {
        debugLogger.error("[IPC:db-delete-transcription] error:", err.message);
        return { success: false, error: err.message };
      }
    });

    ipcMain.handle("db-trim-transcriptions", async (event, limit) => {
      const safeLimit = Math.max(0, Math.min(parseInt(limit, 10) || 0, 100_000));
      try {
        const result = this.databaseManager.trimTranscriptions(safeLimit);
        if (result?.success) {
          setImmediate(() => {
            this.broadcastToWindows("transcriptions-cleared", {
              cleared: result.trimmed ?? result.cleared ?? 0,
            });
          });
        }
        return result;
      } catch (err) {
        debugLogger.error("[IPC:db-trim-transcriptions] error:", err.message);
        return { success: false, error: err.message };
      }
    });

    // Dictionary handlers
    ipcMain.handle("db-get-dictionary", async () => {
      try {
        return this.databaseManager.getDictionary();
      } catch (err) {
        debugLogger.error("[IPC:db-get-dictionary] error:", err.message);
        return { success: true, data: [] };
      }
    });

    ipcMain.handle("db-set-dictionary", async (event, words) => {
      try {
        if (!Array.isArray(words)) {
          throw new Error("words must be an array");
        }
        if (words.length > 10_000) {
          throw new Error("Dictionary too large: maximum 10,000 entries allowed");
        }
        // Coerce all entries to trimmed strings and drop empties.
        // This prevents non-string values from reaching the database layer.
        const sanitized = words
          .filter((w) => typeof w === "string")
          .map((w) => w.trim().substring(0, 200))
          .filter(Boolean);
        return this.databaseManager.setDictionary(sanitized);
      } catch (err) {
        debugLogger.error("[IPC:db-set-dictionary] error:", err.message);
        return { success: false, error: err.message };
      }
    });

    // Correction memory (local, privacy-first)
    ipcMain.handle("db-get-correction-memory", async (event, limit = 500) => {
      try {
        return this.databaseManager.getCorrectionMemory(limit);
      } catch (err) {
        debugLogger.error("[IPC:db-get-correction-memory] error:", err.message);
        return [];
      }
    });

    ipcMain.handle("db-confirm-correction", async (event, source, target, options) => {
      try {
        return this.databaseManager.confirmCorrection(source, target, {
          replace: options?.replace === true,
        });
      } catch (err) {
        debugLogger.error("[IPC:db-confirm-correction] error:", err.message);
        return { success: false, error: err.message };
      }
    });

    ipcMain.handle("db-delete-correction", async (event, source) => {
      try {
        return this.databaseManager.deleteCorrection(source);
      } catch (err) {
        debugLogger.error("[IPC:db-delete-correction] error:", err.message);
        return { success: false, error: err.message };
      }
    });

    // Stats handlers
    ipcMain.handle("db-get-stats", async () => {
      try {
        return this.databaseManager.getStats();
      } catch (err) {
        debugLogger.error("[IPC:db-get-stats] error:", err.message);
        return null;
      }
    });

    ipcMain.handle("db-get-streak-dates", async () => {
      try {
        return this.databaseManager.getStreakDates();
      } catch (err) {
        debugLogger.error("[IPC:db-get-streak-dates] error:", err.message);
        return [];
      }
    });

    ipcMain.handle("db-reset-stats", async (event) => {
      try {
        const result = this.databaseManager.resetStats();
        if (result?.success) {
          const refreshed = this.databaseManager.getTranscriptions();
          event.sender.send("transcriptions-reloaded", refreshed);
        }
        return result;
      } catch (err) {
        debugLogger.error("[IPC:db-reset-stats] error:", err.message);
        return { success: false, error: err.message };
      }
    });

    // Clipboard handlers
    ipcMain.handle("paste-text", async (event, text, options) => {
      return this.clipboardManager.pasteText(text, options);
    });

    ipcMain.handle("read-clipboard", async (event) => {
      return this.clipboardManager.readClipboard();
    });

    ipcMain.handle("write-clipboard", async (event, text) => {
      return this.clipboardManager.writeClipboard(text);
    });

    ipcMain.handle("show-notification", async (event, title, body) => {
      const { Notification } = require("electron");
      if (Notification.isSupported()) {
        new Notification({ title: title || "PrivateTranscribe", body: body || "" }).show();
      }
    });

    ipcMain.handle("gnome-paste-allow", async () => {
      const gnomePaste = this.clipboardManager.getGnomeWaylandPaste();
      return gnomePaste ? gnomePaste.requestPermission() : null;
    });

    ipcMain.handle("check-paste-tools", async () => {
      return this.clipboardManager.checkPasteTools();
    });

    // Active app/window context (privacy-first, best-effort).
    // Runs on a worker thread so its spawnSync capture (PowerShell/UIA on
    // Windows, osascript, xdotool) never blocks the main process event loop.
    ipcMain.handle("get-active-window-context", async () => {
      const { captureActiveWindowContext } = require("./activeWindowContextRunner");
      return captureActiveWindowContext();
    });

    // File identifier extraction for Smart Context (opt-in, local only)
    ipcMain.handle("extract-file-identifiers", async (_, filename, options = {}) => {
      if (!filename || typeof filename !== "string") {
        return { blocked: true, reason: "invalid filename", identifiers: [] };
      }
      // Reject path traversal attempts before any filesystem work
      if (filename.includes("/") || filename.includes("\\") || filename.includes("..")) {
        return { blocked: true, reason: "invalid filename", identifiers: [] };
      }
      const os = require("os");
      const homeDir = os.homedir();
      const { extractFromFilePath } = require("./fileIdentifierExtractor");
      const { findEditorFile } = require("./editorFileLocator");
      const found = findEditorFile(filename, options?.folder, homeDir);
      if (!found.path) {
        return { blocked: false, identifiers: [], reason: found.reason };
      }
      return extractFromFilePath(found.path, homeDir);
    });

    // File content extraction for LLM Context Enhancement (opt-in, local only)
    ipcMain.handle("extract-file-context", async (_, filename, options = {}) => {
      if (!filename || typeof filename !== "string") {
        return { blocked: true, reason: "invalid filename" };
      }
      if (filename.includes("/") || filename.includes("\\") || filename.includes("..")) {
        return { blocked: true, reason: "invalid filename" };
      }
      const os = require("os");
      const homeDir = os.homedir();
      const { extractFileContext } = require("./fileContextExtractor");
      const { findEditorFile } = require("./editorFileLocator");
      const found = findEditorFile(filename, options?.folder, homeDir);
      if (!found.path) {
        return { blocked: false, reason: found.reason };
      }
      return extractFileContext(found.path, homeDir, undefined, options);
    });

    // Whisper handlers
    ipcMain.handle("transcribe-local-whisper", async (event, audioBlob, options = {}) => {
      debugLogger.log("transcribe-local-whisper called", {
        audioBlobType: typeof audioBlob,
        audioBlobSize: audioBlob?.byteLength || audioBlob?.length || 0,
        options,
      });

      // File uploads that reach this handler through cloud fallback carry the
      // same job id as the cloud request. Register it in the existing file-job
      // map so the page's Cancel reaches the local HTTP request too. Dictation
      // calls have no job id and keep their existing behavior.
      const jobId = typeof options.jobId === "string" && options.jobId ? options.jobId : null;
      const controller = jobId ? new AbortController() : null;
      if (controller) this.fileTranscriptionJobs.set(jobId, controller);

      try {
        const result = await this.whisperManager.transcribeLocalWhisper(audioBlob, {
          ...options,
          ...(controller ? { signal: controller.signal } : {}),
        });

        debugLogger.log("Whisper result", {
          success: result.success,
          hasText: !!result.text,
          message: result.message,
          error: result.error,
        });

        // Check if no audio was detected and send appropriate event
        if (shouldToastNoAudio(result, options)) {
          debugLogger.log("Sending no-audio-detected event to renderer");
          event.sender.send("no-audio-detected");
        }

        return result;
      } catch (error) {
        if (isCancelledError(error)) {
          debugLogger.info("Local Whisper fallback cancelled", { jobId });
          return { success: false, cancelled: true, jobId };
        }
        if (error?.code === WHISPER_BUSY_WITH_FILE) {
          debugLogger.info("Dictation refused: a file is being transcribed on another model");
          return {
            success: false,
            error: "busy_with_file",
            message: "A file is being transcribed",
          };
        }
        debugLogger.error("Local Whisper transcription error", error);
        const errorMessage = error.message || "Unknown error";

        // Return specific error types for better user feedback
        if (errorMessage.includes("FFmpeg not found")) {
          return {
            success: false,
            error: "ffmpeg_not_found",
            message: "FFmpeg is missing. Please reinstall the app or install FFmpeg manually.",
          };
        }
        if (isAudioConversionFailure(errorMessage)) {
          return {
            success: false,
            error: "ffmpeg_error",
            message: "Audio conversion failed. The recording may be corrupted.",
          };
        }
        if (
          errorMessage.includes("whisper.cpp not found") ||
          errorMessage.includes("whisper-cpp")
        ) {
          return {
            success: false,
            error: "whisper_not_found",
            message: "Whisper binary is missing. Please reinstall the app.",
          };
        }
        if (
          errorMessage.includes("Audio buffer is empty") ||
          errorMessage.includes("Audio data too small")
        ) {
          return {
            success: false,
            error: "no_audio_data",
            message: "No audio detected",
          };
        }
        if (errorMessage.includes("model") && errorMessage.includes("not downloaded")) {
          return {
            success: false,
            error: "model_not_found",
            message: errorMessage,
          };
        }

        throw error;
      } finally {
        if (controller && this.fileTranscriptionJobs.get(jobId) === controller) {
          this.fileTranscriptionJobs.delete(jobId);
        }
      }
    });

    ipcMain.handle("transcribe-file-v2", async (event, audioBlob, options = {}) => {
      debugLogger.log("transcribe-file-v2 called", {
        audioBlobType: typeof audioBlob,
        audioBlobSize: audioBlob?.byteLength || audioBlob?.length || 0,
        options,
      });

      // The id the renderer will quote when it cancels. Generated here when the
      // caller did not supply one, so an older client cannot end up with a job
      // nothing can stop.
      const jobId =
        typeof options.jobId === "string" && options.jobId
          ? options.jobId
          : `file-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const controller = new AbortController();
      this.fileTranscriptionJobs.set(jobId, controller);

      try {
        const onProgress = (progress) => {
          try {
            event.sender.send("file-transcription-progress", progress);
          } catch {
            // Window may have been closed
          }
        };

        const result = await this.whisperManager.transcribeFileV2(audioBlob, {
          ...options,
          fileMode: true,
          onProgress,
          signal: controller.signal,
        });
        if (!result.success) return { ...result, jobId };

        const speakerDetectionMode =
          result.speakerDetectionMode ||
          options.speakerDetectionMode ||
          (options.speakerDetection === true ? "tiny-diarize-en" : "off");
        const formatted = formatFileTranscript(result, options, speakerDetectionMode);

        return {
          success: true,
          jobId,
          text: formatted.text || result.text,
          srt: formatted.srt,
          speakerCount: formatted.speakerCount,
          speakers: formatted.speakers,
          segments: formatted.segments,
          format: formatted.format,
          model: result.model,
          speakerDetectionActive: result.speakerDetectionActive,
          speakerDetectionMode,
          speakerLabelsError: result.speakerLabelsError || null,
          diarizationEngine: result.diarizationEngine,
          diarization: result.diarization,
          // What the engine itself heard, and what it was told to hear. The
          // page shows a notice when the two disagree; it never overrides the
          // user's choice on their behalf.
          requestedLanguage: options.language || null,
          languageDetection: result.languageDetection || null,
        };
      } catch (error) {
        // A cancel is a user decision, not a failure. Reported as its own
        // outcome so the page can go quiet instead of showing a red banner.
        if (isCancelledError(error)) {
          debugLogger.info("File transcription cancelled", { jobId });
          return { success: false, cancelled: true, jobId };
        }
        debugLogger.error("File transcription v2 error", error);
        return { success: false, jobId, error: describeFileTranscriptionError(error.message) };
      } finally {
        this.fileTranscriptionJobs.delete(jobId);
      }
    });

    ipcMain.handle("cancel-file-transcription", async (_event, jobId = null) => {
      const jobs = this.fileTranscriptionJobs;
      const targets =
        typeof jobId === "string" && jobId
          ? jobs.has(jobId)
            ? [[jobId, jobs.get(jobId)]]
            : []
          : [...jobs.entries()];

      for (const [id, controller] of targets) {
        debugLogger.info("Cancelling file transcription", { jobId: id });
        try {
          controller.abort();
        } catch (error) {
          debugLogger.warn("File transcription abort threw", { jobId: id, error: error.message });
        }
      }

      // `cancelled: false` is the honest answer when the run had already
      // finished — the renderer keeps whatever result arrived rather than
      // claiming it stopped something.
      return { success: true, cancelled: targets.length > 0, jobs: targets.length };
    });

    ipcMain.handle("check-diarization-model-status", async () => {
      try {
        return { success: true, ...this.whisperManager.getDiarizationModelStatus() };
      } catch (error) {
        return { success: false, ready: false, error: error.message };
      }
    });

    ipcMain.handle("download-diarization-models", async (event) => {
      try {
        return await this.whisperManager.downloadDiarizationModels((progress) => {
          event.sender.send("diarization-download-progress", progress);
        });
      } catch (error) {
        event.sender.send("diarization-download-progress", {
          type: "error",
          model: "sherpa-onnx-multilingual-v1",
          error: error.message,
        });
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("check-whisper-installation", async (event) => {
      return this.whisperManager.checkWhisperInstallation();
    });

    ipcMain.handle("get-audio-diagnostics", async () => {
      return this.whisperManager.getDiagnostics();
    });

    ipcMain.handle("download-whisper-model", async (event, modelName) => {
      return this.whisperManager.downloadWhisperModel(modelName, (progressData) => {
        safeSend(event.sender, "whisper-download-progress", progressData);
      });
    });

    ipcMain.handle("check-model-status", async (event, modelName) => {
      return this.whisperManager.checkModelStatus(modelName);
    });

    ipcMain.handle("list-whisper-models", async (event) => {
      return this.whisperManager.listWhisperModels();
    });

    ipcMain.handle("delete-whisper-model", async (event, modelName) => {
      return this.whisperManager.deleteWhisperModel(modelName);
    });

    ipcMain.handle("delete-all-whisper-models", async () => {
      return this.whisperManager.deleteAllWhisperModels();
    });

    ipcMain.handle("cancel-whisper-download", async (event) => {
      return this.whisperManager.cancelDownload();
    });

    // Whisper server handlers (for faster repeated transcriptions)
    ipcMain.handle("whisper-server-start", async (event, modelName) => {
      return this.whisperManager.startServer(modelName);
    });

    ipcMain.handle("whisper-server-stop", async () => {
      return this.whisperManager.stopServer();
    });

    // Read by every window, at launch and on a timer, so it stays on this PC.
    ipcMain.handle("get-cuda-binary-status", async () => {
      const cudaStatus = this.whisperManager.getCudaBinaryStatus();
      const autoUpdateState = this.getCudaAutoUpdateState ? this.getCudaAutoUpdateState() : null;

      // A window that opens mid-download missed every progress event, so hand
      // it the current state instead of letting it render "Update available".
      const downloadState = this.whisperManager.getCudaDownloadState?.() || null;

      return {
        ...cudaStatus,
        cudaAutoUpdateFailed: !!autoUpdateState?.failed,
        activeDownload: downloadState?.downloading ? downloadState.progress : null,
      };
    });

    // Newest engine published on the CDN (cached in GpuBinaryManager). Lets the
    // GPU engine card say a newer engine exists even though this app build stays
    // pinned to its expectedVersion. Null when offline/unknown. It goes online,
    // so only that card asks, never the app's launch.
    ipcMain.handle("get-latest-cuda-version", async () => {
      if (!this.whisperManager.getCudaBinaryStatus().supported) return null;
      return this.whisperManager.getLatestAvailableCudaVersion().catch(() => null);
    });

    ipcMain.handle("download-cuda-binary", async () => {
      try {
        // Progress reaches every window through the app-wide listener wired in
        // the constructor, so this does not subscribe per request.
        const result = await this.whisperManager.downloadGpuBinary();
        if (result?.success) {
          await this.whisperManager.invalidateServerCache({ stopRunningServer: true });
          if (this.clearCudaAutoUpdateFailure) {
            this.clearCudaAutoUpdateFailure();
          }
        }
        return result;
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("cancel-cuda-binary-download", async () => {
      this.whisperManager.cancelGpuBinaryDownload();
      return { success: true };
    });

    ipcMain.handle("set-whisper-force-cpu", async (_event, value) => {
      try {
        if (this.whisperManager.isProcessing && this.whisperManager.isProcessing()) {
          return {
            success: false,
            error: "Cannot change engine while transcription is in progress",
          };
        }
        await this.whisperManager.setForceCpu(!!value);
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    // Setup's "Try the graphics card again": skip the automatic retry backoff
    // so the next whisper-server-start tries the CUDA engine.
    ipcMain.handle("retry-whisper-cuda", async () => {
      try {
        return { success: true, armed: this.whisperManager.retryCudaNow() };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("set-whisper-threads", async (_event, value) => {
      try {
        if (this.whisperManager.isProcessing && this.whisperManager.isProcessing()) {
          return {
            success: false,
            error: "Cannot change thread count while transcription is in progress",
          };
        }
        await this.whisperManager.setThreads(value);
        return { success: true, resolved: resolveWhisperThreads(value) };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("get-cpu-thread-info", async () => {
      return {
        success: true,
        physicalCores: getPhysicalCoreCount(),
        logicalCores: logicalCoreCount(),
        autoThreads: resolveWhisperThreads(0),
        maxAutoThreads: MAX_AUTO_THREADS,
      };
    });

    ipcMain.handle("whisper-server-status", async () => {
      return this.whisperManager.getEngineStatus?.() || this.whisperManager.getServerStatus();
    });

    ipcMain.handle("whisper-server-set-idle-timeout-minutes", async (_event, minutes) => {
      try {
        return this.whisperManager.setServerIdleTimeoutMinutes(minutes);
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("parakeet-server-set-idle-timeout-minutes", async (_event, minutes) => {
      try {
        if (!this.parakeetManager)
          return { success: false, error: "Parakeet manager not available" };
        return this.parakeetManager.setServerIdleTimeoutMinutes(minutes);
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("llama-server-set-idle-timeout-minutes", async (_event, minutes) => {
      try {
        const modelManager = require("../helpers/modelManagerBridge").default;
        return modelManager.setServerIdleTimeoutMinutes(minutes);
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("check-ffmpeg-availability", async (event) => {
      return this.whisperManager.checkFFmpegAvailability();
    });

    // Parakeet (NVIDIA) handlers
    ipcMain.handle("transcribe-local-parakeet", async (_event, audioBlob, options = {}) => {
      debugLogger.log("transcribe-local-parakeet called", {
        audioBlobType: typeof audioBlob,
        audioBlobSize: audioBlob?.byteLength || audioBlob?.length || 0,
        options,
      });

      try {
        const result = await this.parakeetManager.transcribeLocalParakeet(audioBlob, options);

        debugLogger.log("Parakeet result", {
          success: result.success,
          hasText: !!result.text,
          noSpeech: Boolean(result.noSpeech),
        });

        return result;
      } catch (error) {
        debugLogger.error("Local Parakeet transcription error", error);
        const errorMessage = error.message || "Unknown error";

        if (error.code === "model_not_found") {
          return {
            success: false,
            error: "model_not_found",
            message: errorMessage,
          };
        }

        throw error;
      }
    });

    ipcMain.handle("download-parakeet-model", async (event, modelName) => {
      return this.parakeetManager.downloadParakeetModel(modelName, (progressData) => {
        safeSend(event.sender, "parakeet-download-progress", progressData);
      });
    });

    ipcMain.handle("check-parakeet-model-status", async (_event, modelName) => {
      return this.parakeetManager.checkModelStatus(modelName);
    });

    ipcMain.handle("list-parakeet-models", async () => {
      return this.parakeetManager.listParakeetModels();
    });

    ipcMain.handle("delete-parakeet-model", async (_event, modelName) => {
      return this.parakeetManager.deleteParakeetModel(modelName);
    });

    ipcMain.handle("delete-all-parakeet-models", async () => {
      return this.parakeetManager.deleteAllParakeetModels();
    });

    ipcMain.handle("cancel-parakeet-download", async () => {
      return this.parakeetManager.cancelDownload();
    });

    // The Parakeet engine runs in a utility process with no network port.
    // "server" in these channel names now means loading the model into it.
    ipcMain.handle("parakeet-server-start", async (_event, modelName) => {
      try {
        return await this.parakeetManager.startServer(modelName);
      } catch (error) {
        return { success: false, reason: error.message };
      }
    });

    ipcMain.handle("parakeet-server-stop", async () => {
      return this.parakeetManager.stopServer();
    });

    ipcMain.handle("parakeet-server-status", async () => {
      return this.parakeetManager.getServerStatus();
    });

    ipcMain.handle("parakeet-speed-test", async (_event, modelName) => {
      try {
        return await this.parakeetManager.speedTest(modelName || undefined);
      } catch (error) {
        return { success: false, error: "speed_test_failed", message: error.message };
      }
    });

    // Read Aloud (Kokoro TTS) handlers.
    //
    // The engine lives in the main process; the renderer receives raw PCM and
    // owns playback. `readaloud-load-engine` is deliberately separate from
    // `readaloud-synth` so a caller can pay the cold-start cost up front rather
    // than inside the first sentence's latency budget.
    const requireKokoro = () => {
      if (!this.kokoroManager) {
        throw Object.assign(new Error("Read Aloud is unavailable"), {
          code: "kokoro-unavailable",
        });
      }
      return this.kokoroManager;
    };

    ipcMain.handle("readaloud-check-model-status", async (_event, modelId) => {
      return requireKokoro().checkModelStatus(modelId || undefined);
    });

    ipcMain.handle("readaloud-download-model", async (event, modelId) => {
      return requireKokoro().downloadKokoroModel(modelId || undefined, (progressData) => {
        safeSend(event.sender, "readaloud-download-progress", progressData);
      });
    });

    ipcMain.handle("readaloud-cancel-download", async () => {
      return requireKokoro().cancelDownload();
    });

    ipcMain.handle("readaloud-delete-model", async (_event, modelId) => {
      return requireKokoro().deleteModel(modelId || undefined);
    });

    ipcMain.handle("readaloud-load-engine", async (_event, modelId) => {
      return requireKokoro().loadEngine(modelId || undefined);
    });

    ipcMain.handle("readaloud-engine-status", async () => {
      return requireKokoro().getEngineStatus();
    });

    ipcMain.handle("readaloud-split", async (_event, text) => {
      const { splitReadableText } = require("./readAloudText");
      return splitReadableText(text, (span) => requireKokoro().splitSentences(span));
    });

    ipcMain.handle(
      "readaloud-synth",
      async (_event, { text, voice, speed, priority, epoch, channel, withWordTimings } = {}) => {
        // priority/epoch/channel steer the client's queue (interactive synths
        // jump queued prefetch, stale epochs are dropped); the engine itself
        // only ever sees text, voice and speed.
        return requireKokoro().synthesize(text, {
          voice,
          speed,
          priority,
          epoch,
          channel,
          withWordTimings,
        });
      }
    );

    // Capture path shared with the Read Aloud global shortcut; see
    // readSelectionAndSpeak().
    ipcMain.handle("readaloud-read-selection", async () => this.readSelectionAndSpeak());

    // The overlay's player reporting where it is, sentence by sentence, so the
    // in-place highlight can follow it. Fire-and-forget on the renderer side.
    ipcMain.handle("readaloud-sentence", async (_event, payload) => {
      if (!this.readAloudHighlight) return { ok: false };
      await this.readAloudHighlight.onSentence(payload || {});
      return { ok: true };
    });
    ipcMain.handle("readaloud-highlight-status", async () =>
      this.readAloudHighlight ? this.readAloudHighlight.getStatus() : { supported: false }
    );

    // Exposes the real non-English guard on its own, so tests can exercise the
    // actual main-process decision (dynamic import and all) without desktop
    // selection capture.
    ipcMain.handle("readaloud-language-check", async (_event, text) =>
      checkReadAloudLanguage(text)
    );

    // Prices the persistent copy worker's round-trip for the trigger-lag
    // harness. Injects no keystrokes and never touches the clipboard.
    ipcMain.handle("readaloud-capture-probe", async () =>
      this.selectionCapture
        ? this.selectionCapture.pingWorker()
        : { ok: false, rttMs: null, detail: "selection capture unavailable" }
    );

    /**
     * Bring the Read Aloud global shortcut in line with the renderer's saved
     * settings. Called on overlay startup and whenever the toggle or the
     * accelerator changes, because both live in localStorage.
     *
     * The model check happens here rather than in the renderer so a hotkey can
     * never be bound to a feature that would fail the moment it is pressed.
     */
    ipcMain.handle("readaloud-sync-hotkey", async (_event, { enabled, hotkey } = {}) => {
      let modelInstalled = false;
      if (enabled && this.kokoroManager) {
        try {
          modelInstalled = (await this.kokoroManager.checkModelStatus()).installed;
        } catch {
          modelInstalled = false;
        }
      }

      if (enabled && !modelInstalled) {
        this.readAloudHotkey.apply({ enabled: false, hotkey });
        return { registered: false, hotkey, reason: "model-not-installed" };
      }

      if (enabled && modelInstalled) {
        // Pre-warm the engine off the press path. Loading 326MB of weights was
        // the dominant cost of the first press of a session (the "pressing the
        // hotkey lags the computer" report); paying it here, in the background,
        // at the moment Read Aloud becomes armed, means the press itself only
        // ever pays capture + synthesis. loadEngine() dedups concurrent calls
        // and is a no-op once warm, so re-syncs cost nothing. Deliberately not
        // awaited: hotkey registration must not wait out a model load.
        this.kokoroManager.loadEngine().catch((error) => {
          debugLogger.warn("Read Aloud engine pre-warm failed", { error: error?.message });
        });
        // The engine warms in its own child process, but sentence splitting
        // runs here, and its first kokoro-js import costs ~90ms. Without this
        // the first press of a session still pays it.
        this.kokoroManager.splitSentences("").catch((error) => {
          debugLogger.warn("Read Aloud splitter pre-warm failed", { error: error?.message });
        });
        // Same idea for the in-place highlight's worker: its first anchor
        // must not wait on a PowerShell start and two assembly loads.
        this.readAloudHighlight?.start();
      }

      return this.readAloudHotkey.apply({ enabled, hotkey });
    });

    // Compatibility with older renderers: never register a second dictation key.
    ipcMain.handle("agent-mode-sync-hotkey", () => this.agentModeHotkey.apply({ enabled: false }));

    ipcMain.handle("agent-mode-hotkey-status", () => this.agentModeHotkey.getStatus());

    ipcMain.handle("agent-mode-rewrite-status", (_event, refresh) =>
      this.agentPromptRewriter.getStatus(refresh)
    );

    ipcMain.handle("agent-mode-rewrite", (_event, text) => this.agentPromptRewriter.rewrite(text));
    ipcMain.handle("enhance-with-claude-code", (_event, text, systemPrompt) =>
      this.agentPromptRewriter.rewrite(text, { systemPrompt })
    );

    /**
     * The overlay reporting whether a read is on screen right now.
     *
     * This is what makes the playback keys transient: they are bound while
     * something is being read and released the moment the pill goes away, so
     * Ctrl+Alt+Space is only taken from the rest of the machine for the
     * length of a read. The overlay fires this on transitions only, not on
     * every poll tick.
     */
    ipcMain.handle("readaloud-playback-active", async (_event, active, options = {}) => {
      const isActive = Boolean(active);
      const result = this.readAloudPlaybackKeys.apply({
        active: isActive,
        hotkeys: options?.hotkeys,
      });

      // The "Quiet other apps while reading" toggle lives in localStorage, so
      // the renderer carries its value in on the same edge that starts and ends
      // the read — the same shape readaloud-sync-hotkey uses for the enable
      // toggle. Missing means on, so an older renderer still gets the default.
      const duckOthers = options?.duckOthers !== false;

      // Not awaited: a PowerShell round trip must never sit in front of the
      // first word being spoken. Restore IS awaited, so a read that ends is
      // never reported finished while somebody's music is still at 30%.
      if (isActive && duckOthers) {
        void this.readAloudDucking.duckOthers();
      } else if (!isActive) {
        await this.readAloudDucking.restore();
      }

      return { ...result, ducking: this.readAloudDucking.getStatus() };
    });

    // Converse (voice loop) handlers.
    //
    // A Converse session is one persistent `claude` process plus the state
    // machine that turns its streamed reply into spoken sentences. Synthesis
    // reuses the Read Aloud Kokoro engine above — there is no second TTS path —
    // and playback lives in the overlay renderer so it survives the control
    // panel closing.
    //
    // `converse-send-utterance` is the injection surface: text in, spoken reply
    // out, no microphone involved. The future mic path transcribes first and
    // calls exactly this, so a headless test exercises the real loop.
    ipcMain.handle("converse-start", async (_event, options = {}) => {
      // The renderer picks the folder; a --settings file is for test runs only.
      const {
        model,
        cwd,
        mock = false,
        resume = false,
        permissionRelay,
        strictMcpConfig = false,
        settingsFile = null,
      } = resolveConverseStartOptions(options);

      // Default ON for every real session. The relay was proven fail-closed
      // before anything could reach it: with it off, the CLI has no
      // `--permission-prompt-tool` at all, so a tool the user's own settings do
      // not already allow is simply refused with no way to say yes. On, the
      // question reaches the Converse page and the user answers it — and an
      // unanswered one still denies itself. Callers can still pass it
      // explicitly (the live spec does); mock mode spawns no CLI, so the
      // session ignores it there.
      const relayEnabled = permissionRelay === undefined ? true : Boolean(permissionRelay);

      // Refuse early rather than failing on the first sentence: without the
      // voice model there is nothing to speak the reply with.
      const status = await requireKokoro().checkModelStatus();
      if (!status.installed) {
        throw Object.assign(
          new Error(
            `The voice model is not installed (missing: ${status.missingFiles.join(", ") || "everything"}). Download it before starting Converse.`
          ),
          { code: "model-not-installed" }
        );
      }

      if (this.converseSession) this.converseSession.stop("restarted");

      this.converseSession = new ConverseSession({
        model: model || undefined,
        cwd: cwd || undefined,
        mock: Boolean(mock),
        // Continue the last CLI session recorded for this cwd. Off by default:
        // a resumed conversation carries yesterday's context, which is only
        // ever what the caller asked for on purpose.
        resume: Boolean(resume),
        // Relay the harness's own permission questions to the user. The app
        // adds no rules of its own and never bypasses the CLI's permission
        // model; unanswered questions deny themselves (fail closed).
        permissionRelay: relayEnabled,
        strictMcpConfig: Boolean(strictMcpConfig),
        settingsFile: settingsFile || null,
        send: (channel, payload) => {
          const overlay = this.windowManager?.mainWindow;
          if (overlay && !overlay.isDestroyed()) {
            safeSend(overlay.webContents, channel, payload);
          }
          // Permission questions are the one session event the control panel
          // has to see: the prompt the user answers lives on the Converse
          // page, not on the overlay. Everything else stays overlay-only,
          // because the overlay owns playback and a second listener would mean
          // a second voice.
          if (channel === "converse-permission-request") {
            const panel = this.windowManager?.controlPanelWindow;
            if (panel && !panel.isDestroyed()) {
              safeSend(panel.webContents, channel, payload);
            }
          }
        },
      });

      try {
        return await this.converseSession.start();
      } catch (err) {
        // A session that failed to start is not a session: drop it so the next
        // converse-start (or a converse-get-state poll in the meantime) does
        // not see a stale, never-usable session as still running.
        this.converseSession = null;
        throw err;
      }
    });

    // Folder setup: a folder's own Claude Code settings, hooks and MCP servers
    // load only once the user opts it in on the Converse page and its files
    // still match; otherwise Converse starts Claude Code on the user's settings.
    ipcMain.handle("converse-check-folder-trust", async (_event, cwd) => {
      if (typeof cwd !== "string" || !cwd.trim()) {
        return { usesProjectSetup: false, reason: "untrusted", files: [] };
      }
      return checkFolderTrust(cwd);
    });

    ipcMain.handle("converse-trust-folder", async (_event, cwd, shownFiles) => {
      if (typeof cwd !== "string" || !cwd.trim()) throw new Error("No folder to trust");
      return trustFolder(cwd, Array.isArray(shownFiles) ? shownFiles : []);
    });

    ipcMain.handle("converse-forget-folder", async (_event, cwd) => {
      if (typeof cwd !== "string" || !cwd.trim()) throw new Error("No folder to forget");
      return forgetFolder(cwd);
    });

    ipcMain.handle("converse-send-utterance", async (_event, text) => {
      if (!this.converseSession) {
        throw Object.assign(new Error("Converse is not running"), { code: "converse-not-started" });
      }
      return this.converseSession.sendUtterance(text);
    });

    ipcMain.handle("converse-get-state", async () => {
      if (!this.converseSession) return { state: "stopped", running: false };
      return this.converseSession.getState();
    });

    // Named apart from the `converse-interrupt` event the session pushes to the
    // renderer, so one channel name never means two directions.
    ipcMain.handle("converse-interrupt-turn", async (_event, reason) => {
      if (!this.converseSession) {
        throw Object.assign(new Error("Converse is not running"), { code: "converse-not-started" });
      }
      return this.converseSession.interrupt(reason || "manual");
    });

    ipcMain.handle("converse-stop", async () => {
      if (!this.converseSession) return { state: "stopped", running: false };
      const state = this.converseSession.stop();
      this.converseSession = null;
      return state;
    });

    // A standing answer to every permission question. Only the e2e spec uses
    // it, and a standing "allow" would skip the user's say on each tool call,
    // so it is refused outside a test run. The user answers each question
    // through converse-permission-answer; the relay denies the unanswered.
    ipcMain.handle("converse-permission-auto-answer", async (_event, behavior) => {
      assertConverseTestHooks();
      if (!this.converseSession) {
        throw Object.assign(new Error("Converse is not running"), { code: "converse-not-started" });
      }
      return this.converseSession.setPermissionAutoAnswer(behavior);
    });

    ipcMain.handle("converse-permission-answer", async (_event, id, behavior) => {
      if (!this.converseSession) {
        throw Object.assign(new Error("Converse is not running"), { code: "converse-not-started" });
      }
      return this.converseSession.answerPermission(id, behavior);
    });

    // Renderer -> main: where playback actually is. This is the only thing that
    // moves the session into `speaking` and out of it, so the state machine can
    // never claim audio played when it did not.
    ipcMain.on("converse-player-state", (_event, report) => {
      this.converseSession?.onPlayerState(report);
    });

    // The persistent `claude` process must not outlive the app.
    app.on("before-quit", () => {
      try {
        this.converseSession?.stop("app quitting");
      } catch {
        // Nothing useful to do while the app is going down.
      }
      this.converseSession = null;

      // The playback keys are only ever released by the overlay saying a read
      // ended. A quit mid-read never sends that, so release them here too.
      try {
        this.readAloudPlaybackKeys.apply({ active: false });
      } catch {
        // Shutting down; globalShortcut may already be torn down.
      }

      // Same reasoning, with teeth: quitting mid-read or mid-recording used to
      // leave volumes lowered until Kristian fixed them by hand. These are
      // fire-and-forget because before-quit cannot be awaited — the on-disk
      // state files are what actually guarantee recovery, and the next start
      // repairs from them if the process dies before PowerShell returns.
      try {
        void this.readAloudDucking.restore().finally(() => this.readAloudDucking.dispose());
      } catch {
        // Shutting down.
      }
      try {
        void audioDuckingManager.restore().finally(() => audioDuckingManager.dispose());
      } catch {
        // Shutting down.
      }
    });

    // Utility handlers
    // Reset app data. The data folder cannot be emptied while this process has
    // its files open, so this only clears the model caches and leaves a marker;
    // the next start empties the folder before it opens anything there.
    ipcMain.handle("cleanup-app", async () => {
      const { cacheSurvivors } = await requestAppReset({
        userDataPath: app.getPath("userData"),
        homeDir: app.getPath("home"),
        releaseModelFiles: () => this.releaseModelFiles(),
      });
      debugLogger.info("App data reset requested; restarting to finish it", {
        modelCacheLeftovers: cacheSurvivors.length,
      });
      // Quit the normal way, so before-quit stops everything else that holds a
      // file, and start again. setImmediate lets this reply reach the renderer.
      setImmediate(() => {
        app.relaunch(
          relaunchOptions({
            platform: process.platform,
            execPath: process.execPath,
            argv: process.argv,
            appImage: process.env.APPIMAGE,
            launcherPath: linuxAutoStart.launcherPath,
          })
        );
        app.quit();
      });
      return { success: true, message: "Restarting to finish the reset" };
    });

    ipcMain.handle("update-hotkey", async (event, hotkey) => {
      const result = await this.windowManager.updateHotkey(hotkey);
      // Re-registering the dictation hotkey can clear every global shortcut in
      // the process, so Read Aloud has to be put back or it dies silently the
      // first time the user edits their dictation key.
      this.readAloudHotkey.reapply();
      this.readAloudPlaybackKeys.apply({ active: this.readAloudPlaybackKeys.active });
      // Agent Mode runs its own listener process, so today's dictation path
      // cannot drop it. Reapplied here anyway so a future change to that path
      // cannot silently take the key away.
      this.agentModeHotkey.reapply();
      return result;
    });

    ipcMain.handle("set-hotkey-listening-mode", async (event, enabled, newHotkey = null) => {
      this.windowManager.setHotkeyListeningMode(enabled);
      const hotkeyManager = this.windowManager.hotkeyManager;

      // When exiting capture mode with a new hotkey, use that to avoid reading stale state
      const effectiveHotkey = resolveEffectiveHotkey(
        enabled,
        newHotkey,
        hotkeyManager.getCurrentHotkey(),
        hotkeyManager.isUsingGnome()
      );

      if (enabled) {
        this.readAloudHotkey.unregister();
        this.readAloudPlaybackKeys.suspend();
        // Entering capture mode - unregister globalShortcut so it doesn't consume key events
        // Note: mouse side-buttons (Mouse4/Mouse5) are not valid Electron accelerators.
        const currentHotkey = hotkeyManager.getCurrentHotkey();
        if (
          currentHotkey &&
          currentHotkey !== "GLOBE" &&
          !hotkeyManager.isNativeListenerHotkey(currentHotkey)
        ) {
          debugLogger.log(
            `[IPC] Unregistering globalShortcut "${currentHotkey}" for hotkey capture mode`
          );
          const { globalShortcut } = require("electron");
          globalShortcut.unregister(currentHotkey);
        }

        // On Windows, stop the Windows key listener
        if (process.platform === "win32" && this.windowsKeyManager) {
          debugLogger.log("[IPC] Stopping Windows key listener for hotkey capture mode");
          this.windowsKeyManager.stop();
        }

        // While the settings hotkey field is capturing, a held Right Ctrl must
        // not start a recording behind the dialog.
        this.agentModeHotkey.suspend();

        // On GNOME Wayland, unregister the keybinding during capture
        if (hotkeyManager.isUsingGnome() && hotkeyManager.gnomeManager) {
          debugLogger.log("[IPC] Unregistering GNOME keybinding for hotkey capture mode");
          await hotkeyManager.gnomeManager.unregisterKeybinding().catch((err) => {
            debugLogger.warn("[IPC] Failed to unregister GNOME keybinding:", err.message);
          });
        }
      } else if (hotkeyManager.isSessionHotkeyEnabled()) {
        // Exiting capture mode - re-register globalShortcut if not already registered
        // (Skip native-listener hotkeys: mouse buttons and modifier-only combos like Control+Super)
        // GNOME Wayland binds the key through GNOME below. Electron's own
        // shortcut there goes to the portal under a second id, which shows
        // another dialog and replaces the app's approved list (#195).
        if (
          !hotkeyManager.isUsingGnome() &&
          !hotkeyManager.areGlobalShortcutsDisabled() &&
          effectiveHotkey &&
          effectiveHotkey !== "GLOBE" &&
          !hotkeyManager.isNativeListenerHotkey(effectiveHotkey)
        ) {
          const { globalShortcut } = require("electron");
          if (!globalShortcut.isRegistered(effectiveHotkey)) {
            debugLogger.log(
              `[IPC] Re-registering globalShortcut "${effectiveHotkey}" after capture mode`
            );
            const callback = this.windowManager.createHotkeyCallback();
            globalShortcut.register(effectiveHotkey, callback);
          }
        }

        // On Windows, restart the native listener if the hotkey needs it
        if (process.platform === "win32" && this.windowsKeyManager) {
          const activationMode = await this.windowManager.getActivationMode();
          debugLogger.log(
            `[IPC] Exiting hotkey capture mode, activationMode="${activationMode}", hotkey="${effectiveHotkey}"`
          );
          if (
            effectiveHotkey &&
            effectiveHotkey !== "GLOBE" &&
            hotkeyManager.isNativeListenerHotkey(effectiveHotkey)
          ) {
            debugLogger.log(`[IPC] Restarting Windows key listener for hotkey: ${effectiveHotkey}`);
            this.windowsKeyManager.start(effectiveHotkey);
          } else if (activationMode !== "tap" && effectiveHotkey && effectiveHotkey !== "GLOBE") {
            this.windowsKeyManager.start(effectiveHotkey);
          }
        }

        // On GNOME Wayland, re-register the keybinding with the effective hotkey
        if (hotkeyManager.isUsingGnome() && hotkeyManager.gnomeManager && effectiveHotkey) {
          const gnomeHotkey = GnomeShortcutManager.convertToGnomeFormat(effectiveHotkey);
          debugLogger.log(
            `[IPC] Re-registering GNOME keybinding "${gnomeHotkey}" after capture mode`
          );
          const success = await hotkeyManager.gnomeManager.registerKeybinding(gnomeHotkey);
          if (success) {
            hotkeyManager.currentHotkey = effectiveHotkey;
          }
        }
      }

      if (!enabled) {
        this.readAloudHotkey.reapply();
        this.readAloudPlaybackKeys.resume();
        // Outside the branch above on purpose: that one is skipped when the
        // dictation hotkey is switched off for the session, and a suspended
        // Agent Mode key that never comes back would be silent breakage.
        this.agentModeHotkey.reapply();
      }

      return { success: true };
    });

    // GNOME Wayland: show GNOME's "Add Keyboard Shortcuts" dialog for the
    // hold shortcut again, from Settings after a decline or from setup.
    // GNOME Wayland: what GNOME already runs on a key, so Settings can say so.
    // Read once for every hotkey field on a page, not once per field.
    let gnomeKeyOwners = null;
    ipcMain.handle("gnome-key-owner", async (_event, accelerator) => {
      if (!usesGnomeShortcuts() || typeof accelerator !== "string" || !accelerator) return null;
      try {
        if (!gnomeKeyOwners || Date.now() - gnomeKeyOwners.at > 10_000) {
          gnomeKeyOwners = { at: Date.now(), owners: readGnomeKeyOwners() };
        }
        return findGnomeKeyOwner(accelerator, { owners: gnomeKeyOwners.owners });
      } catch {
        return null;
      }
    });

    // ifDeferred: setup's end asks only if setup held the dialog back.
    ipcMain.handle("gnome-hold-ask-again", async (_event, { ifDeferred = false } = {}) => {
      const hotkeyManager = this.windowManager.hotkeyManager;
      if (!ifDeferred || hotkeyManager.getGnomeHoldState().deferred) {
        await hotkeyManager.askGnomeHoldAgain();
      }
      return hotkeyManager.getGnomeHoldState();
    });

    ipcMain.handle("get-hotkey-mode-info", async () => {
      const gnomeHold = this.windowManager.hotkeyManager.getGnomeHoldState();
      return {
        // True where the key reaches the app only as a press, so tap mode is
        // all it can do. GNOME's shortcuts portal lifts that, so this waits
        // until the portal check has ended.
        isUsingGnome:
          this.windowManager.isUsingGnomeHotkeys() && gnomeHold.probed && !gnomeHold.available,
        gnomeHold,
      };
    });

    ipcMain.handle("start-window-drag", async (event) => {
      return await this.windowManager.startWindowDrag();
    });

    ipcMain.handle("stop-window-drag", async (event) => {
      return await this.windowManager.stopWindowDrag();
    });

    // External link handler - only safe external URL protocols are permitted.
    ipcMain.handle("open-external", async (event, url) => {
      if (!isAllowedExternalUrl(url)) {
        debugLogger.warn("open-external blocked unsafe URL", { url });
        return {
          success: false,
          error: "Only http, https, and mailto URLs may be opened externally.",
        };
      }
      try {
        await shell.openExternal(url);
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("submit-feedback", async (_event, payload) => {
      try {
        const analyticsManager = require("./analyticsManager");
        const { url: supabaseUrl, anonKey } = analyticsManager.getSupabaseConfig();
        const endpoint =
          process.env.PRIVATE_TRANSCRIBE_FEEDBACK_ENDPOINT ||
          `${supabaseUrl}/functions/v1/feedback`;

        if (!anonKey) {
          return {
            success: false,
            error:
              "Feedback service is missing the Supabase publishable key. Please copy support@privatetranscribe.com instead.",
            code: "FEEDBACK_SUPABASE_KEY_MISSING",
          };
        }

        const feedbackPayload = buildFeedbackPayload(payload);

        // Attach GPU info from the cached hardware detection so we can tell GPU
        // vs CPU transcription issues apart. Best-effort: never block or fail
        // feedback on hardware probing.
        try {
          const detection = await this.hardwareDetector.detectHardware();
          if (detection?.gpu) {
            feedbackPayload.systemInfo.gpu = {
              vendor: detection.gpu.vendor,
              model: detection.gpu.model,
              vramMb: detection.gpu.vram,
              cudaAvailable: detection.gpu.cuda?.available ?? false,
            };
          }
        } catch (error) {
          debugLogger.debug("Feedback GPU enrichment skipped", { error: error.message });
        }

        const headers = {
          apikey: anonKey,
          authorization: `Bearer ${anonKey}`,
        };

        await postJson(endpoint, feedbackPayload, headers);
        debugLogger.info("Feedback submitted", {
          category: feedbackPayload.category,
          source: feedbackPayload.source,
          includeSystemInfo: Boolean(feedbackPayload.systemInfo),
        });
        return { success: true };
      } catch (error) {
        debugLogger.warn("Feedback submission failed", { error: error.message });
        return { success: false, error: error.message || "Feedback could not be sent." };
      }
    });

    // Auto-start handlers
    ipcMain.handle("get-auto-start-enabled", async () => {
      try {
        return this._getAutoStartEnabled();
      } catch (error) {
        debugLogger.error("Error getting auto-start status:", error);
        return false;
      }
    });

    ipcMain.handle("set-auto-start-enabled", async (event, enabled) => {
      try {
        const launchMode = this._readAutoStartLaunchMode();

        // A dev run registers its app path in the Run key. If that path sits in a temp
        // directory, Windows keeps launching a checkout the OS has since deleted and the
        // user gets Electron's "Unable to find Electron app" dialog at every login.
        // Turning it off stays allowed — that only ever removes an entry.
        if (enabled && !this._canRegisterAutoStart()) {
          debugLogger.warn("Refusing to register auto-start from a temporary app path", {
            appPath: app.getAppPath(),
          });
          return {
            success: false,
            enabled: false,
            error: `Start on boot is unavailable in this dev run: the app is running from a temporary folder ${
              process.platform === "win32" ? "Windows" : "the system"
            } will delete.`,
          };
        }

        // Explicit user action, so the Windows startup approval follows the toggle:
        // turning it on here also re-enables the entry in Task Manager.
        this._writeLoginItem(enabled, launchMode, Boolean(enabled));

        // setLoginItemSettings is fire-and-forget: it never reports a rejected registry
        // write, so an antivirus blocking the Run key used to leave the toggle showing
        // "on" while nothing launched at login. Read the state back and report the truth.
        const actual = this._getAutoStartEnabled(launchMode);
        if (actual !== Boolean(enabled)) {
          debugLogger.warn("Auto-start change did not stick", { enabled, actual, launchMode });
          return {
            success: false,
            enabled: actual,
            error:
              process.platform === "win32"
                ? "Windows did not save the startup entry. Security software often blocks unsigned apps from writing it."
                : "The system did not save the startup entry.",
          };
        }

        debugLogger.debug("Auto-start setting updated", { enabled, launchMode });
        return { success: true, enabled: actual };
      } catch (error) {
        debugLogger.error("Error setting auto-start:", error);
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("get-auto-start-launch-mode", async () => {
      return this._readAutoStartLaunchMode();
    });

    // What a login launch can really do on this desktop, so Settings can say so.
    ipcMain.handle("get-auto-start-launch-limits", async () => {
      return {
        minimizedOpensWindow: !canStartMinimized({
          ozonePlatform: app.commandLine.getSwitchValue("ozone-platform"),
        }),
      };
    });

    ipcMain.handle("set-auto-start-launch-mode", async (event, mode) => {
      try {
        const previousLaunchMode = this._readAutoStartLaunchMode();
        const wasEnabled = this._getAutoStartEnabled(previousLaunchMode);
        const launchMode = this._writeAutoStartLaunchMode(mode);

        // Only rewrite the login item while auto-start is actually on. If it is off —
        // including when the user disabled it in Task Manager — the stored mode is
        // enough; touching the registry here would re-register and re-approve the app
        // behind the user's back. `executableWillLaunchAtLogin` ignores args, so a dev run
        // reads any existing entry for node_modules' electron.exe as on — rewriting it from
        // a temp checkout would point the Run key at a directory Windows later deletes.
        if (wasEnabled && this._canRegisterAutoStart()) {
          this._writeLoginItem(true, launchMode, true);
        }
        debugLogger.debug("Auto-start launch mode updated", {
          launchMode,
          enabled: wasEnabled,
        });
        return { success: true, launchMode };
      } catch (error) {
        debugLogger.error("Error setting auto-start launch mode:", error);
        return { success: false, error: error.message };
      }
    });

    // Model management handlers
    ipcMain.handle("model-get-all", async () => {
      try {
        debugLogger.debug("model-get-all called", undefined, "ipc");
        const modelManager = require("./modelManagerBridge").default;
        const models = await modelManager.getModelsWithStatus();
        debugLogger.debug("Returning models", { count: models.length }, "ipc");
        return models;
      } catch (error) {
        debugLogger.error("Error in model-get-all:", error);
        throw error;
      }
    });

    ipcMain.handle("model-check", async (_, modelId) => {
      const modelManager = require("./modelManagerBridge").default;
      return modelManager.isModelDownloaded(modelId);
    });

    ipcMain.handle("model-download", async (event, modelId) => {
      try {
        const modelManager = require("./modelManagerBridge").default;
        const result = await modelManager.downloadModel(
          modelId,
          (progress, downloadedSize, totalSize) => {
            safeSend(event.sender, "model-download-progress", {
              modelId,
              progress,
              downloadedSize,
              totalSize,
            });
          }
        );
        return { success: true, path: result };
      } catch (error) {
        return {
          success: false,
          error: error.message,
          code: error.code,
          details: error.details,
        };
      }
    });

    ipcMain.handle("model-delete", async (event, modelId) => {
      try {
        const modelManager = require("./modelManagerBridge").default;
        const { freed_mb } = await modelManager.deleteModel(modelId);
        return { success: true, freed_mb };
      } catch (error) {
        return {
          success: false,
          error: error.message,
          code: error.code,
          details: error.details,
        };
      }
    });

    ipcMain.handle("model-delete-all", async () => {
      try {
        const modelManager = require("./modelManagerBridge").default;
        await modelManager.deleteAllModels();
        return { success: true };
      } catch (error) {
        return {
          success: false,
          error: error.message,
          code: error.code,
          details: error.details,
        };
      }
    });

    ipcMain.handle("model-cancel-download", async (event, modelId) => {
      try {
        const modelManager = require("./modelManagerBridge").default;
        const cancelled = modelManager.cancelDownload(modelId);
        return { success: cancelled };
      } catch (error) {
        return {
          success: false,
          error: error.message,
        };
      }
    });

    ipcMain.handle("model-check-runtime", async (event) => {
      try {
        const modelManager = require("./modelManagerBridge").default;
        await modelManager.ensureLlamaCpp();
        return { available: true };
      } catch (error) {
        return {
          available: false,
          error: error.message,
          code: error.code,
          details: error.details,
        };
      }
    });

    ipcMain.handle("get-anthropic-key", async (event) => {
      return this.environmentManager.getAnthropicKey();
    });

    ipcMain.handle("get-gemini-key", async (event) => {
      return this.environmentManager.getGeminiKey();
    });

    ipcMain.handle("save-gemini-key", async (event, key) => {
      return this.environmentManager.saveGeminiKey(key);
    });

    ipcMain.handle("get-groq-key", async (event) => {
      return this.environmentManager.getGroqKey();
    });

    ipcMain.handle("save-groq-key", async (event, key) => {
      return this.environmentManager.saveGroqKey(key);
    });

    ipcMain.handle("get-custom-transcription-key", async () => {
      return this.environmentManager.getCustomTranscriptionKey();
    });

    ipcMain.handle("save-custom-transcription-key", async (event, key) => {
      return this.environmentManager.saveCustomTranscriptionKey(key);
    });

    ipcMain.handle("get-custom-reasoning-key", async () => {
      return this.environmentManager.getCustomReasoningKey();
    });

    ipcMain.handle("save-custom-reasoning-key", async (event, key) => {
      return this.environmentManager.saveCustomReasoningKey(key);
    });

    // Dictation key handlers for reliable persistence across restarts
    ipcMain.handle("get-dictation-key", async () => {
      return this.environmentManager.getDictationKey();
    });

    ipcMain.handle("save-dictation-key", async (event, key) => {
      return this.environmentManager.saveDictationKey(key);
    });

    ipcMain.handle("save-anthropic-key", async (event, key) => {
      return this.environmentManager.saveAnthropicKey(key);
    });

    ipcMain.handle("save-all-keys-to-env", async () => {
      return this.environmentManager.saveAllKeysToEnvFile();
    });

    ipcMain.on("transcription-settings-changed", (_event, settings = {}) => {
      this.broadcastToWindows("transcription-settings-changed", settings);
    });

    ipcMain.handle("sync-startup-preferences", async (event, prefs) => {
      if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) {
        return { success: false, synced: false };
      }
      const setVars = {};
      const clearVars = [];

      if (
        typeof prefs.whisperServerIdleTimeoutMinutes === "number" &&
        Number.isFinite(prefs.whisperServerIdleTimeoutMinutes)
      ) {
        // Persist as env var so it applies at next cold start.
        setVars.WHISPER_SERVER_IDLE_TIMEOUT_MINUTES = String(
          Math.max(0, Math.floor(prefs.whisperServerIdleTimeoutMinutes))
        );
        if (this.whisperManager) {
          this.whisperManager.setServerIdleTimeoutMinutes(
            Math.max(0, Math.floor(prefs.whisperServerIdleTimeoutMinutes))
          );
        }
      } else {
        clearVars.push("WHISPER_SERVER_IDLE_TIMEOUT_MINUTES");
      }

      if (
        typeof prefs.parakeetServerIdleTimeoutMinutes === "number" &&
        Number.isFinite(prefs.parakeetServerIdleTimeoutMinutes)
      ) {
        setVars.PARAKEET_SERVER_IDLE_TIMEOUT_MINUTES = String(
          Math.max(0, Math.floor(prefs.parakeetServerIdleTimeoutMinutes))
        );
        // Apply immediately if the parakeet manager is running.
        if (this.parakeetManager) {
          this.parakeetManager.setServerIdleTimeoutMinutes(
            Math.max(0, Math.floor(prefs.parakeetServerIdleTimeoutMinutes))
          );
        }
      } else {
        clearVars.push("PARAKEET_SERVER_IDLE_TIMEOUT_MINUTES");
      }

      if (
        typeof prefs.llamaServerIdleTimeoutMinutes === "number" &&
        Number.isFinite(prefs.llamaServerIdleTimeoutMinutes)
      ) {
        setVars.LLAMA_SERVER_IDLE_TIMEOUT_MINUTES = String(
          Math.max(0, Math.floor(prefs.llamaServerIdleTimeoutMinutes))
        );
        // Apply immediately if the llama server is running.
        try {
          const modelManager = require("../helpers/modelManagerBridge").default;
          modelManager.setServerIdleTimeoutMinutes(
            Math.max(0, Math.floor(prefs.llamaServerIdleTimeoutMinutes))
          );
        } catch {
          // Non-fatal: manager may not be initialized yet
        }
      } else {
        clearVars.push("LLAMA_SERVER_IDLE_TIMEOUT_MINUTES");
      }

      if (typeof prefs.whisperForceCpu === "boolean") {
        if (prefs.whisperForceCpu) {
          setVars.WHISPER_FORCE_CPU = "true";
        } else {
          clearVars.push("WHISPER_FORCE_CPU");
        }
        if (this.whisperManager) {
          this.whisperManager.setForceCpu(prefs.whisperForceCpu).catch(() => {});
        }
      }

      if (typeof prefs.whisperThreads === "number") {
        if (prefs.whisperThreads > 0) {
          setVars.WHISPER_THREADS = String(prefs.whisperThreads);
        } else {
          clearVars.push("WHISPER_THREADS");
        }
        if (this.whisperManager) {
          this.whisperManager.setThreads(prefs.whisperThreads).catch(() => {});
        }
      }
      // Startup no longer pre-warms local transcription servers.
      // Clear any stale pre-warm vars from prior versions.
      clearVars.push("LOCAL_TRANSCRIPTION_PROVIDER", "PARAKEET_MODEL", "LOCAL_WHISPER_MODEL");

      const reasoningVars = startupReasoningVars(prefs);
      Object.assign(setVars, reasoningVars.set);
      clearVars.push(...reasoningVars.clear);

      this._syncStartupEnv(setVars, clearVars);
      return { success: true, synced: true };
    });

    // Local reasoning handler
    ipcMain.handle("process-local-reasoning", async (event, text, modelId, agentName, config) => {
      try {
        const LocalReasoningService = require("../services/localReasoningBridge").default;
        const result = await LocalReasoningService.processText(text, modelId, agentName, {
          ...config,
          customDictionary: this._getDictionarySafe(),
        });
        return { success: true, text: result };
      } catch (error) {
        return { success: false, error: truncateReasoningError(error) };
      }
    });

    // The dictation this cleanup belonged to was cancelled.
    ipcMain.handle("cancel-local-reasoning", async () => {
      const LocalReasoningService = require("../services/localReasoningBridge").default;
      return { success: true, cancelled: LocalReasoningService.cancelActive() };
    });

    // Anthropic reasoning handler
    ipcMain.handle(
      "process-anthropic-reasoning",
      async (event, text, modelId, agentName, config) => {
        try {
          const apiKey = await this.environmentManager.getAnthropicKey();

          if (!apiKey) {
            throw new Error("Anthropic API key not configured");
          }

          const systemPrompt =
            typeof config?.customSystemPrompt === "string"
              ? config.customSystemPrompt
              : getSystemPrompt(
                  agentName,
                  this._getDictionarySafe(),
                  config?.dictationMode,
                  config?.preferredLanguage,
                  config?.promptTemplate
                );
          const userPrompt = text;

          if (!modelId) {
            throw new Error("No model specified for Anthropic API call");
          }

          const requestBody = buildAnthropicRequestBody({
            text: userPrompt,
            modelId,
            systemPrompt,
            config,
          });

          const requestTimeout = createIpcRequestTimeout(config?.timeoutMs);
          let response;
          try {
            response = await fetch("https://api.anthropic.com/v1/messages", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-API-Key": apiKey,
                "anthropic-version": "2023-06-01",
              },
              body: JSON.stringify(requestBody),
              signal: requestTimeout.signal,
            });

            if (!response.ok) {
              const errorText = await response.text();
              let errorData = { error: response.statusText };
              try {
                errorData = JSON.parse(errorText);
              } catch {
                errorData = { error: errorText || response.statusText };
              }
              throw new Error(
                truncateReasoningError(
                  errorData.error?.message ||
                    errorData.error ||
                    `Anthropic API error: ${response.status}`
                )
              );
            }

            const data = await response.json();
            return { success: true, text: readAnthropicText(data) };
          } catch (error) {
            if (requestTimeout.didExpire()) {
              throw new Error(`Anthropic request timed out after ${requestTimeout.durationMs} ms`);
            }
            throw error;
          } finally {
            requestTimeout.clear();
          }
        } catch (error) {
          debugLogger.error("Anthropic reasoning error:", error);
          return { success: false, error: truncateReasoningError(error) };
        }
      }
    );

    // Check if local reasoning is available
    ipcMain.handle("check-local-reasoning-available", async () => {
      try {
        const LocalReasoningService = require("../services/localReasoningBridge").default;
        return await LocalReasoningService.isAvailable();
      } catch (error) {
        return false;
      }
    });

    // llama-server management handlers
    ipcMain.handle("llama-server-start", async (event, modelId) => {
      try {
        const modelManager = require("./modelManagerBridge").default;
        const modelInfo = modelManager.findModelById(modelId);
        if (!modelInfo) {
          return { success: false, error: `Model "${modelId}" not found` };
        }

        // Guard against path traversal: model filenames must be simple names with no separators.
        if (!isSafeModelFilename(modelInfo.model.fileName)) {
          debugLogger.error("llama-server-start blocked unsafe model filename", {
            fileName: modelInfo.model.fileName,
          });
          return { success: false, error: "Invalid model filename" };
        }

        const modelPath = require("path").join(modelManager.modelsDir, modelInfo.model.fileName);

        await modelManager.serverManager.start(modelPath, { threads: 4 });
        modelManager.currentServerModelId = modelId;

        return { success: true, port: modelManager.serverManager.port };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("llama-server-stop", async () => {
      try {
        const modelManager = require("./modelManagerBridge").default;
        await modelManager.stopServer();
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("llama-server-status", async () => {
      try {
        const modelManager = require("./modelManagerBridge").default;
        return modelManager.getServerStatus();
      } catch (error) {
        return { available: false, running: false, error: error.message };
      }
    });

    ipcMain.handle("get-log-level", async () => {
      return debugLogger.getLevel();
    });

    ipcMain.handle("app-log", async (event, entry) => {
      debugLogger.logEntry(entry);
      return { success: true };
    });

    const SYSTEM_SETTINGS_URLS = {
      darwin: {
        microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
        sound: "x-apple.systempreferences:com.apple.preference.sound?input",
        accessibility:
          "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
      },
      win32: {
        microphone: "ms-settings:privacy-microphone",
        sound: "ms-settings:sound",
        // Windows Accessibility / Ease of Access settings
        accessibility: "ms-settings:easeofaccess",
      },
    };

    const LINUX_SETTINGS_COMMANDS = {
      microphone: [
        // Most Linux distros don't have a single privacy/microphone permissions panel,
        // so we fall back to opening sound settings where users can select an input.
        ["gnome-control-center", ["sound"]],
        ["systemsettings5", ["kcmshell5", "kcm_pulseaudio"]],
        ["pavucontrol", []],
      ],
      sound: [
        ["gnome-control-center", ["sound"]],
        ["systemsettings5", ["kcmshell5", "kcm_pulseaudio"]],
        ["pavucontrol", []],
      ],
      accessibility: [
        ["gnome-control-center", ["universal-access"]],
        ["systemsettings5", ["kcmshell5", "kcm_accessibility"]],
      ],
    };

    const openLinuxSettings = async (settingType) => {
      const candidates = LINUX_SETTINGS_COMMANDS[settingType] || [];

      for (const [cmd, args] of candidates) {
        try {
          // Use execFile (no shell) to avoid command injection.
          await execFileAsync(cmd, args, { timeout: 10_000 });
          return { success: true };
        } catch (error) {
          // Keep trying next candidate.
          debugLogger.warn(`Linux settings launcher failed: ${cmd} ${args.join(" ")}`, error);
        }
      }

      const messages = {
        microphone:
          "Unable to open microphone settings automatically. Please open your system sound settings (e.g., pavucontrol) to select an input device.",
        sound:
          "Unable to open sound settings automatically. Please open your system sound settings (e.g., pavucontrol).",
        accessibility:
          "Unable to open accessibility settings automatically. Please open your desktop environment settings manually.",
      };

      return {
        success: false,
        error:
          messages[settingType] || `${settingType} settings are not available on this platform.`,
      };
    };

    const openSystemSettings = async (settingType) => {
      const platform = process.platform;

      if (platform === "linux") {
        return openLinuxSettings(settingType);
      }

      const urls = SYSTEM_SETTINGS_URLS[platform];
      const url = urls?.[settingType];

      if (!url) {
        // Platform doesn't support this settings URL
        const messages = {
          microphone: "Please open your system settings to configure microphone permissions.",
          sound: "Please open your system sound settings.",
          accessibility: "Accessibility settings are not applicable on this platform.",
        };
        return {
          success: false,
          error:
            messages[settingType] || `${settingType} settings are not available on this platform.`,
        };
      }

      try {
        await shell.openExternal(url);
        return { success: true };
      } catch (error) {
        debugLogger.error(`Failed to open ${settingType} settings:`, error);
        return { success: false, error: error.message };
      }
    };

    ipcMain.handle("open-microphone-settings", () => openSystemSettings("microphone"));

    // The in-app microphone consent the session permission handlers enforce
    // (microphoneAccess.js). Reading it settles an install from before the gate.
    ipcMain.handle("microphone-access-get", async (event) => {
      await microphoneAccess.resolve(event.sender);
      return microphoneAccess.getState();
    });

    // Only the control panel shows the Allow button. The dictation overlay has
    // no reason to grant itself the microphone, so it is refused here.
    ipcMain.handle("microphone-access-allow", async (event) => {
      const panel = this.windowManager?.controlPanelWindow;
      if (!panel || panel.isDestroyed() || event.sender !== panel.webContents) {
        return { ...microphoneAccess.getState(), error: "Only the control panel can allow this" };
      }
      return microphoneAccess.allow("user");
    });
    ipcMain.handle("open-sound-input-settings", () => openSystemSettings("sound"));
    ipcMain.handle("open-accessibility-settings", () => openSystemSettings("accessibility"));

    ipcMain.handle("open-whisper-models-folder", async () => {
      try {
        const modelsDir = this.whisperManager.getModelsDir();
        await shell.openPath(modelsDir);
        return { success: true };
      } catch (error) {
        debugLogger.error("Failed to open whisper models folder:", error);
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("open-uninstall-location", async () => {
      try {
        if (process.platform === "win32") {
          await shell.openExternal("ms-settings:appsfeatures");
          return { success: true };
        }

        if (process.platform === "darwin") {
          const result = await shell.openPath("/Applications");
          if (result) {
            return { success: false, error: result };
          }
          return { success: true };
        }

        return {
          success: false,
          error:
            "Please use your package manager or software center to uninstall PrivateTranscribe.",
        };
      } catch (error) {
        debugLogger.error("Failed to open uninstall location:", error);
        return { success: false, error: error.message };
      }
    });

    // Debug logging handlers
    ipcMain.handle("get-debug-state", async () => {
      try {
        return {
          enabled: debugLogger.isEnabled(),
          logPath: debugLogger.getLogPath(),
          logLevel: debugLogger.getLevel(),
        };
      } catch (error) {
        debugLogger.error("Failed to get debug state:", error);
        return { enabled: false, logPath: null, logLevel: "info" };
      }
    });

    ipcMain.handle("set-debug-logging", async (event, enabled) => {
      try {
        const path = require("path");
        const fs = require("fs");
        const envPath = path.join(app.getPath("userData"), ".env");

        // Read current .env content
        let envContent = "";
        if (fs.existsSync(envPath)) {
          envContent = fs.readFileSync(envPath, "utf8");
        }

        // Parse lines
        const lines = envContent.split("\n");
        const logLevelIndex = lines.findIndex((line) => line.trim().startsWith("PT_LOG_LEVEL="));

        if (enabled) {
          // Set to debug
          if (logLevelIndex !== -1) {
            lines[logLevelIndex] = "PT_LOG_LEVEL=debug";
          } else {
            // Add new line
            if (lines.length > 0 && lines[lines.length - 1] !== "") {
              lines.push("");
            }
            lines.push("# Debug logging setting");
            lines.push("PT_LOG_LEVEL=debug");
          }
        } else {
          // Remove or set to info
          if (logLevelIndex !== -1) {
            lines[logLevelIndex] = "PT_LOG_LEVEL=info";
          }
        }

        // Write back
        writePrivateFile(envPath, lines.join("\n"));

        // Update environment variable
        process.env.PT_LOG_LEVEL = enabled ? "debug" : "info";

        // Refresh logger state
        debugLogger.refreshLogLevel();

        return {
          success: true,
          enabled: debugLogger.isEnabled(),
          logPath: debugLogger.getLogPath(),
        };
      } catch (error) {
        debugLogger.error("Failed to set debug logging:", error);
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("open-logs-folder", async () => {
      try {
        const logsDir = path.join(app.getPath("userData"), "logs");
        await shell.openPath(logsDir);
        return { success: true };
      } catch (error) {
        debugLogger.error("Failed to open logs folder:", error);
        return { success: false, error: error.message };
      }
    });

    // Hardware detection handler
    ipcMain.handle("detect-hardware", async () => {
      try {
        const detection = await this.hardwareDetector.detectHardware();
        return { success: true, detection };
      } catch (error) {
        debugLogger.error("Hardware detection failed:", error);
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("clear-hardware-cache", async () => {
      this.hardwareDetector.clearCache();
      return { success: true };
    });

    // Benchmark (transcription speed test)
    if (this.benchmarkManager) {
      ipcMain.handle("benchmark-run", async (_event, options) => {
        try {
          const result = await this.benchmarkManager.run(options);
          return { success: true, result };
        } catch (error) {
          debugLogger.error("Benchmark failed:", error);
          return { success: false, error: error.message };
        }
      });

      ipcMain.handle("benchmark-get-latest", async (_event, provider) => {
        try {
          const result = this.benchmarkManager.getLatest(provider || undefined);
          return { success: true, result };
        } catch (error) {
          return { success: false, error: error.message };
        }
      });

      ipcMain.handle("benchmark-run-comparison", async (_event, options) => {
        try {
          const result = await this.benchmarkManager.runComparison(options || {});
          return { success: true, result };
        } catch (error) {
          debugLogger.error("Comparison benchmark failed:", error);
          return { success: false, error: error.message };
        }
      });

      ipcMain.handle("benchmark-get-latest-comparison", async () => {
        try {
          const result = this.benchmarkManager.getLatestComparison();
          return { success: true, result };
        } catch (error) {
          return { success: false, error: error.message };
        }
      });
    }

    // Update handlers
    ipcMain.handle("check-for-updates", async () => {
      return this.updateManager.checkForUpdates();
    });

    ipcMain.handle("download-update", async () => {
      return this.updateManager.downloadUpdate();
    });

    ipcMain.handle("install-update", async () => {
      return this.updateManager.installUpdate();
    });

    ipcMain.handle("get-app-version", async () => {
      return this.updateManager.getAppVersion();
    });

    ipcMain.handle("is-official-build", () => isOfficialBuild());

    ipcMain.handle("get-update-status", async () => {
      return this.updateManager.getUpdateStatus();
    });

    ipcMain.handle("get-update-info", async () => {
      return this.updateManager.getUpdateInfo();
    });

    // Audio ducking - mute or lower system volume during transcription
    ipcMain.handle("duck-system-audio", async (_event, options = {}) => {
      debugLogger.info("[IPC] duck-system-audio received", options);
      try {
        await audioDuckingManager.duck({
          mode: options.mode || "duck",
          duckLevel: typeof options.duckLevel === "number" ? options.duckLevel : 0.2,
        });
        return { success: true };
      } catch (err) {
        debugLogger.warn("[IPC] duck-system-audio failed:", err.message);
        return { success: false, error: err.message };
      }
    });

    ipcMain.handle("restore-system-audio", async () => {
      debugLogger.info("[IPC] restore-system-audio received");
      try {
        await audioDuckingManager.restore();
        return { success: true };
      } catch (err) {
        debugLogger.warn("[IPC] restore-system-audio failed:", err.message);
        return { success: false, error: err.message };
      }
    });

    // Media pause — stop playing media while recording, resume when done
    ipcMain.handle("media-pause", async () => {
      try {
        await mediaController.pauseMedia();
      } catch (_) {
        // Fail silently
      }
      return { success: true };
    });

    ipcMain.handle("media-resume", async () => {
      try {
        // resumeMedia() is async — it awaits any in-flight pauseMedia() state
        // check before deciding whether to send the resume key.
        await mediaController.resumeMedia();
      } catch (_) {
        // Fail silently
      }
      return { success: true };
    });

    // Voice-call mute — hold the voice app's push-to-mute key while dictating,
    // so the room doesn't hear the dictation.
    const voiceMuteDictation = createVoiceMuteDictation({
      micWatcher,
      voiceMuter,
      logger: debugLogger,
    });
    ipcMain.handle("voice-mute-start", (_event, options) => voiceMuteDictation.start(options));
    ipcMain.handle("voice-mute-stop", () => voiceMuteDictation.stop());
    // The setting lives in the page; the page tells the watcher when it flips,
    // so turning it on or off takes effect without a restart.
    ipcMain.handle("voice-mute-set-enabled", (_event, enabled) => {
      micWatcher.setEnabled(enabled === true);
      return { ok: true };
    });

    // Test cycle for the settings screen: hold the key briefly and release, so
    // the user can watch their voice app's own mute indicator flip and confirm
    // the keybind matches before trusting the feature in a real call. Skips the
    // in-a-call check on purpose, since testing outside a call is the point.
    ipcMain.handle("voice-mute-test", async (_event, options = {}) => {
      try {
        const key = typeof options.key === "string" ? options.key.trim() : "";
        if (!key) {
          return { ok: false, reason: "no-key" };
        }
        const holdMs = Math.min(Math.max(Number(options.holdMs) || 1200, 300), 5000);
        const held = await voiceMuter.hold(key, holdMs + 2000);
        if (!held) {
          return { ok: false, reason: "hold-failed" };
        }
        await new Promise((resolve) => setTimeout(resolve, holdMs));
        await voiceMuter.release();
        return { ok: true };
      } catch (error) {
        debugLogger.warn("[IPC] voice-mute-test failed:", error.message);
        try {
          await voiceMuter.release();
        } catch {
          // Best effort: never leave a test holding the key.
        }
        return { ok: false, reason: "error" };
      }
    });

    ipcMain.handle("voice-mute-status", async () => {
      try {
        return {
          supported: voiceMuter.isSupported,
          activeApps: micWatcher.getActiveApps(),
          muted: voiceMuter.isMuted(),
        };
      } catch (error) {
        return { supported: false, activeApps: [], muted: false };
      }
    });

    // Native file-open dialog - used by Action Engine "Open application" and other pickers.
    // The dialog is always shown as a sheet attached to the requesting window, so the user
    // explicitly chooses a path; no sensitive data is exposed without interaction.
    const openDialogFolder = createOpenDialogFolderMemory();
    ipcMain.handle("show-open-dialog", async (event, options) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      const safeOptions = {
        title: typeof options?.title === "string" ? options.title : "Select file",
        defaultPath: openDialogFolder.defaultPath(options?.defaultPath),
        properties: Array.isArray(options?.properties) ? options.properties : ["openFile"],
        filters: Array.isArray(options?.filters) ? options.filters : [],
      };
      const result = await dialog.showOpenDialog(win ?? undefined, safeOptions);
      openDialogFolder.remember(result);
      return result; // { canceled: boolean; filePaths: string[] }
    });

    // Analytics consent
    const analyticsManager = require("./analyticsManager");
    ipcMain.handle("analytics-needs-consent", () => {
      try {
        return analyticsManager.needsConsentPrompt();
      } catch (err) {
        debugLogger.error("[IPC:analytics-needs-consent] error:", err.message);
        return false;
      }
    });
    ipcMain.handle("analytics-get-consent", () => {
      try {
        return analyticsManager.getConsentStatus();
      } catch (err) {
        debugLogger.error("[IPC:analytics-get-consent] error:", err.message);
        return null;
      }
    });
    ipcMain.handle("analytics-set-consent", (_e, granted) => {
      try {
        return analyticsManager.setConsent(granted);
      } catch (err) {
        debugLogger.error("[IPC:analytics-set-consent] error:", err.message);
        return { success: false, error: err.message };
      }
    });
    ipcMain.handle("analytics-track", (_e, event, extra) => {
      try {
        return analyticsManager.track(event, extra);
      } catch (err) {
        debugLogger.error("[IPC:analytics-track] error:", err.message);
        return { success: false, error: err.message };
      }
    });

    if (this.callManager) {
      this._setupCallHandlers();
    }

    if (this.actionEngineManager) {
      this._setupActionEngineHandlers();
    }
  }

  // ── Call transcripts (beta feature) ──────────────────────────────────────
  // Called from setupHandlers() only when callManager is present.

  _setupCallHandlers() {
    const calls = this.callManager;

    // Only the overlay records dictations, so only it may hold a call back.
    ipcMain.on("dictation-state", (event, state) => {
      if (event.sender === this.windowManager.mainWindow?.webContents) {
        calls.setDictation(state || {});
      }
    });

    ipcMain.handle("call-get-state", () => calls.getState());
    ipcMain.handle("call-apps", () => calls.listApps());
    ipcMain.handle("call-plan", (_event, options) => calls.plan(options));
    ipcMain.handle("call-start", (_event, options) => calls.start(options));
    ipcMain.handle("call-stop", () => calls.stop());
    ipcMain.handle("call-take-start-request", () => calls.takeStartRequest());
    ipcMain.handle("call-set-offers", (_event, enabled) => calls.setOffers(enabled));
    ipcMain.handle("call-list", (_event, query) => calls.list(query));
    ipcMain.handle("call-get", (_event, id) => calls.get(id));
    ipcMain.handle("call-delete", (_event, id) => calls.delete(id));
    ipcMain.handle("call-delete-sound", (_event, id) => calls.deleteSound(id));
    ipcMain.handle("call-finish-text", (_event, id, options) => calls.finishText(id, options));
    ipcMain.handle("call-name-speakers", (_event, id, options) => calls.nameSpeakers(id, options));
    ipcMain.handle("call-cancel-naming", () => calls.cancelNaming());
    ipcMain.handle("call-rename-speaker", (_event, id, speaker, name) =>
      calls.renameSpeaker(id, speaker, name)
    );

    const toControlPanel = (channel) => (payload) => {
      const panel = this.windowManager.controlPanelWindow;
      if (panel && !panel.isDestroyed()) panel.webContents.send(channel, payload);
    };
    calls.on("state", () => toControlPanel("call-state")(calls.getState()));
    calls.on("levels", toControlPanel("call-levels"));
    calls.on("line", toControlPanel("call-line"));
    calls.on("calls", toControlPanel("calls-changed"));
  }

  // ── Action Engine (beta feature) ─────────────────────────────────────────
  // Called from setupHandlers() only when actionEngineManager is present.

  _setupActionEngineHandlers() {
    const mgr = this.actionEngineManager;

    ipcMain.handle("action-engine-list", () => {
      try {
        return { success: true, actions: mgr.listActions() };
      } catch (err) {
        return { success: false, error: err.message };
      }
    });

    ipcMain.handle("action-engine-create", (_event, payload) => {
      try {
        const action = mgr.createAction(payload);
        return { success: true, action };
      } catch (err) {
        return { success: false, error: err.message };
      }
    });

    ipcMain.handle("action-engine-update", (_event, id, patch) => {
      try {
        const action = mgr.updateAction(id, patch);
        return { success: true, action };
      } catch (err) {
        return { success: false, error: err.message };
      }
    });

    ipcMain.handle("action-engine-delete", (_event, id) => {
      try {
        const result = mgr.deleteAction(id);
        return { success: result.success };
      } catch (err) {
        return { success: false, error: err.message };
      }
    });

    ipcMain.handle("action-engine-toggle", (_event, id, enabled) => {
      try {
        const action = mgr.setActionEnabled(id, enabled);
        return { success: true, action };
      } catch (err) {
        return { success: false, error: err.message };
      }
    });

    ipcMain.handle("action-engine-execute", async (_event, id, runOptions) => {
      try {
        const result = await mgr.executeById(
          id,
          { windowManager: this.windowManager },
          runOptions || {}
        );
        return result;
      } catch (err) {
        return { success: false, error: err.message };
      }
    });

    ipcMain.handle("action-engine-match", (_event, transcript) => {
      try {
        const matches = mgr.matchTranscript(transcript);
        return { success: true, matches };
      } catch (err) {
        return { success: false, error: err.message };
      }
    });

    ipcMain.handle("action-engine-runs-list", (_event, limit) => {
      try {
        const runs = mgr.listRuns(limit ?? 50);
        return { success: true, runs };
      } catch (err) {
        return { success: false, error: err.message };
      }
    });

    ipcMain.handle("action-engine-runs-clear", () => {
      try {
        return mgr.clearRuns();
      } catch (err) {
        return { success: false, error: err.message };
      }
    });

    ipcMain.handle("action-engine-runs-prune", (_event, maxRuns) => {
      try {
        return mgr.pruneRuns(maxRuns ?? 0);
      } catch (err) {
        return { success: false, error: err.message };
      }
    });

    ipcMain.handle("action-engine-list-apps", async () => {
      try {
        const { listInstalledApps } = require("./appDiscovery");
        const apps = listInstalledApps();
        return { success: true, apps };
      } catch (err) {
        return { success: false, error: err.message, apps: [] };
      }
    });
  }

  /**
   * Read whatever the user has selected in the foreground app and hand it to
   * the overlay to speak.
   *
   * The overlay owns playback (it survives the control panel closing), so the
   * text is pushed there as an event rather than returned to whoever asked.
   * The full capture result still comes back to the caller, because how the
   * capture went - selection vs clipboard fallback vs nothing, and how long
   * the worker waited for the trigger modifiers - is the only visibility
   * anything else has into a keystroke injected into another process.
   *
   * Shared by the `readaloud-read-selection` IPC and the global shortcut, so
   * the hotkey cannot drift into a second, differently-behaving capture path.
   *
   * The hotkey always answers. A capture that produced no text used to send
   * nothing at all, which made an empty selection indistinguishable from a dead
   * shortcut, so the overlay now gets a `readaloud-notice` instead. And a read
   * that fell back to the pre-existing clipboard carries its `source` on the
   * speak event, because hearing old clipboard content with no explanation is
   * its own kind of silent failure.
   *
   * A capture that did produce text still has to clear the language guard
   * before it reaches synthesis: the bundled Kokoro voices are English-phoneme
   * only, and speaking confidently non-English text through them produces
   * garbled nonsense rather than failing loudly. A blocked read gets the same
   * `readaloud-notice` treatment as an empty capture, naming the language
   * instead of leaving the press looking like it did nothing.
   */
  async readSelectionAndSpeak() {
    const result = this.selectionCapture
      ? await this.selectionCapture.captureSelection()
      : {
          text: "",
          source: "unsupported",
          waitedMs: null,
          detail: "ERR selection capture unavailable",
        };

    const overlay = this.windowManager?.mainWindow;
    let languageGuard = null;
    if (result.text) {
      languageGuard = await checkReadAloudLanguage(result.text);
    }

    if (overlay && !overlay.isDestroyed()) {
      if (result.text && !languageGuard?.block) {
        // Only a real selection is on screen somewhere; a clipboard fallback
        // is not. Not awaited: the first spoken word must not wait for UIA.
        if (result.source === "selection" && this.readAloudHighlight) {
          void this.readAloudHighlight.anchor();
        }
        safeSend(overlay.webContents, "readaloud-speak", {
          text: result.text,
          source: result.source,
        });
      } else if (languageGuard?.block) {
        safeSend(overlay.webContents, "readaloud-notice", {
          reason: "non-english",
          languageName: languageGuard.languageName,
        });
      } else {
        safeSend(overlay.webContents, "readaloud-notice", {
          reason: readAloudNoticeReason(result.source),
        });
      }
    }

    if (languageGuard?.block) {
      return { ...result, blockedLanguage: languageGuard.languageName };
    }
    return result;
  }

  /**
   * Forward one playback key press to the overlay, which owns the player.
   *
   * Nothing is done here beyond delivery: the main process has no idea which
   * sentence is playing, and duplicating that state so a shortcut could act on
   * it is exactly how the two would drift apart.
   */
  sendReadAloudControl(op) {
    const overlay = this.windowManager?.mainWindow;
    if (!overlay || overlay.isDestroyed()) return false;
    safeSend(overlay.webContents, "readaloud-control", { op });
    return true;
  }

  broadcastToWindows(channel, payload) {
    const windows = BrowserWindow.getAllWindows();
    windows.forEach((win) => {
      if (!win.isDestroyed()) {
        win.webContents.send(channel, payload);
      }
    });
  }
}

/**
 * Which hotkey the dictation shortcut should be registered to when capture mode
 * ends.
 *
 * A null `newHotkey` means "restore what was already there". Only the dictation
 * hotkey field hands over the key it captured; every other HotkeyInput on the
 * settings screen passes null, because adopting a mute key as the dictation
 * hotkey would leave the user unable to start dictating at all.
 */
function resolveEffectiveHotkey(enabled, newHotkey, currentHotkey, adoptUnconfirmed = false) {
  // update-hotkey has already run when the field reports its key, so a key it
  // refused is not the current one. Wiring it anyway would register a key
  // such as "-" in every app and leave the old hotkey dead. GNOME sets the
  // current hotkey only once its own update finishes, so it takes the key.
  if (!enabled && newHotkey && (adoptUnconfirmed || newHotkey === currentHotkey)) {
    return newHotkey;
  }
  return currentHotkey;
}

/**
 * Which notice the overlay should show for a capture that produced no text.
 *
 * Only two things can be said honestly here. Either the machine cannot capture
 * selections at all (`unsupported` - not Windows, or the copy worker never
 * started), or the capture ran and came back with nothing to read. `none` is
 * the ordinary case; anything unexpected is treated as the ordinary case too,
 * because telling a Windows user their platform is unsupported would be a lie.
 */
function readAloudNoticeReason(source) {
  return source === "unsupported" ? "unsupported" : "empty-selection";
}

// The history limit saved by set-history-limit, or null when none was saved.
function parseSavedHistoryLimit(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const parsed = parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? Math.min(parsed, 100_000) : null;
}

// main.js loads the local AI model at login when these are saved. It holds
// gigabytes of memory, so it loads only while AI enhancement is on.
// reasoningEnabled is left out by older windows, which keep the old behaviour.
function startupReasoningVars(prefs = {}) {
  if (prefs.reasoningEnabled !== false && prefs.reasoningProvider === "local") {
    return prefs.reasoningModel
      ? {
          set: { REASONING_PROVIDER: "local", LOCAL_REASONING_MODEL: prefs.reasoningModel },
          clear: [],
        }
      : { set: {}, clear: [] };
  }
  if (prefs.reasoningEnabled === false || prefs.reasoningProvider) {
    return { set: {}, clear: ["REASONING_PROVIDER", "LOCAL_REASONING_MODEL"] };
  }
  return { set: {}, clear: [] };
}

// The ways ffmpegUtils.convertToWav fails on a recording it cannot read.
function isAudioConversionFailure(message) {
  return /FFmpeg (exited with code|process error|conversion failed|conversion produced)/.test(
    String(message || "")
  );
}

// A silent minute inside a long dictation is normal, and the dictation still
// pastes what was said around it, so only a whole recording gets the toast.
function shouldToastNoAudio(result, options = {}) {
  return (
    result?.success === false &&
    result.message === "No audio detected" &&
    options?.longSessionChunk !== true
  );
}

/**
 * A file transcription's text in the format the page asked for.
 *
 * Speaker labels that failed leave the transcript as it reads with labels off:
 * timestamped lines with no speaker names. Kept in the speakers format, every
 * segment would carry the same placeholder speaker and merge into one paragraph.
 */
function formatFileTranscript(result, options, speakerDetectionMode) {
  const labelsFailed = Boolean(result.speakerLabelsError);
  const requestedFormat = options.outputFormat || "plain";
  const format = labelsFailed && requestedFormat === "speakers" ? "timestamped" : requestedFormat;
  return formatTranscript(result.raw || { text: result.text, segments: result.segments }, format, {
    includeSpeakers:
      !labelsFailed && (options.speakerDetection === true || speakerDetectionMode !== "off"),
  });
}

module.exports = IPCHandlers;
module.exports.formatFileTranscript = formatFileTranscript;
module.exports.shouldToastNoAudio = shouldToastNoAudio;
module.exports.startupReasoningVars = startupReasoningVars;
module.exports.parseSavedHistoryLimit = parseSavedHistoryLimit;
module.exports.isAudioConversionFailure = isAudioConversionFailure;
module.exports.resolveEffectiveHotkey = resolveEffectiveHotkey;
module.exports.readAloudNoticeReason = readAloudNoticeReason;

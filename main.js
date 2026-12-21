const {
  app,
  globalShortcut,
  BrowserWindow,
  dialog,
  ipcMain,
  Notification,
  powerMonitor,
  session,
} = require("electron");
const path = require("path");
const fs = require("fs");
const {
  DEFAULT_AUTO_START_LAUNCH_MODE,
  normalizeAutoStartLaunchMode,
  canStartMinimized,
  resolveLoginLaunchMode,
  buildAutoStartLaunchOptions,
  buildAutoStartSetOptions,
  getAutoStartApprovalState,
  resolveAutoStartEnabled,
} = require("./src/helpers/autoStartLoginItemSettings");
const {
  readAutoStartRegistryState,
  findOtherRunValueOwner,
  registryAutoStartEnabled,
} = require("./src/helpers/windowsAutoStartRegistry");
const linuxAutoStart = require("./src/helpers/linuxAutoStart");
const { waitForLinuxTrayHost } = require("./src/helpers/linuxTrayHost");
const { ensureStartMenuShortcut } = require("./src/helpers/startMenuShortcut");
const APP_NAME = "PrivateTranscribe";
const APP_ID = "com.privatetranscribe.app";

// Set App User Model ID immediately on Windows — must happen before app is ready
// and before any window creation so that the taskbar groups the running process
// with the pinned shortcut (which reads AppUserModelID from the EXE resource).
// Dev runs use a separate AUMID: `npm run dev` launches bare electron.exe, and if it
// shared the production AUMID it would teach Windows to cache the Electron logo as that
// AUMID's taskbar icon — which the installed app then inherits. Keep them separate.
if (process.platform === "win32") {
  app.setAppUserModelId(app.isPackaged ? APP_ID : `${APP_ID}.dev`);
}

// Enable native Wayland global shortcuts: https://github.com/electron/electron/pull/45171
if (process.platform === "linux" && process.env.XDG_SESSION_TYPE === "wayland") {
  app.commandLine.appendSwitch("enable-features", "GlobalShortcutsPortal");
}

if (app.getName() !== APP_NAME) {
  app.setName(APP_NAME);
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.exit(0);
}

// A reset asked for in the last session finishes here, before Crashpad,
// Chromium, the database or the logger has opened a file in the data folder.
// Only the instance holding the lock does it, so a second launch can never
// empty the folder under a running app. See src/helpers/appReset.js.
let appResetOutcome = null;
if (gotSingleInstanceLock) {
  try {
    appResetOutcome = require("./src/helpers/appReset").finishPendingReset(app.getPath("userData"));
  } catch (error) {
    console.warn("Pending app reset could not run:", error?.message || error);
  }
}

// On GNOME, a key saved without a keyring would make GNOME ask for a keyring
// password at every start. Chromium reads the switch this can set before
// `ready`. After the reset, which can delete the key store. (#251)
let linuxKeyStoreChoice = null;
if (gotSingleInstanceLock) {
  try {
    linuxKeyStoreChoice = require("./src/helpers/linuxKeyStore").chooseLinuxKeyStore(app);
  } catch (error) {
    console.warn("Could not choose the Linux key store:", error?.message || error);
  }
}

// Start crash capture before anything else can crash — including window
// creation and manager startup, which is where a bad launch dies. Dumps stay on
// the machine; nothing is uploaded. See src/helpers/crashCapture.js for why this
// exists at all. It waits for the lock and the reset above, so a reset can
// delete old dumps before Crashpad opens its folder, and a second instance,
// which exits straight away, never starts it.
if (gotSingleInstanceLock) {
  try {
    require("./src/helpers/crashCapture").startCrashCapture();
  } catch (error) {
    // A missing crash handler must never be the reason the app fails to start.
    // debugLogger is not safe to touch this early, so this goes to the console.
    console.warn("Crash capture unavailable:", error?.message || error);
  }
}

const isLiveWindow = (window) => window && !window.isDestroyed();

const isDiagFlagEnabled = (name) => {
  const raw = String(process.env[name] || "")
    .trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
};

if (isDiagFlagEnabled("PRIVATETRANSCRIBE_DIAG_DISABLE_HARDWARE_ACCELERATION")) {
  app.disableHardwareAcceleration();
}

let debugLogger = null;

function logMainError(...args) {
  if (!debugLogger) {
    debugLogger = require("./src/helpers/debugLogger");
  }
  debugLogger.error(...args);
}

// Add global error handling for uncaught exceptions
process.on("uncaughtException", (error) => {
  logMainError("Uncaught Exception:", error);
  // Don't exit the process for EPIPE errors as they're harmless
  if (error.code === "EPIPE") {
    return;
  }
  // For other errors, log and continue
  logMainError("Error stack:", error.stack);
});

process.on("unhandledRejection", (reason, promise) => {
  logMainError("Unhandled Rejection at:", promise, "reason:", reason);
});

// Import helper module classes (but don't instantiate yet - wait for app.whenReady())
const EnvironmentManager = require("./src/helpers/environment");
const WindowManager = require("./src/helpers/windowManager");
const DatabaseManager = require("./src/helpers/database");
const ClipboardManager = require("./src/helpers/clipboard");
const micWatcher = require("./src/helpers/micWatcher");
const voiceMuter = require("./src/helpers/voiceMuter");
const WhisperManager = require("./src/helpers/whisper");
const ParakeetManager = require("./src/helpers/parakeet");
const KokoroClient = require("./src/helpers/kokoroClient");
const SelectionCapture = require("./src/helpers/selectionCapture");
const ReadAloudHighlight = require("./src/helpers/readAloudHighlight");
const TrayManager = require("./src/helpers/tray");
const IPCHandlers = require("./src/helpers/ipcHandlers");
const { CallManager } = require("./src/helpers/callManager");
const { CallMic } = require("./src/helpers/callMic");
const UpdateManager = require("./src/updater");
const GlobeKeyManager = require("./src/helpers/globeKeyManager");
const WindowsKeyManager = require("./src/helpers/windowsKeyManager");
const { markLaunchStage } = require("./src/helpers/launchTiming");
const ActivationGestureController = require("./src/helpers/activationGestureController");
const {
  createWindowsHoldDictation,
  discardDictationOnLock,
  discardHeldDictation,
} = require("./src/helpers/windowsHoldDictation");
const {
  normalizeActivationMode,
  shouldUseWindowsNativeListener,
} = require("./src/helpers/hotkeyManager");
const { ActionEngineManager } = require("./src/helpers/actionEngineManager");
const { BenchmarkManager } = require("./src/helpers/benchmarkManager");
const HardwareDetector = require("./src/helpers/hardwareDetector");
// Loaded here, never inside a handler: a require that fails in the quit path
// once left the app open after it had cancelled its own quit.
const modelManager = require("./src/helpers/modelManagerBridge").default;
const { createBeforeQuitHandler } = require("./src/helpers/quitSequence");
const {
  quitBeforeShutdown,
  quitWhenGnomeAsks,
  quitAfterLogOut,
  endWithTheScreen,
  finishQuit,
} = require("./src/helpers/linuxShutdown");
const { createApiKeySaveFlush } = require("./src/helpers/apiKeySaveFlush");

// Manager instances - initialized after app.whenReady()
let environmentManager = null;
let windowManager = null;
let hotkeyManager = null;
let databaseManager = null;
let clipboardManager = null;
let whisperManager = null;
let parakeetManager = null;
let kokoroManager = null;
let selectionCapture = null;
let readAloudHighlight = null;
let trayManager = null;
let updateManager = null;
let globeKeyManager = null;
let windowsKeyManager = null;
let actionEngineManager = null;
let benchmarkManager = null;
let callManager = null;
let ipcHandlers = null;
let flushApiKeySaves = null;
let sessionHasEnded = () => false;
let startupDone = false;
let globeKeyAlertShown = false;
let cudaAutoUpdateFailed = false;
let cudaAutoUpdateError = null;

// Set up PATH for production builds to find system tools (whisper.cpp, ffmpeg)
function setupProductionPath() {
  if (process.platform === "darwin" && process.env.NODE_ENV !== "development") {
    const commonPaths = [
      "/usr/local/bin",
      "/opt/homebrew/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ];

    const currentPath = process.env.PATH || "";
    const pathsToAdd = commonPaths.filter((p) => !currentPath.includes(p));

    if (pathsToAdd.length > 0) {
      process.env.PATH = `${currentPath}:${pathsToAdd.join(":")}`;
    }
  }
}

// Initialize all managers - called after app.whenReady()
async function initializeManagers() {
  // Set up PATH before initializing managers
  setupProductionPath();

  // Migrate model cache from .cache/Privoca → .cache/PrivateTranscribe (one-time, safe).
  // Awaited so managers never read a half-migrated model cache.
  const { migrateModelDirIfNeeded } = require("./src/helpers/modelDirUtils");
  await migrateModelDirIfNeeded();

  // Now it's safe to call app.getPath() and initialize managers
  debugLogger = require("./src/helpers/debugLogger");
  // Ensure file logging is initialized now that app is ready
  debugLogger.ensureFileLogging();

  if (appResetOutcome) {
    debugLogger.info("App data reset finished", { leftOver: appResetOutcome.survivors });
  }
  if (linuxKeyStoreChoice) {
    debugLogger.info("Key store saved without a keyring", linuxKeyStoreChoice);
  }

  // Before any window exists: no renderer may open the microphone until the
  // user has pressed Allow. Electron grants it by default and Windows never
  // asks a desktop app, so this is the only place that answer is enforced.
  require("./src/helpers/microphoneAccess").install(session.defaultSession);

  // Say plainly when the previous session died, and where the evidence is. A
  // crash the user only experiences as "it closed itself" is otherwise invisible
  // in the logs, which is exactly how the 2026-08-30 one got away.
  try {
    const { collectPreviousCrashes } = require("./src/helpers/crashCapture");
    const crashes = collectPreviousCrashes();
    if (crashes.dumps.length > 0) {
      debugLogger.warn("Crash dumps from a previous session are on disk", {
        directory: crashes.directory,
        dumps: crashes.dumps,
        pruned: crashes.pruned,
      });
    } else {
      debugLogger.debug("No crash dumps from previous sessions", {
        directory: crashes.directory,
      });
    }
  } catch (error) {
    debugLogger.debug("Crash dump check skipped", { error: error.message });
  }

  // Up to 0.23.0, a TEMP path with a space or a letter outside ASCII put temp audio in a
  // folder every account on the PC can read. Remove the audio files this user left
  // there, without holding up startup.
  require("./src/helpers/safeTempDir")
    .removeLegacySharedTemp()
    .then((removed) => {
      if (removed > 0) {
        debugLogger.info("Removed leftover temp audio from the shared temp folder", { removed });
      }
    })
    .catch(() => {});

  // A crash or a killed process leaves its temp audio in the user's own temp
  // folder too, where nothing else ever removes it.
  require("./src/helpers/safeTempDir")
    .removeLeftoverTempAudio()
    .then((removed) => {
      if (removed > 0) {
        debugLogger.info("Removed leftover temp audio from the temp folder", { removed });
      }
    })
    .catch(() => {});

  const analyticsManager = require("./src/helpers/analyticsManager");
  analyticsManager.initialize(process.env.SUPABASE_ANON_KEY || "");

  environmentManager = new EnvironmentManager();
  debugLogger.refreshLogLevel();

  windowManager = new WindowManager();
  hotkeyManager = windowManager.hotkeyManager;
  hotkeyManager.setEnvironmentManager(environmentManager);
  databaseManager = new DatabaseManager();
  actionEngineManager = new ActionEngineManager(databaseManager);
  clipboardManager = new ClipboardManager();
  whisperManager = new WhisperManager();
  // Parakeet model files, plus its engine client (parakeetClient.js). The engine's
  // utility process spawns when a recording starts, never here.
  parakeetManager = new ParakeetManager();
  // Read Aloud (Kokoro TTS). Constructed only — the engine lives in a
  // below-normal-priority utilityProcess (see kokoroClient.js), spawned lazily
  // on the first engine call, and the model is never downloaded implicitly.
  kokoroManager = new KokoroClient();
  // Reads the foreground app's selection for Read Aloud. The PowerShell worker
  // is started eagerly because its ~300ms startup would otherwise land inside
  // the first read's latency budget.
  selectionCapture = new SelectionCapture();
  selectionCapture.start();
  // Not started here: its worker spawns on the first read that has a source
  // window to point at, so an idle app never runs a second PowerShell.
  readAloudHighlight = new ReadAloudHighlight();
  trayManager = new TrayManager();
  updateManager = new UpdateManager();
  updateManager.setBeforeQuitAndInstall(async () => {
    callManager?.shutdown();
    await Promise.allSettled([
      flushApiKeySaves ? flushApiKeySaves() : Promise.resolve(),
      whisperManager ? whisperManager.stopServer() : Promise.resolve(),
      parakeetManager ? parakeetManager.stopServer() : Promise.resolve(),
      modelManager.stopServer(),
    ]);
  });
  globeKeyManager = new GlobeKeyManager();
  windowsKeyManager = new WindowsKeyManager();
  windowManager._windowsKeyManagerRef = windowsKeyManager;

  // Benchmark manager — measures local transcription speed
  const hardwareDetector = new HardwareDetector();
  benchmarkManager = new BenchmarkManager(
    databaseManager,
    whisperManager,
    parakeetManager,
    hardwareDetector
  );

  // Call transcripts (experimental). Nothing listens until a call is started.
  callManager = new CallManager({
    databaseManager,
    whisperManager,
    parakeetManager,
    micWatcher,
    // Development has its own history database, and sound without a call in the
    // database is deleted, so it needs its own sound too.
    callsDir: path.join(
      app.getPath("userData"),
      process.env.NODE_ENV === "development" ? "calls-dev" : "calls"
    ),
    createMic: () =>
      new CallMic({
        ipcMain,
        createWindow: () => windowManager.createCallMicWindow(),
        loadPage: (window, page) => windowManager.loadCallMicPage(window, page),
      }),
    notify: showCallOffer,
    openCallsPage: () => windowManager.openControlPanel({ page: "calls" }),
  });
  callManager.init();
  powerMonitor.on("suspend", () => callManager.stop("suspended"));

  // Set up Globe key error handler on macOS
  if (process.platform === "darwin") {
    globeKeyManager.on("error", (error) => {
      if (globeKeyAlertShown) {
        return;
      }
      globeKeyAlertShown = true;

      const detailLines = [
        error?.message || "Unknown error occurred while starting the Globe listener.",
        "The Globe key shortcut will remain disabled; existing keyboard shortcuts continue to work.",
      ];

      if (process.env.NODE_ENV === "development") {
        detailLines.push(
          "Run `npm run compile:globe` and rebuild the app to regenerate the listener binary."
        );
      } else {
        detailLines.push(
          "Try reinstalling PrivateTranscribe or contact support if the issue persists."
        );
      }

      dialog.showMessageBox({
        type: "warning",
        title: "Globe Hotkey Unavailable",
        message: "PrivateTranscribe could not activate the Globe key hotkey.",
        detail: detailLines.join("\n\n"),
      });
    });
  }

  // Initialize IPC handlers with all managers
  flushApiKeySaves = createApiKeySaveFlush({ ipcMain });
  ipcHandlers = new IPCHandlers({
    environmentManager,
    databaseManager,
    clipboardManager,
    whisperManager,
    parakeetManager,
    kokoroManager,
    selectionCapture,
    readAloudHighlight,
    windowManager,
    updateManager,
    windowsKeyManager,
    actionEngineManager,
    benchmarkManager,
    callManager,
    getCudaAutoUpdateState: () => ({
      failed: cudaAutoUpdateFailed,
      error: cudaAutoUpdateError,
    }),
    clearCudaAutoUpdateFailure: () => {
      cudaAutoUpdateFailed = false;
      cudaAutoUpdateError = null;
    },
  });
}

let callOffer = null;

/** Windows drops a notification's click when nothing holds on to it. */
function showCallOffer({ title, body, onClick }) {
  // A test run must not react to a call the developer is in.
  if (isDiagFlagEnabled("PRIVATETRANSCRIBE_DIAG_DISABLE_CALL_OFFERS")) return;
  if (!Notification.isSupported()) return;
  callOffer?.close();
  callOffer = new Notification({ title, body });
  callOffer.on("click", onClick);
  callOffer.show();
}

async function autoUpdateCudaBinaryIfNeeded() {
  if (!whisperManager) return;

  try {
    if (!whisperManager.wasCudaPreviouslyInstalled()) {
      return;
    }

    const migrationResult = await whisperManager.migrateLegacyCudaBinary();
    if (migrationResult?.migrated) {
      await whisperManager.invalidateServerCache({ stopRunningServer: true });
    }

    if (whisperManager.isCudaBinaryUpToDate()) {
      cudaAutoUpdateFailed = false;
      cudaAutoUpdateError = null;
      // Checking the engine's signatures reads about 1 GB and takes seconds;
      // start it now so the first dictation finds the verdict ready.
      whisperManager.prepareCudaEngineCheck();
      return;
    }

    debugLogger.info("Startup CUDA auto-update: outdated binary detected, downloading silently");
    const result = await whisperManager.downloadGpuBinary();
    if (result?.success) {
      await whisperManager.invalidateServerCache({ stopRunningServer: true });
      cudaAutoUpdateFailed = false;
      cudaAutoUpdateError = null;
      debugLogger.info("Startup CUDA auto-update: download succeeded");
      return;
    }

    cudaAutoUpdateFailed = true;
    cudaAutoUpdateError = result?.error || "Unknown CUDA auto-update failure";
    debugLogger.warn("Startup CUDA auto-update failed", {
      error: cudaAutoUpdateError,
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    cudaAutoUpdateFailed = true;
    cudaAutoUpdateError = errorMessage;
    debugLogger.warn("Startup CUDA auto-update threw an error", {
      error: errorMessage,
    });
  }
}

function getAutoStartPreferencesPath() {
  return path.join(app.getPath("userData"), "auto-start-preferences.json");
}

function readAutoStartLaunchMode() {
  try {
    const raw = fs.readFileSync(getAutoStartPreferencesPath(), "utf8");
    const parsed = JSON.parse(raw);
    return normalizeAutoStartLaunchMode(parsed?.launchMode);
  } catch {
    return DEFAULT_AUTO_START_LAUNCH_MODE;
  }
}

function getLoginLaunchMode() {
  const loginArg = process.argv.find((arg) => arg === "--launch-at-login");
  if (!loginArg) {
    return null;
  }

  const modeArg = process.argv.find((arg) => arg.startsWith("--startup-mode="));
  const mode = modeArg ? modeArg.split("=").slice(1).join("=") : readAutoStartLaunchMode();
  return normalizeAutoStartLaunchMode(mode);
}

// Main application startup
async function startApp() {
  // Initialize all managers now that app is ready
  await initializeManagers();
  quitBeforeShutdown({ app, powerMonitor, logger: debugLogger });
  void quitWhenGnomeAsks({ app, logger: debugLogger });
  sessionHasEnded = quitAfterLogOut({ app, logger: debugLogger });
  endWithTheScreen({
    app,
    saveSettings: () => session.defaultSession.flushStorageData(),
    logger: debugLogger,
  });

  const autoStartLaunchMode = readAutoStartLaunchMode();
  const loginLaunchMode = getLoginLaunchMode();

  // Set auto-start on first run (default: enabled, tray-only at login).
  // Packaged builds only. `npm run dev` runs bare electron.exe out of node_modules, so
  // registering here points the Run key at the checkout: Windows then launches the dev
  // copy at login with the Electron atom icon and whatever version is on disk. Dev shares
  // userData with the install, so the marker file has to stay unwritten too — otherwise
  // the first dev run consumes the install's one shot at the default.
  // PRIVATETRANSCRIBE_DIAG_DISABLE_FIRST_RUN_AUTO_START skips it, so an e2e run against a
  // packaged build with a throwaway profile never reads or writes the user's Run key.
  try {
    const flagPath = path.join(app.getPath("userData"), ".autostart-initialized");
    if (
      app.isPackaged &&
      !isDiagFlagEnabled("PRIVATETRANSCRIBE_DIAG_DISABLE_FIRST_RUN_AUTO_START") &&
      !fs.existsSync(flagPath)
    ) {
      const autoStartLaunchOptions = buildAutoStartLaunchOptions({
        platform: process.platform,
        isPackaged: app.isPackaged,
        execPath: process.execPath,
        appPath: app.getAppPath(),
        launchMode: autoStartLaunchMode,
      });

      // What the OS will really do with this executable at login. On Windows that has to
      // come from the registry: getLoginItemSettings reports executableWillLaunchAtLogin
      // true with no Run entry present, and launchItems omits quoted paths entirely — so
      // both of Electron's answers about our own entry are wrong.
      const readAutoStartState = () => {
        // Linux has no login item in Electron; the app's own XDG autostart file is the
        // state. An entry the desktop switched off counts as the user's decision.
        if (process.platform === "linux") {
          const state = linuxAutoStart.readAutostartState();
          return { approval: state.registered ? state.enabled : null, enabled: state.enabled };
        }
        if (process.platform === "win32") {
          const state = readAutoStartRegistryState({ execPath: process.execPath });
          if (state) {
            return {
              approval: state.registered ? state.approved : null,
              enabled: registryAutoStartEnabled(state),
            };
          }
        }
        const loginSettings = app.getLoginItemSettings(autoStartLaunchOptions);
        return {
          approval: getAutoStartApprovalState(loginSettings, process.execPath),
          enabled: resolveAutoStartEnabled(loginSettings, process.platform),
        };
      };

      // Never overrule a decision the user already made in Task Manager or Windows
      // Settings. An existing Run entry — approved or disabled — means this machine has
      // been set up before, even if our marker file was lost (reinstall, data reset).
      const existingApproval = readAutoStartState().approval;

      // Another copy of the app that still owns our Run value keeps it: a test build or a
      // second install must not take login away from the copy the user actually starts.
      // The machine already starts PrivateTranscribe at login, so the default counts as done.
      const otherRunValueOwner =
        process.platform === "win32" && existingApproval === null
          ? findOtherRunValueOwner({ execPath: process.execPath, valueName: APP_ID })
          : null;

      let defaultApplied = true;
      if (otherRunValueOwner) {
        debugLogger.debug("Skipping first-run auto-start default: another copy owns login", {
          owner: otherRunValueOwner,
        });
      } else if (
        existingApproval === null &&
        process.platform === "linux" &&
        !linuxAutoStart.FIRST_RUN_DEFAULT_ENABLED
      ) {
        // Recorded as done, so the one-shot runs once and logs nothing.
        debugLogger.debug("First-run auto-start default is off on Linux");
      } else if (existingApproval === null && process.platform === "linux") {
        linuxAutoStart.setAutostartEnabled(true, {
          launchMode: autoStartLaunchMode,
          command: linuxAutoStart.launchCommand({
            execPath: process.execPath,
            isPackaged: app.isPackaged,
            appPath: app.getAppPath(),
          }),
        });
        defaultApplied = readAutoStartState().enabled;
        if (!defaultApplied) {
          debugLogger.warn("First-run auto-start default did not stick", {
            launchMode: autoStartLaunchMode,
          });
        }
      } else if (existingApproval === null) {
        app.setLoginItemSettings(
          buildAutoStartSetOptions({
            enabled: true,
            startupApproved: true,
            platform: process.platform,
            isPackaged: app.isPackaged,
            execPath: process.execPath,
            appPath: app.getAppPath(),
            launchMode: autoStartLaunchMode,
          })
        );

        // setLoginItemSettings is fire-and-forget: it never reports a rejected registry
        // write, and security software routinely blocks unsigned apps from touching the
        // Run key. Read the state back — the marker is a one-shot, so writing it after a
        // failed write means the app silently never starts at login and never retries.
        defaultApplied = readAutoStartState().enabled;
        if (!defaultApplied) {
          debugLogger.warn("First-run auto-start default did not stick", {
            launchMode: autoStartLaunchMode,
          });
        }
      } else {
        debugLogger.debug("Skipping first-run auto-start default", {
          existingApproval,
        });
      }

      // Only burn the one-shot once the default is actually recorded, so a blocked write
      // is retried on the next launch instead of being mistaken for a user's choice.
      if (defaultApplied) {
        fs.writeFileSync(flagPath, "1");
      }
    }
  } catch {
    // Non-fatal — skip if userData isn't ready yet
  }

  // Claim the per-user Start Menu shortcut before the first toast notification, otherwise
  // Windows writes its own and drops the last character of the name. Packaged only: in dev
  // process.execPath is electron.exe, and pointing a PrivateTranscribe shortcut at it is
  // exactly what poisons the app-resolver cache.
  if (process.platform === "win32" && app.isPackaged) {
    try {
      ensureStartMenuShortcut({
        appDataPath: app.getPath("appData"),
        appName: APP_NAME,
        exePath: process.execPath,
        appUserModelId: APP_ID,
      });
    } catch (error) {
      debugLogger.debug("Start Menu shortcut refresh failed (non-fatal)", {
        error: error.message,
      });
    }
  }

  // In development, add a small delay to let Vite start properly
  if (process.env.NODE_ENV === "development") {
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }

  // On macOS, set activation policy to allow dock icon to be shown/hidden dynamically
  // The dock icon visibility is managed by WindowManager based on control panel state
  if (process.platform === "darwin") {
    app.setActivationPolicy("regular");
  }

  // Probe the CPU topology once, in the background, so nothing has to ask for it
  // on a UI path. The Windows probe spawns PowerShell and takes over a second;
  // it used to run synchronously the first time Settings mounted, freezing the
  // whole main process while it did.
  const { warmCpuTopology } = require("./src/helpers/cpuThreads");
  warmCpuTopology().catch(() => {
    // Falls back to an estimate on its own; never fatal.
  });

  // Initialize Whisper manager at startup (don't await to avoid blocking).
  // Startup init only applies config (idle timeout / force CPU) and dependency checks.
  // whisper-server starts on first transcription or explicit server action.
  const whisperSettings = {
    localTranscriptionProvider: process.env.LOCAL_TRANSCRIPTION_PROVIDER || "",
    whisperModel: process.env.LOCAL_WHISPER_MODEL,
    whisperForceCpu: process.env.WHISPER_FORCE_CPU === "true",
    whisperServerIdleTimeoutMinutes: (() => {
      // Important: "0" is a valid value (disable idle auto-stop), so we can't use a truthy check.
      if (process.env.WHISPER_SERVER_IDLE_TIMEOUT_MINUTES === undefined) return undefined;
      const raw = parseInt(process.env.WHISPER_SERVER_IDLE_TIMEOUT_MINUTES, 10);
      return Number.isFinite(raw) && raw >= 0 ? raw : undefined;
    })(),
  };
  whisperManager.initializeAtStartup(whisperSettings).catch((err) => {
    // Whisper not being available at startup is not critical
    debugLogger.debug("Whisper startup init error (non-fatal)", { error: err.message });
  });

  // Parakeet loads its model on record start, never at app start; only the
  // persisted idle timeout is applied here.
  const parakeetIdleMinutes = parseInt(process.env.PARAKEET_SERVER_IDLE_TIMEOUT_MINUTES, 10);
  if (Number.isFinite(parakeetIdleMinutes) && parakeetIdleMinutes >= 0) {
    parakeetManager.setServerIdleTimeoutMinutes(parakeetIdleMinutes);
  }

  // Pre-warm llama-server if local reasoning is configured
  // Settings can be provided via environment variables:
  // - REASONING_PROVIDER=local to enable local reasoning
  // - LOCAL_REASONING_MODEL=qwen3-8b-q4_k_m (or another model ID)
  if (process.env.REASONING_PROVIDER === "local" && process.env.LOCAL_REASONING_MODEL) {
    const llamaIdleRaw = parseInt(process.env.LLAMA_SERVER_IDLE_TIMEOUT_MINUTES, 10);
    const llamaIdleMinutes =
      Number.isFinite(llamaIdleRaw) && llamaIdleRaw >= 0 ? llamaIdleRaw : undefined;
    if (llamaIdleMinutes !== undefined) {
      modelManager.setServerIdleTimeoutMinutes(llamaIdleMinutes);
    }
    modelManager.prewarmServer(process.env.LOCAL_REASONING_MODEL).catch((err) => {
      debugLogger.debug("llama-server pre-warm error (non-fatal)", { error: err.message });
    });
  }

  // Log paste-helper status on Windows (for debugging bundled dependencies)
  if (process.platform === "win32") {
    debugLogger.debug("Windows paste tool status", clipboardManager.getWindowsPasteStatus());

    // Clear a mute key a previous crash may have left logically held. A helper
    // killed outright never runs its own release, and a stuck modifier would
    // corrupt every keystroke the user types. The muter keeps a marker in
    // userData for as long as a key may be down, and this sends the key-up for
    // the key a leftover marker names.
    try {
      voiceMuter.configure({ userDataPath: app.getPath("userData") });
      voiceMuter.recoverStuckKey().catch((err) => {
        debugLogger.debug("voice mute cleanup failed", { error: err.message });
      });
    } catch (err) {
      debugLogger.debug("voice mute cleanup skipped", { error: err.message });
    }
  }

  // Create windows according to the login launch mode. The mode only decides what
  // happens to the control panel: tray keeps it hidden, minimized parks it in the
  // taskbar, window opens it. The dictation overlay is created on every launch and
  // follows its own visibility policy (shown / snoozed / off), so a login launch
  // ends up with the same floating button a manual launch does. It used to be
  // skipped for tray and minimized logins, which left the user with no overlay
  // until the first hotkey press.
  // A Linux login launch to the tray needs a tray host, or the app would start
  // unreachable. The desktop's host can come up after the app does, so wait a
  // little for one before falling back to a minimised start. Where a minimised
  // start is unsafe (GNOME Wayland), the panel opens instead (#184).
  const needsLinuxTrayHost = process.platform === "linux" && loginLaunchMode === "tray";
  const startLaunchMode = resolveLoginLaunchMode({
    platform: process.platform,
    launchMode: loginLaunchMode,
    trayAvailable:
      !needsLinuxTrayHost ||
      (!isDiagFlagEnabled("PRIVATETRANSCRIBE_DIAG_DISABLE_TRAY") && (await waitForLinuxTrayHost())),
    minimizeAvailable: canStartMinimized({
      ozonePlatform: app.commandLine.getSwitchValue("ozone-platform"),
    }),
  });
  if (startLaunchMode !== loginLaunchMode) {
    debugLogger.info("Login launch: starting in another mode than the one picked", {
      launchMode: loginLaunchMode,
      startLaunchMode,
    });
  }
  const isTrayLoginLaunch = startLaunchMode === "tray";
  const isMinimizedLoginLaunch = startLaunchMode === "minimized";

  if (isDiagFlagEnabled("PRIVATETRANSCRIBE_DIAG_DISABLE_OVERLAY_WINDOW")) {
    debugLogger.warn("[Diagnostics] Skipping dictation overlay window creation");
  } else {
    if (loginLaunchMode) {
      debugLogger.info("Login launch: creating dictation overlay", { launchMode: loginLaunchMode });
    }
    await windowManager.createMainWindow({ initialShowDelayMs: 2000 });
  }

  // Create control panel window
  if (isDiagFlagEnabled("PRIVATETRANSCRIBE_DIAG_DISABLE_CONTROL_PANEL_WINDOW")) {
    debugLogger.warn("[Diagnostics] Skipping control panel window creation");
  } else {
    await windowManager.createControlPanelWindow({
      startHidden: isTrayLoginLaunch,
      startMinimized: isMinimizedLoginLaunch
        ? true
        : startLaunchMode === "window"
          ? false
          : undefined,
    });
  }

  // Set up Windows Push-to-Talk handling. It runs as soon as both windows have
  // loaded, before the tray and the update check: the hotkey is registered by
  // then and the activation mode can be read from the page, and nothing here
  // needs the tray.
  if (process.platform === "win32") {
    if (isDiagFlagEnabled("PRIVATETRANSCRIBE_DIAG_DISABLE_WINDOWS_KEY_LISTENER")) {
      debugLogger.warn("[Diagnostics] Skipping Windows native key listener setup");
    } else {
      setUpWindowsPushToTalk();
    }
  }

  if (process.platform === "linux") {
    setUpLinuxHoldModes();
  }

  // Watch which voice apps are live on the microphone, so auto-mute only fires
  // when a call is actually happening. Only for someone who turned that on: the
  // helper polls the audio sessions every second, and its setting can only be
  // read from a loaded page.
  micWatcher.startIfVoiceMuteOn(windowManager.getHotkeyHostWindow()?.webContents).catch((err) => {
    debugLogger.debug("mic watcher failed to start (non-fatal)", { error: err.message });
  });
  callManager.readOffersFrom(windowManager.getHotkeyHostWindow()?.webContents).catch((err) => {
    debugLogger.debug("could not read whether to offer call transcripts", { error: err.message });
  });

  // If a user previously installed CUDA, keep it in sync silently after app updates.
  autoUpdateCudaBinaryIfNeeded().catch((error) => {
    const errorMessage = error instanceof Error ? error.message : String(error);
    cudaAutoUpdateFailed = true;
    cudaAutoUpdateError = errorMessage;
    debugLogger.warn("Startup CUDA auto-update failed unexpectedly", { error: errorMessage });
  });

  // Track app launch (fire-and-forget, non-fatal)
  const _analyticsManager = require("./src/helpers/analyticsManager");
  _analyticsManager.track("app_launched").catch(() => {});

  // Set up tray
  trayManager.setWindows(windowManager.mainWindow, windowManager.controlPanelWindow);
  trayManager.setWindowManager(windowManager);
  trayManager.setCallManager(callManager);
  trayManager.setCreateControlPanelCallback(() => windowManager.createControlPanelWindow());
  windowManager.setTrayAvailabilityCheck(() => trayManager.canHideToTray());
  if (isDiagFlagEnabled("PRIVATETRANSCRIBE_DIAG_DISABLE_TRAY")) {
    debugLogger.warn("[Diagnostics] Skipping tray creation");
  } else {
    await trayManager.createTray();
    if (isDiagFlagEnabled("PRIVATETRANSCRIBE_DIAG_DISABLE_TRAY_HEALTH_CHECK")) {
      debugLogger.warn("[Diagnostics] Skipping tray health check timers");
    } else {
      trayManager.startHealthCheck();
    }
  }

  // Set windows for update manager and check for updates
  updateManager.setWindows(windowManager.mainWindow, windowManager.controlPanelWindow);
  updateManager.checkForUpdatesOnStartup();

  if (process.platform === "darwin") {
    let globePreparingPress = false;
    let globeReleasePending = false;
    let globePressSequence = 0;
    let globeHoldStartActive = false;

    const globeGestureController = new ActivationGestureController({
      onTap: () => {
        windowManager.sendToggleDictation();
      },
      onHoldStart: () => {
        globeHoldStartActive = true;
        Promise.resolve(windowManager.sendStartDictation())
          .then(() => {
            if (!globeHoldStartActive) {
              windowManager.sendStopDictation();
            }
          })
          .catch((error) => {
            globeHoldStartActive = false;
            windowManager.sendStopDictation();
            debugLogger.warn("[Activation] Failed to start Globe hold dictation", {
              error: error?.message || String(error),
            });
          });
      },
      onHoldEnd: () => {
        globeHoldStartActive = false;
        windowManager.sendStopDictation();
      },
    });

    globeKeyManager.on("globe-down", async () => {
      // Forward to control panel for hotkey capture
      if (isLiveWindow(windowManager.controlPanelWindow)) {
        windowManager.controlPanelWindow.webContents.send("globe-key-pressed");
      }

      // Handle dictation if Globe is the current hotkey
      if (
        hotkeyManager.isSessionHotkeyEnabled() &&
        hotkeyManager.getCurrentHotkey &&
        hotkeyManager.getCurrentHotkey() === "GLOBE"
      ) {
        if (globePreparingPress || globeGestureController.isPressed) {
          return;
        }

        globePreparingPress = true;
        globeReleasePending = false;
        const sequence = ++globePressSequence;
        const activationMode = await windowManager.getActivationMode();
        if (sequence !== globePressSequence) {
          return;
        }

        globeGestureController.setMode(activationMode);
        globeGestureController.keyDown();
        globePreparingPress = false;
        if (globeReleasePending) {
          globeReleasePending = false;
          globeGestureController.keyUp();
        }
      }
    });

    globeKeyManager.on("globe-up", () => {
      if (globePreparingPress) {
        globeReleasePending = true;
      } else {
        globeGestureController.keyUp();
      }
    });

    globeKeyManager.start();
  }
}

/**
 * GNOME on Wayland: in a hold mode the portal reports the dictation key going
 * down and up, and the same gesture controller as on Windows turns that into a
 * tap, a hold or both. Other Linux desktops keep the key in tap mode.
 */
function setUpLinuxHoldModes() {
  const gestureController = new ActivationGestureController({
    mode: "tap",
    ...createWindowsHoldDictation({ windowManager, logger: debugLogger }),
  });
  hotkeyManager.setGnomeHoldHandler(gestureController);
  // Electron reports no screen lock on Linux, and GNOME sends no key-up for a
  // key held across one, so the portal client reports the lock itself.
  hotkeyManager.setGnomeLockHandler(() =>
    discardHeldDictation({ gestureController, windowManager, logger: debugLogger })
  );
  windowManager
    .getActivationMode()
    .then((mode) => gestureController.setMode(mode))
    .catch(() => {});

  ipcMain.on("activation-mode-changed", async (_event, mode) => {
    const activationMode = normalizeActivationMode(mode);
    windowManager.setActivationMode(activationMode);
    hotkeyManager.setActivationMode(activationMode);
    gestureController.setMode(activationMode);
    await hotkeyManager.applyGnomeActivationMode();
  });
}

/**
 * Windows push-to-talk: the native key listener, the tap and hold gestures it
 * drives, and the IPC that changes its key or mode. Called once from startApp,
 * after both windows have loaded.
 */
function setUpWindowsPushToTalk() {
  debugLogger.debug("[Push-to-Talk] Windows Push-to-Talk setup starting");
  let currentActivationMode = "tap";
  const winGestureController = new ActivationGestureController({
    mode: currentActivationMode,
    ...createWindowsHoldDictation({ windowManager, logger: debugLogger }),
  });

  discardDictationOnLock({
    powerMonitor,
    gestureController: winGestureController,
    windowManager,
    logger: debugLogger,
  });

  // Helper to check if hotkey is valid for Windows key listener
  // Supports compound hotkeys like "CommandOrControl+F11"
  const isValidHotkey = (hotkey) => {
    if (!hotkey) return false;
    if (hotkey === "GLOBE") return false; // GLOBE is macOS only
    return true;
  };

  // All three gesture modes require the native listener's key-up detection.
  const needsNativeListener = (hotkey, mode) => {
    return isValidHotkey(hotkey) && shouldUseWindowsNativeListener(hotkey, mode);
  };

  const startNativeListener = (hotkey) => {
    windowsKeyManager.start(hotkey);
    hotkeyManager.setWindowsNativeListenerActive(windowsKeyManager.isListening());
  };

  windowsKeyManager.on("key-down", (key) => {
    debugLogger.debug("[Activation] Key DOWN received", { key });

    if (!hotkeyManager.isSessionHotkeyEnabled()) {
      return;
    }

    winGestureController.keyDown();
  });

  windowsKeyManager.on("key-up", () => {
    debugLogger.debug("[Activation] Key UP received");
    winGestureController.keyUp();
  });

  windowsKeyManager.on("key-cancel", () => {
    debugLogger.debug("[Activation] Key press cancelled by another key");
    winGestureController.discard();
  });

  windowsKeyManager.on("stopped", () => {
    hotkeyManager.setWindowsNativeListenerActive(false);
    winGestureController.cancel();
  });

  windowsKeyManager.on("error", (error) => {
    debugLogger.warn("[Push-to-Talk] Windows key listener error", { error: error.message });
    hotkeyManager.setWindowsNativeListenerActive(false);
    winGestureController.cancel();
    windowManager.setWindowsPushToTalkAvailable(false);
    if (isLiveWindow(windowManager.mainWindow)) {
      // Sent once the listener's own restarts are used up, or at once for a
      // hotkey it cannot watch, or a listener Windows would not run. The
      // overlay tells the user.
      windowManager.mainWindow.webContents.send("windows-ptt-unavailable", {
        reason: "error",
        kind: error.reason || "crashed",
        message: error.message,
      });
    }
  });

  windowsKeyManager.on("unavailable", () => {
    debugLogger.debug("[Activation] Windows key listener not available");
    hotkeyManager.setWindowsNativeListenerActive(false);
    winGestureController.cancel();
    windowManager.setWindowsPushToTalkAvailable(false);
    if (isLiveWindow(windowManager.mainWindow)) {
      windowManager.mainWindow.webContents.send("windows-ptt-unavailable", {
        reason: "binary_not_found",
        message: "Push-to-Talk native listener not available",
      });
    }
  });

  windowsKeyManager.on("ready", () => {
    debugLogger.debug("[Push-to-Talk] WindowsKeyManager is ready and listening");
    markLaunchStage("keyListenerReady");
    hotkeyManager.setWindowsNativeListenerActive(true);
    windowManager.setWindowsPushToTalkAvailable(true);
  });

  const refreshActivationMode = async () => {
    currentActivationMode = await windowManager.getActivationMode();
    windowManager.setActivationMode(currentActivationMode);
    hotkeyManager.setActivationMode(currentActivationMode);
    winGestureController.setMode(currentActivationMode);
    debugLogger.debug("[Push-to-Talk] Refreshed activation mode", {
      activationMode: currentActivationMode,
    });
  };

  // Start the Windows key listener with the current hotkey
  const startWindowsKeyListener = async () => {
    markLaunchStage("keyListenerStartTimer");
    debugLogger.debug("[Push-to-Talk] Checking if should start Windows key listener");
    await refreshActivationMode();
    const currentHotkey = hotkeyManager.getCurrentHotkey();
    debugLogger.debug("[Push-to-Talk] Current state", {
      activationMode: currentActivationMode,
      currentHotkey,
    });

    if (
      hotkeyManager.isSessionHotkeyEnabled() &&
      needsNativeListener(currentHotkey, currentActivationMode)
    ) {
      debugLogger.debug("[Push-to-Talk] Starting Windows key listener", {
        hotkey: currentHotkey,
      });
      startNativeListener(currentHotkey);
    } else {
      debugLogger.debug("[Push-to-Talk] Native listener not needed for this hotkey/mode");
    }
  };

  // Start at once. The control panel restored the saved hotkey before its
  // window was handed back, and the activation mode is read from the loaded
  // page before the listener starts, so a first press already knows whether
  // it is a tap or a hold. This used to wait a fixed 3 seconds on a timer.
  // The launch stage keeps its old name so before-and-after runs compare.
  startWindowsKeyListener().catch((error) => {
    debugLogger.warn("[Push-to-Talk] Could not start the key listener", {
      error: error?.message || String(error),
    });
  });

  // Listen for activation mode changes from renderer
  ipcMain.on("activation-mode-changed", async (_event, mode) => {
    debugLogger.debug("[Push-to-Talk] IPC: Activation mode changed", { mode });
    currentActivationMode = normalizeActivationMode(mode);
    windowManager.setActivationMode(currentActivationMode);
    hotkeyManager.setActivationMode(currentActivationMode);
    winGestureController.setMode(currentActivationMode);

    const currentHotkey = hotkeyManager.getCurrentHotkey();
    hotkeyManager.setWindowsNativeListenerActive(false);
    windowsKeyManager.stop();
    if (
      hotkeyManager.isSessionHotkeyEnabled() &&
      needsNativeListener(currentHotkey, currentActivationMode)
    ) {
      debugLogger.debug("[Push-to-Talk] Starting listener", { hotkey: currentHotkey });
      startNativeListener(currentHotkey);
    }
  });

  // Listen for hotkey changes from renderer
  ipcMain.on("hotkey-changed", async (_event, hotkey) => {
    debugLogger.debug("[Push-to-Talk] IPC: Hotkey changed", { hotkey });
    winGestureController.cancel();
    hotkeyManager.setWindowsNativeListenerActive(false);
    windowsKeyManager.stop();
    if (
      hotkeyManager.isSessionHotkeyEnabled() &&
      needsNativeListener(hotkey, currentActivationMode)
    ) {
      debugLogger.debug("[Push-to-Talk] Starting listener for new hotkey", { hotkey });
      startNativeListener(hotkey);
    }
  });
}

// App event handlers
if (gotSingleInstanceLock) {
  app.on("second-instance", async (_event, commandLine = []) => {
    // A duplicate login launch is not a request to open the app. Keep the
    // current tray/minimized/visible state; explicit manual launches still open it.
    if (commandLine.includes("--launch-at-login")) return;
    await app.whenReady();
    if (!windowManager) {
      return;
    }

    if (isLiveWindow(windowManager.controlPanelWindow)) {
      if (windowManager.controlPanelWindow.isMinimized()) {
        windowManager.controlPanelWindow.restore();
      }
      windowManager.controlPanelWindow.show();
      windowManager.controlPanelWindow.focus();
    } else {
      await windowManager.openControlPanel();
    }

    if (isLiveWindow(windowManager.mainWindow)) {
      windowManager.enforceMainWindowOnTop();
    }
  });

  // Quitting while startup is still in flight destroys the windows mid-load, so
  // the pending loadFile()/loadURL() rejects with ERR_FAILED. That is an ordinary
  // shutdown, not a crash, and it must never raise a modal error box —
  // showErrorBox blocks the main process, so the app then hangs instead of exiting.
  let isShuttingDown = false;
  app.on("before-quit", () => {
    isShuttingDown = true;
  });

  app.whenReady().then(() => {
    // A reset that left anything behind says exactly what, instead of
    // starting fresh as if it had all gone.
    if (appResetOutcome?.survivors.length > 0) {
      const { describeResetLeftovers } = require("./src/helpers/appReset");
      void dialog.showMessageBox({
        type: "warning",
        title: "PrivateTranscribe",
        message: "The reset could not remove everything",
        detail: describeResetLeftovers(appResetOutcome.survivors),
        buttons: ["OK"],
      });
    }

    const started = () => {
      startupDone = true;
    };
    startApp().then(started, (error) => {
      logMainError("Failed to start app:", error);
      if (isShuttingDown) {
        app.exit(0);
        return;
      }
      dialog.showErrorBox(
        "PrivateTranscribe Startup Error",
        `Failed to start the application:\n\n${error.message}\n\nPlease report this issue.`
      );
      app.exit(1);
    });
  });

  app.on("window-all-closed", () => {
    // Don't quit when all windows are closed — app lives in system tray
    // On all platforms, the user can restore the control panel from the tray icon
    // To actually quit, user must use tray menu → Quit or Cmd/Ctrl+Q
  });

  app.on("browser-window-focus", (event, window) => {
    // Only apply always-on-top to the dictation window, not the control panel
    if (windowManager && isLiveWindow(windowManager.mainWindow)) {
      // Check if the focused window is the dictation window
      if (window === windowManager.mainWindow) {
        windowManager.enforceMainWindowOnTop();
      }
    }

    // Control panel doesn't need any special handling on focus
    // It should behave like a normal window
  });

  app.on("activate", () => {
    // On macOS, re-create windows when dock icon is clicked
    if (BrowserWindow.getAllWindows().length === 0) {
      if (windowManager) {
        windowManager.createMainWindow();
        windowManager.createControlPanelWindow();
      }
    } else {
      // Show control panel when dock icon is clicked (most common user action)
      if (windowManager && isLiveWindow(windowManager.controlPanelWindow)) {
        // Ensure dock icon is visible when control panel opens
        if (process.platform === "darwin" && app.dock) {
          app.dock.show();
        }
        if (windowManager.controlPanelWindow.isMinimized()) {
          windowManager.controlPanelWindow.restore();
        }
        windowManager.controlPanelWindow.show();
        windowManager.controlPanelWindow.focus();
      } else if (windowManager) {
        // If control panel doesn't exist, create it
        windowManager.createControlPanelWindow();
      }

      // Ensure dictation panel maintains its always-on-top status
      if (windowManager && isLiveWindow(windowManager.mainWindow)) {
        windowManager.enforceMainWindowOnTop();
      }
    }
  });

  // The first before-quit is cancelled so the engine servers can stop before the
  // process exits. Without that, whisper-server, the Parakeet host and
  // llama-server become orphan processes that survive past the app quit. The
  // sequence lives in quitSequence.js, which catches every step: one that throws
  // must never leave the app open after its quit was cancelled.
  app.on(
    "before-quit",
    createBeforeQuitHandler({
      // quit() fires before-quit again, and the handler lets it through.
      quit: () => finishQuit({ app, sessionHasEnded: sessionHasEnded(), startupDone }),
      isInstalling: () => Boolean(updateManager && updateManager.isInstalling),
      logError: logMainError,
      logDebug: (...args) => debugLogger && debugLogger.debug(...args),
      steps: [
        ["tray health check", () => trayManager && trayManager.stopHealthCheck()],
        [
          "global shortcuts",
          () => (hotkeyManager ? hotkeyManager.unregisterAll() : globalShortcut.unregisterAll()),
        ],
        ["Globe key listener", () => globeKeyManager && globeKeyManager.stop()],
        ["Windows key listener", () => windowsKeyManager && windowsKeyManager.stop()],
        [
          "Agent Mode hotkey",
          () =>
            ipcHandlers && ipcHandlers.agentModeHotkey && ipcHandlers.agentModeHotkey.unregister(),
        ],
        ["call transcript", () => callManager && callManager.shutdown()],
        ["selection capture", () => selectionCapture && selectionCapture.stop()],
        ["Read Aloud highlight", () => readAloudHighlight && readAloudHighlight.stop()],
        ["update manager", () => updateManager && updateManager.cleanup()],
      ],
      stops: [
        ["whisper-server", () => whisperManager && whisperManager.stopServer()],
        ["Parakeet host", () => parakeetManager && parakeetManager.stopServer()],
        ["llama-server", () => modelManager.stopServer()],
        ["unsaved API keys", () => flushApiKeySaves && flushApiKeySaves()],
        // Let go of a call's mute key before exiting. The helper would also let
        // go when its stdin closes, but only a release seen here deletes the
        // held-key marker, so the next start does not send a key-up for nothing.
        ["mute key", () => voiceMuter.release()],
      ],
    })
  );

  // With the handler's own marks these two show, in a debug log, whether a quit
  // that stalled got past Electron's own shutdown events.
  app.on("will-quit", () => debugLogger && debugLogger.debug("Quit: will-quit"));
  app.on("quit", (_event, exitCode) => {
    if (debugLogger) debugLogger.debug("Quit: quit", { exitCode });
  });
}

const { autoUpdater } = require("electron-updater");
const { app } = require("electron");
const { existsSync } = require("fs");
const debugLogger = require("./helpers/debugLogger");
const { OFFICIAL_BUILD_FIELD, isOfficialBuild } = require("./helpers/officialBuild");
const { resolveUpdateRuntime } = require("./helpers/updateRuntime");

const UNOFFICIAL_BUILD_MESSAGE =
  "Updates are off in copies built from source. Official builds are at privatetranscribe.com.";

class UpdateManager {
  constructor() {
    this.mainWindow = null;
    this.controlPanelWindow = null;
    this.updateAvailable = false;
    this.updateDownloaded = false;
    // The release whose installer is on disk. electron-updater installs that
    // file, whatever a later check found.
    this.downloadedVersion = null;
    this.lastUpdateInfo = null;
    this.isInstalling = false;
    this.isDownloading = false;
    this.eventListeners = [];
    this.beforeQuitAndInstall = null;
    this.updateRuntime = null;

    this.setupAutoUpdater();
  }

  setWindows(mainWindow, controlPanelWindow) {
    this.mainWindow = mainWindow;
    this.controlPanelWindow = controlPanelWindow;
  }

  setBeforeQuitAndInstall(callback) {
    this.beforeQuitAndInstall = callback;
  }

  setupAutoUpdater() {
    this.updateRuntime = resolveUpdateRuntime({
      isDevelopment: process.env.NODE_ENV === "development",
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      configExists: existsSync,
    });

    // An installer built from source is packaged and carries app-update.yml too,
    // so only the official-build flag may let a copy follow the update feed.
    if (!isOfficialBuild()) {
      this.updateRuntime = {
        ...this.updateRuntime,
        automaticUpdatesAvailable: false,
        message: UNOFFICIAL_BUILD_MESSAGE,
      };
      debugLogger.info(
        `Auto-updater off: package.json has no ${OFFICIAL_BUILD_FIELD} flag, so this copy was built from source`
      );
      return;
    }

    if (!this.updateRuntime.automaticUpdatesAvailable) {
      console.warn(`Auto-updater unavailable: ${this.updateRuntime.message}`);
      return;
    }

    // Configure update feed URL
    // This points to the update manifest hosted on our CDN (Cloudflare R2 or similar).
    // The manifest (latest.yml) and installer files must be uploaded there.
    const UPDATE_FEED_URL = "https://updates.privatetranscribe.com/win";

    autoUpdater.setFeedURL({
      provider: "generic",
      url: UPDATE_FEED_URL,
      useMultipleRangeRequest: false,
    });

    // Disable auto-download - let user control when to download
    autoUpdater.autoDownload = false;

    // Enable auto-install on quit - if user ignores update and quits normally,
    // the update will install automatically (best UX)
    // User can also manually trigger install with "Install & Restart" button
    autoUpdater.autoInstallOnAppQuit = true;

    // Enable logging in production for debugging (logs are user-accessible)
    autoUpdater.logger = console;

    // Set up event handlers
    this.setupEventHandlers();
  }

  setupEventHandlers() {
    const handlers = {
      "checking-for-update": () => {
        this.notifyRenderers("checking-for-update");
      },
      "update-available": (info) => {
        this.updateAvailable = true;
        // A newer release than the one downloaded needs its own download, or
        // Install would run the older file under the newer version's name.
        if (this.updateDownloaded && info?.version && info.version !== this.downloadedVersion) {
          this.updateDownloaded = false;
        }
        if (info) {
          this.lastUpdateInfo = {
            version: info.version,
            releaseDate: info.releaseDate,
            releaseNotes: info.releaseNotes,
            files: info.files,
          };
        }
        this.notifyRenderers("update-available", info);
      },
      "update-not-available": (info) => {
        // The feed no longer offers the release downloaded earlier, as when a
        // release is pulled, so it must not install itself when the app quits.
        // downloadedVersion, not updateDownloaded: a newer release found since
        // clears the ready state but leaves the older file on disk.
        if (this.downloadedVersion || this.updateDownloaded) {
          autoUpdater.autoInstallOnAppQuit = false;
        }
        this.updateAvailable = false;
        this.updateDownloaded = false;
        this.downloadedVersion = null;
        this.isDownloading = false;
        this.lastUpdateInfo = null;
        this.notifyRenderers("update-not-available", info);
      },
      error: (err) => {
        console.error("❌ Auto-updater error:", err);
        this.isDownloading = false;
        this.notifyRenderers("update-error", err);
      },
      "download-progress": (progressObj) => {
        console.log(
          `📥 Download progress: ${progressObj.percent.toFixed(2)}% (${(progressObj.transferred / 1024 / 1024).toFixed(2)}MB / ${(progressObj.total / 1024 / 1024).toFixed(2)}MB)`
        );
        this.notifyRenderers("update-download-progress", progressObj);
      },
      "update-downloaded": (info) => {
        console.log("✅ Update downloaded successfully:", info?.version);
        this.updateDownloaded = true;
        this.downloadedVersion = info?.version || null;
        autoUpdater.autoInstallOnAppQuit = true;
        this.isDownloading = false;
        if (info) {
          this.lastUpdateInfo = {
            version: info.version,
            releaseDate: info.releaseDate,
            releaseNotes: info.releaseNotes,
            files: info.files,
          };
        }
        this.notifyRenderers("update-downloaded", info);
      },
    };

    // Register and track event listeners for cleanup
    Object.entries(handlers).forEach(([event, handler]) => {
      autoUpdater.on(event, handler);
      this.eventListeners.push({ event, handler });
    });
  }

  notifyRenderers(channel, data) {
    if (this.mainWindow && !this.mainWindow.isDestroyed() && this.mainWindow.webContents) {
      this.mainWindow.webContents.send(channel, data);
    }
    if (
      this.controlPanelWindow &&
      !this.controlPanelWindow.isDestroyed() &&
      this.controlPanelWindow.webContents
    ) {
      this.controlPanelWindow.webContents.send(channel, data);
    }
  }

  async checkForUpdates() {
    try {
      if (!this.updateRuntime.automaticUpdatesAvailable) {
        return {
          updateAvailable: false,
          ...this.updateRuntime,
        };
      }

      console.log("🔍 Checking for updates...");
      const result = await autoUpdater.checkForUpdates();

      if (result?.isUpdateAvailable && result?.updateInfo) {
        console.log("📋 Update available:", result.updateInfo.version);
        console.log(
          "📦 Download size:",
          result.updateInfo.files?.map((f) => `${(f.size / 1024 / 1024).toFixed(2)}MB`).join(", ")
        );
        return {
          updateAvailable: true,
          version: result.updateInfo.version,
          releaseDate: result.updateInfo.releaseDate,
          files: result.updateInfo.files,
          releaseNotes: result.updateInfo.releaseNotes,
        };
      } else {
        console.log("✅ Already on latest version");
        return {
          updateAvailable: false,
          message: "You are running the latest version",
        };
      }
    } catch (error) {
      console.error("❌ Update check error:", error);
      throw error;
    }
  }

  async downloadUpdate() {
    try {
      if (!this.updateRuntime.automaticUpdatesAvailable) {
        return {
          success: false,
          ...this.updateRuntime,
        };
      }

      if (this.isDownloading) {
        return {
          success: true,
          message: "Download already in progress",
        };
      }

      if (this.updateDownloaded) {
        return {
          success: true,
          message: "Update already downloaded. Ready to install.",
        };
      }

      this.isDownloading = true;
      console.log("📥 Starting update download...");
      await autoUpdater.downloadUpdate();
      console.log("📥 Download initiated successfully");

      return { success: true, message: "Update download started" };
    } catch (error) {
      this.isDownloading = false;
      console.error("❌ Update download error:", error);
      throw error;
    }
  }

  async installUpdate() {
    try {
      if (!this.updateRuntime.automaticUpdatesAvailable) {
        return {
          success: false,
          ...this.updateRuntime,
        };
      }

      if (!this.updateDownloaded) {
        return {
          success: false,
          message: "No update available to install",
        };
      }

      if (this.isInstalling) {
        return {
          success: false,
          message: "Update installation already in progress",
        };
      }

      this.isInstalling = true;
      console.log("🔄 Installing update and restarting...");

      if (typeof this.beforeQuitAndInstall === "function") {
        await this.beforeQuitAndInstall();
      }

      // Do NOT emit "before-quit" manually — the handler calls event.preventDefault()
      // which crashes if the event object is missing. autoUpdater.quitAndInstall()
      // triggers the proper app shutdown flow which fires before-quit with a real event.
      setTimeout(() => {
        try {
          const isSilent = process.platform === "win32";
          autoUpdater.quitAndInstall(isSilent, true);
        } catch (error) {
          this.isInstalling = false;
          console.error("❌ Update installation error:", error);
        }
      }, 100);

      return { success: true, message: "Update installation started" };
    } catch (error) {
      this.isInstalling = false;
      console.error("❌ Update installation error:", error);
      throw error;
    }
  }

  async getAppVersion() {
    try {
      const { app } = require("electron");
      const buildType = this.updateRuntime?.isDevelopment
        ? "development"
        : // On Linux, a copy run from source is unpacked too. An AppImage is
          // packaged, so it keeps the installed label.
          this.updateRuntime?.manualInstallRequired ||
            (this.updateRuntime?.systemUpdates === false && !app.isPackaged)
          ? "unpacked"
          : "installed";

      return { version: app.getVersion(), buildType };
    } catch (error) {
      console.error("❌ Error getting app version:", error);
      throw error;
    }
  }

  async getUpdateStatus() {
    try {
      return {
        updateAvailable: this.updateAvailable,
        updateDownloaded: this.updateDownloaded,
        ...this.updateRuntime,
      };
    } catch (error) {
      console.error("❌ Error getting update status:", error);
      throw error;
    }
  }

  async getUpdateInfo() {
    try {
      return this.lastUpdateInfo;
    } catch (error) {
      console.error("❌ Error getting update info:", error);
      throw error;
    }
  }

  checkForUpdatesOnStartup() {
    if (this.updateRuntime.automaticUpdatesAvailable) {
      setTimeout(() => {
        console.log("🔄 Checking for updates on startup...");
        autoUpdater.checkForUpdates().catch((err) => {
          console.error("Startup update check failed:", err);
        });
      }, 3000);
    }
  }

  cleanup() {
    this.eventListeners.forEach(({ event, handler }) => {
      autoUpdater.removeListener(event, handler);
    });
    this.eventListeners = [];
  }
}

module.exports = UpdateManager;

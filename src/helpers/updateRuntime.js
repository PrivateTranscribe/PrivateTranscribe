const path = require("path");

const MANUAL_INSTALL_URL = "https://privatetranscribe.com/download/windows";

// On Linux the system's package manager updates the app, not electron-updater:
// the .deb adds PrivateTranscribe's apt repository, so Software Updater offers
// new versions with the rest of the system (#197). The Windows feed is never
// asked from Linux.
const LINUX_APT_MESSAGE = "Updates arrive through Software Updater";
const LINUX_NO_UPDATES_MESSAGE =
  "This copy does not update itself. Install the .deb package to get updates through Software Updater.";

function resolveUpdateRuntime({
  isDevelopment,
  isPackaged,
  resourcesPath,
  configExists,
  platform = process.platform,
  appImagePath = process.env.APPIMAGE,
}) {
  if (isDevelopment) {
    return {
      automaticUpdatesAvailable: false,
      isDevelopment: true,
      manualInstallRequired: false,
      message: "Update checks are disabled in development mode",
    };
  }

  if (platform === "linux") {
    // An AppImage sits outside the package manager.
    const fromPackage = Boolean(isPackaged && !appImagePath);
    return {
      automaticUpdatesAvailable: false,
      isDevelopment: false,
      manualInstallRequired: false,
      systemUpdates: fromPackage,
      message: fromPackage ? LINUX_APT_MESSAGE : LINUX_NO_UPDATES_MESSAGE,
    };
  }

  const updateConfigPath = resourcesPath ? path.join(resourcesPath, "app-update.yml") : null;
  const hasUpdateConfig = Boolean(isPackaged && updateConfigPath && configExists(updateConfigPath));

  if (!hasUpdateConfig) {
    return {
      automaticUpdatesAvailable: false,
      isDevelopment: false,
      manualInstallRequired: true,
      manualInstallUrl: MANUAL_INSTALL_URL,
      message:
        "This copy cannot update itself because it was not installed with the official installer. Download and run the official installer once to restore automatic updates.",
    };
  }

  return {
    automaticUpdatesAvailable: true,
    isDevelopment: false,
    manualInstallRequired: false,
    updateConfigPath,
  };
}

module.exports = {
  LINUX_APT_MESSAGE,
  LINUX_NO_UPDATES_MESSAGE,
  MANUAL_INSTALL_URL,
  resolveUpdateRuntime,
};

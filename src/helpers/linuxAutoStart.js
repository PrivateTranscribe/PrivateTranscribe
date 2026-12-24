// Start at login on Linux, through an XDG autostart entry.
//
// Electron's setLoginItemSettings covers Windows and macOS only. Linux desktops
// (GNOME, KDE, Xfce, Cinnamon...) start every `.desktop` file found in
// $XDG_CONFIG_HOME/autostart at login, so the app writes and removes its own.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { normalizeAutoStartLaunchMode } = require("./autoStartLoginItemSettings");

const ENTRY_FILE_NAME = "privatetranscribe.desktop";

// Whether the first packaged launch on Linux turns start at login on, as Windows does.
// Off until that is decided: nothing writes an autostart entry the user did not ask for.
const FIRST_RUN_DEFAULT_ENABLED = false;

function autostartDir(env = process.env, homedir = os.homedir()) {
  const configHome =
    env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
      ? env.XDG_CONFIG_HOME
      : path.join(homedir, ".config");
  return path.join(configHome, "autostart");
}

function autostartEntryPath(options = {}) {
  return path.join(autostartDir(options.env, options.homedir), ENTRY_FILE_NAME);
}

// The packaged binary is "<name>-app", started by a launcher script under the
// app's own name that picks XWayland on GNOME (scripts/lib/linux-launcher.js).
const WRAPPED_BINARY_SUFFIX = "-app";

/**
 * What starts the app again: the launcher when there is one, since starting
 * the binary itself skips XWayland on GNOME and dictation can't paste.
 */
function launcherPath(execPath, exists = fs.existsSync) {
  if (!execPath.endsWith(WRAPPED_BINARY_SUFFIX)) return execPath;
  const launcher = execPath.slice(0, -WRAPPED_BINARY_SUFFIX.length);
  return exists(launcher) ? launcher : execPath;
}

/**
 * The command a login should run. An AppImage runs from a mount point that
 * changes every launch, so it registers the AppImage file itself ($APPIMAGE).
 * A dev run registers Electron plus the app path, as `electron .` does.
 */
function launchCommand({
  execPath,
  env = process.env,
  isPackaged = true,
  appPath = "",
  exists = fs.existsSync,
}) {
  if (env.APPIMAGE) return [env.APPIMAGE];
  if (!isPackaged && appPath) return [execPath, appPath];
  return [launcherPath(execPath, exists)];
}

// Desktop Entry Exec quoting: wrap in double quotes and escape ", `, $ and \.
function quoteExecArg(arg) {
  const value = String(arg);
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `"${value.replace(/(["`$\\])/g, "\\$1")}"`;
}

function buildAutostartEntry({ command, launchMode }) {
  const args = [
    ...command,
    "--launch-at-login",
    `--startup-mode=${normalizeAutoStartLaunchMode(launchMode)}`,
  ];
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=PrivateTranscribe",
    "Comment=Start PrivateTranscribe when you log in",
    // Removing the app leaves this file in the user's home folder. The desktop
    // skips an entry whose TryExec is gone. It is a plain path, not quoted as Exec is.
    `TryExec=${String(command[0]).replace(/\\/g, "\\\\")}`,
    `Exec=${args.map(quoteExecArg).join(" ")}`,
    "Icon=privatetranscribe",
    "Terminal=false",
    "X-GNOME-Autostart-enabled=true",
    "",
  ].join("\n");
}

/**
 * Whether the entry exists and is not switched off. Desktops switch an entry
 * off with Hidden=true or X-GNOME-Autostart-enabled=false rather than deleting
 * it, and GNOME Tweaks' Startup list writes the latter.
 */
function readAutostartState(options = {}) {
  const file = autostartEntryPath(options);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { registered: false, enabled: false };
  }
  const switchedOff =
    /^\s*Hidden\s*=\s*true\s*$/im.test(text) ||
    /^\s*X-GNOME-Autostart-enabled\s*=\s*false\s*$/im.test(text);
  return { registered: true, enabled: !switchedOff && /^\s*Exec\s*=/m.test(text) };
}

function isAutostartEnabled(options = {}) {
  return readAutostartState(options).enabled;
}

/** Writes or removes the entry. Returns whether it is on afterwards. */
function setAutostartEnabled(enabled, { launchMode, command, ...options } = {}) {
  const file = autostartEntryPath(options);
  if (enabled) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, buildAutostartEntry({ command, launchMode }), { mode: 0o644 });
    fs.renameSync(tmp, file);
  } else {
    fs.rmSync(file, { force: true });
  }
  return isAutostartEnabled(options);
}

module.exports = {
  ENTRY_FILE_NAME,
  FIRST_RUN_DEFAULT_ENABLED,
  autostartDir,
  autostartEntryPath,
  launchCommand,
  launcherPath,
  buildAutostartEntry,
  readAutostartState,
  isAutostartEnabled,
  setAutostartEnabled,
};

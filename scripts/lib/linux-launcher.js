// The Linux launcher: a shell script under the app's own name that starts the
// real binary, renamed to "<name>-app", under XWayland on GNOME (#196).
//
// On GNOME under Wayland, text the app writes to the clipboard from a native
// Wayland window never reaches other apps (measured on Ubuntu 26.04 in
// December 2026), so dictation could not paste. From an XWayland window both
// the clipboard and the primary selection do. Electron reads
// --ozone-platform only from the command line: app.commandLine.appendSwitch
// in main.js came too late on the same machine, and the window stayed on
// Wayland. Hence a launcher.
//
// Adapted from OpenWhispr's scripts/lib/linux-launcher.js (MIT, commit
// 670edcd, https://github.com/OpenWhispr/openwhispr). It keeps their approach
// of renaming the binary and exec -a, and drops their D-Bus control flags,
// flags file, sandbox fallback and Hyprland scaling, which this app doesn't use.

const fs = require("fs");
const path = require("path");

const WRAPPED_BINARY_SUFFIX = "-app";

function buildLinuxWrapperScript(binaryName) {
  if (typeof binaryName !== "string" || !/^[A-Za-z0-9._-]+$/.test(binaryName)) {
    throw new Error(`Invalid Linux executable name: ${JSON.stringify(binaryName)}`);
  }

  return `#!/bin/bash
# PrivateTranscribe launcher. The app itself is ${binaryName}${WRAPPED_BINARY_SUFFIX}.
#
# On GNOME under Wayland the app runs under XWayland, because text it puts on
# the clipboard from a native Wayland window never reaches other apps.
# An --ozone-platform you pass yourself wins.

HERE="$(dirname "$(readlink -f "\${BASH_SOURCE[0]}")")"
FLAGS=()

case ":\${XDG_CURRENT_DESKTOP,,}:" in
  *:gnome:*) ON_GNOME=1 ;;
  *) ON_GNOME=0 ;;
esac

if [ "$ON_GNOME" = 1 ] && [ "$XDG_SESSION_TYPE" = "wayland" ] && [ -n "$DISPLAY" ]; then
  OZONE_GIVEN=0
  for arg in "$@"; do
    case "$arg" in
      --ozone-platform|--ozone-platform=*) OZONE_GIVEN=1 ;;
    esac
  done
  [ "$OZONE_GIVEN" = 0 ] && FLAGS+=(--ozone-platform=x11)
fi

exec -a "$0" "$HERE/${binaryName}${WRAPPED_BINARY_SUFFIX}" "\${FLAGS[@]}" "$@"
`;
}

/** Renames the packaged binary to "<name>-app" and writes the launcher in its place. */
function wrapLinuxBinary(appOutDir, binaryName) {
  const binaryPath = path.join(appOutDir, binaryName);
  const realBinaryPath = binaryPath + WRAPPED_BINARY_SUFFIX;
  if (!fs.existsSync(binaryPath)) {
    throw new Error(`[linux-launcher] Executable not found: ${binaryPath}`);
  }
  // Already wrapped: renaming again would put the script where the binary goes.
  if (fs.existsSync(realBinaryPath)) {
    throw new Error(`[linux-launcher] ${realBinaryPath} exists; the binary is already wrapped`);
  }
  fs.renameSync(binaryPath, realBinaryPath);
  fs.writeFileSync(binaryPath, buildLinuxWrapperScript(binaryName), { mode: 0o755 });
  fs.chmodSync(binaryPath, 0o755);
}

module.exports = { buildLinuxWrapperScript, wrapLinuxBinary, WRAPPED_BINARY_SUFFIX };

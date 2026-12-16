const { app } = require("electron");
const { isGnomeWaylandSession } = require("./gnomeWaylandPaste");

/** Whether this app draws through X11. The launcher passes --ozone-platform=x11 (scripts/lib/linux-launcher.js). */
function usesX11Backend(commandLine = app.commandLine) {
  return (
    commandLine.getSwitchValue("ozone-platform") === "x11" ||
    commandLine.getSwitchValue("ozone-platform-hint") === "x11"
  );
}

/** Whether this app is an X11 client on GNOME Wayland, as the installed app is there. */
function isGnomeXWaylandSession({
  platform = process.platform,
  env = process.env,
  commandLine = app?.commandLine,
} = {}) {
  return platform === "linux" && isGnomeWaylandSession(env) && usesX11Backend(commandLine);
}

module.exports = { isGnomeXWaylandSession, usesX11Backend };

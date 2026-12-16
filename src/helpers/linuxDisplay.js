const { app } = require("electron");

/** Whether this app draws through X11. The launcher passes --ozone-platform=x11 (scripts/lib/linux-launcher.js). */
function usesX11Backend(commandLine = app.commandLine) {
  return (
    commandLine.getSwitchValue("ozone-platform") === "x11" ||
    commandLine.getSwitchValue("ozone-platform-hint") === "x11"
  );
}

/** Whether this app is an X11 client on a Wayland desktop, as the installed app is on GNOME. */
function isXWaylandSession({
  platform = process.platform,
  env = process.env,
  commandLine = app?.commandLine,
} = {}) {
  if (platform !== "linux") return false;
  const wayland =
    String(env.XDG_SESSION_TYPE || "").toLowerCase() === "wayland" || Boolean(env.WAYLAND_DISPLAY);
  return wayland && usesX11Backend(commandLine);
}

module.exports = { isXWaylandSession, usesX11Backend };

import type { ElectronApplication } from "@playwright/test";

/**
 * Whether a login start leaves the Control Panel minimised in this run. On
 * Linux that needs a window manager, which xvfb-run has not. In a window that
 * talks to Wayland itself the panel opens instead (#184). The installed package
 * starts under XWayland on GNOME, where it does minimise, so the running app is
 * asked and not only the desktop session.
 */
export async function loginStartMinimises(electronApp: ElectronApplication): Promise<boolean> {
  if (process.platform !== "linux") return true;
  if (!process.env.XDG_CURRENT_DESKTOP) return false;
  const onX11 = await electronApp.evaluate(
    ({ app }) => app.commandLine.getSwitchValue("ozone-platform") === "x11"
  );
  const waylandSession =
    process.env.XDG_SESSION_TYPE === "wayland" || Boolean(process.env.WAYLAND_DISPLAY);
  return onX11 || !waylandSession;
}

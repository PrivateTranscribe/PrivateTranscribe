/**
 * For `appEnv`: the app is told it is on KDE. On GNOME Wayland the installed app
 * cuts the overlay to a shape and never asks where the pointer is (#240), so a
 * test of how the overlay works everywhere else has to say so when the run
 * itself is on GNOME Wayland.
 */
export const NOT_GNOME_WAYLAND = {
  XDG_CURRENT_DESKTOP: "KDE",
  XDG_SESSION_DESKTOP: "KDE",
  DESKTOP_SESSION: "plasma",
};

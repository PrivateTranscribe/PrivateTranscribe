abi <abi/4.0>,
include <tunables/global>

# electron-builder 26.18's AppArmor template (app-builder-lib/templates/linux/
# apparmor-profile.tpl), with one change: it also names ${executable}-app, the
# real binary behind the launcher scripts/lib/linux-launcher.js writes (#196).
# Ubuntu 24.04 and later let only a profiled binary create the user namespace
# Chromium's sandbox needs, and the launcher is a shell script.
profile "${executable}" "/opt/${sanitizedProductName}/${executable}{,-app}" flags=(unconfined) {
  userns,

  # Site-specific additions and overrides. See local/README for details.
  include if exists <local/${executable}>
}

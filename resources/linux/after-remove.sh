#!/bin/bash
# Runs as root after the .deb is removed, purged or replaced by an upgrade.
# $1 is "remove", "purge", "upgrade" and so on (Debian policy, postrm).
#
# The first part is electron-builder 26.18's own after-remove template
# (app-builder-lib/templates/linux/after-remove.tpl), copied whole because
# setting deb.afterRemove replaces it. Without it an uninstall left
# /usr/bin/${executable} and the AppArmor profile behind.

# Delete the link to the binary
if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove '${executable}' '/opt/${sanitizedProductName}/${executable}'
else
    rm -f '/usr/bin/${executable}'
fi

APPARMOR_PROFILE_DEST='/etc/apparmor.d/${executable}'

# Remove and unload apparmor profile.
if [ -f "$APPARMOR_PROFILE_DEST" ]; then
  if apparmor_status --enabled > /dev/null 2>&1; then
    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      apparmor_parser --remove "$APPARMOR_PROFILE_DEST" || true
    fi
  fi
  rm -f "$APPARMOR_PROFILE_DEST"
fi

# PrivateTranscribe's apt repository (#197). An upgrade keeps it; removing the
# app takes the source and key with it, so apt stops asking for the repository.
case "$1" in
  remove|purge)
    rm -f /etc/apt/sources.list.d/privatetranscribe.sources
    rm -f /usr/share/keyrings/privatetranscribe-archive-keyring.asc
    rm -rf /var/lib/privatetranscribe
    ;;
esac

exit 0

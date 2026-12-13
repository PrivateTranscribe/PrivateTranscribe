#!/bin/bash
# Runs as root after the .deb is installed or upgraded.
#
# The first part is electron-builder 26.18's own after-install template
# (app-builder-lib/templates/linux/after-install.tpl). Setting deb.afterInstall
# replaces that template, so it is copied here whole; electron-builder fills in
# ${executable} and ${sanitizedProductName} in this file the same way. Compare it
# with the template when electron-builder is upgraded.
#
# The second part adds PrivateTranscribe's apt repository, so Ubuntu's Software
# Updater keeps the app current (#197).

if type update-alternatives >/dev/null 2>&1; then
    # Remove previous link if it doesn't use update-alternatives
    if [ -L '/usr/bin/${executable}' -a -e '/usr/bin/${executable}' -a "`readlink '/usr/bin/${executable}'`" != '/etc/alternatives/${executable}' ]; then
        rm -f '/usr/bin/${executable}'
    fi
    update-alternatives --install '/usr/bin/${executable}' '${executable}' '/opt/${sanitizedProductName}/${executable}' 100 || ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
else
    ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
fi

# Check if user namespaces are supported by the kernel and working with a quick test:
if ! { [[ -L /proc/self/ns/user ]] && unshare --user true; }; then
    # Use SUID chrome-sandbox only on systems without user namespaces:
    chmod 4755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
else
    chmod 0755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
fi

if hash update-mime-database 2>/dev/null; then
    update-mime-database /usr/share/mime || true
fi

if hash update-desktop-database 2>/dev/null; then
    update-desktop-database /usr/share/applications || true
fi

# Install apparmor profile. (Ubuntu 24+)
if apparmor_status --enabled > /dev/null 2>&1; then
  APPARMOR_PROFILE_SOURCE='/opt/${sanitizedProductName}/resources/apparmor-profile'
  APPARMOR_PROFILE_TARGET='/etc/apparmor.d/${executable}'
  if apparmor_parser --skip-kernel-load --debug "$APPARMOR_PROFILE_SOURCE" > /dev/null 2>&1; then
    cp -f "$APPARMOR_PROFILE_SOURCE" "$APPARMOR_PROFILE_TARGET"

    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      apparmor_parser --replace --write-cache --skip-read-cache "$APPARMOR_PROFILE_TARGET"
    fi
  else
    echo "Skipping the installation of the AppArmor profile as this version of AppArmor does not seem to support the bundled profile"
  fi
fi

# --- PrivateTranscribe's apt repository -------------------------------------
#
# Like Chrome and VS Code: the package adds its own signed repository, and from
# then on Software Updater offers new versions with the rest of the system.
#
# - The key is refreshed on every install, so a later package can rotate it.
# - The source file is written once. An admin who edits or deletes it keeps
#   their choice: a later upgrade does not write it back.
# - /etc/default/privatetranscribe with repo_add_once=false turns the
#   repository off before the first install, as Chrome's repo_add_once does.
# - A package built without the key (any build from source) adds nothing.
APT_KEY_SOURCE='/opt/${sanitizedProductName}/resources/privatetranscribe-archive-keyring.asc'
APT_KEY_TARGET='/usr/share/keyrings/privatetranscribe-archive-keyring.asc'
APT_SOURCE_FILE='/etc/apt/sources.list.d/privatetranscribe.sources'
APT_SOURCE_MARKER='/var/lib/privatetranscribe/apt-source-added'
APT_REPO_URL='https://updates.privatetranscribe.com/apt'

repo_add_once=true
if [ -r /etc/default/privatetranscribe ]; then
  . /etc/default/privatetranscribe
fi

if [ -f "$APT_KEY_SOURCE" ] && [ "$repo_add_once" != "false" ]; then
  install -D -m 0644 "$APT_KEY_SOURCE" "$APT_KEY_TARGET"
  if [ ! -e "$APT_SOURCE_MARKER" ] && [ ! -e "$APT_SOURCE_FILE" ]; then
    cat > "$APT_SOURCE_FILE" <<EOF
# PrivateTranscribe updates. Added by the privatetranscribe package; see
# /etc/default/privatetranscribe to stop it being added on a fresh install.
Types: deb
URIs: $APT_REPO_URL
Suites: stable
Components: main
Architectures: amd64
Signed-By: $APT_KEY_TARGET
EOF
    chmod 0644 "$APT_SOURCE_FILE"
  fi
  mkdir -p "$(dirname "$APT_SOURCE_MARKER")"
  touch "$APT_SOURCE_MARKER"
fi

exit 0

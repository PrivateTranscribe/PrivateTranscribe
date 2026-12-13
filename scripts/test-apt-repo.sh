#!/usr/bin/env bash
# Drives an update through the apt repository on a CI runner (#197).
#
# usage: scripts/test-apt-repo.sh <installed.deb>   (as a user with passwordless sudo)
#
# Run after <installed.deb> is installed from a package built with a throwaway
# key in resources/linux/privatetranscribe-archive-keyring.asc, whose secret
# half is in the runner's GnuPG keyring as APT_SIGNING_KEY_ID. It checks:
#
# 1. The install added our source and key.
# 2. A newer package in a repository built by build-apt-repo.sh reaches the
#    machine through `apt-get update` and installs as an upgrade.
# 3. The upgrade leaves the source as it found it (written once).
# 4. Removing the app removes the source and key.
#
# The source's address is pointed at a local server for the test, since the
# real repository holds no CI builds.
set -euo pipefail

DEB=$1
SOURCE=/etc/apt/sources.list.d/privatetranscribe.sources
KEY=/usr/share/keyrings/privatetranscribe-archive-keyring.asc
WORK=$(mktemp -d)
PORT=8765

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

echo "== 1. The install added the source and key"
[ -f "$SOURCE" ] || fail "no $SOURCE"
[ -f "$KEY" ] || fail "no $KEY"
cmp -s "$KEY" /opt/PrivateTranscribe/resources/privatetranscribe-archive-keyring.asc ||
  fail "$KEY differs from the key in the package"
grep -qx "URIs: https://updates.privatetranscribe.com/apt" "$SOURCE" || fail "unexpected URIs line"
grep -qx "Signed-By: $KEY" "$SOURCE" || fail "unexpected Signed-By line"
cat "$SOURCE"

echo "== 2. A newer package arrives through apt"
OLD_VERSION=$(dpkg-deb --field "$DEB" Version)
NEW_VERSION="${OLD_VERSION}+aptci1"
dpkg-deb -R "$DEB" "$WORK/pkg"
sed -i "s/^Version: .*/Version: $NEW_VERSION/" "$WORK/pkg/DEBIAN/control"
dpkg-deb --root-owner-group -Zgzip -z1 -b "$WORK/pkg" "$WORK/newer.deb" >/dev/null
bash "$(dirname "$0")/build-apt-repo.sh" "$WORK/repo" "$WORK/newer.deb"

python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$WORK/repo" >"$WORK/http.log" 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null || true; rm -rf "$WORK"' EXIT
sleep 1

sudo sed -i "s#^URIs: .*#URIs: http://127.0.0.1:$PORT#" "$SOURCE"
sudo apt-get update -o Dir::Etc::sourcelist=/dev/null -o Dir::Etc::sourceparts=/etc/apt/sources.list.d \
  -o APT::Update::Error-Mode=any
apt list --upgradable 2>/dev/null | grep -F "privatetranscribe/stable $NEW_VERSION" ||
  fail "apt does not offer $NEW_VERSION"
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --only-upgrade privatetranscribe
INSTALLED=$(dpkg-query -W -f='${Version}' privatetranscribe)
[ "$INSTALLED" = "$NEW_VERSION" ] || fail "installed $INSTALLED, expected $NEW_VERSION"

echo "== 3. The upgrade left the source alone"
grep -qx "URIs: http://127.0.0.1:$PORT" "$SOURCE" || fail "the upgrade rewrote $SOURCE"

echo "== 4. Removing the app removes the source and key"
sudo DEBIAN_FRONTEND=noninteractive apt-get remove -y privatetranscribe
[ ! -e "$SOURCE" ] || fail "$SOURCE is still there after remove"
[ ! -e "$KEY" ] || fail "$KEY is still there after remove"
[ ! -e /usr/bin/privatetranscribe ] || fail "/usr/bin/privatetranscribe is still there after remove"

echo "PASS: apt repository install, upgrade and remove"

#!/usr/bin/env bash
# Builds PrivateTranscribe's signed apt repository from one or more .deb files.
#
# usage: scripts/build-apt-repo.sh <out-dir> <package.deb>...
#
# The result is static files, uploaded under /apt on the update server:
#
#   <out-dir>/pool/main/p/privatetranscribe/<package>.deb
#   <out-dir>/dists/stable/main/binary-amd64/Packages(.gz)
#   <out-dir>/dists/stable/Release, Release.gpg, InRelease
#
# Signing uses the key in GnuPG's default keyring whose id or fingerprint is in
# APT_SIGNING_KEY_ID; import it first (the release workflow does). Needs
# apt-ftparchive (apt-utils) and gpg, both on Ubuntu runners.
#
# Only the packages given are listed, so the repository offers the newest
# release and nothing older: apt needs no more to upgrade.
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "usage: $0 <out-dir> <package.deb>..." >&2
  exit 2
fi
: "${APT_SIGNING_KEY_ID:?set APT_SIGNING_KEY_ID to the signing key fingerprint}"

OUT=$1
shift
SUITE=stable
COMPONENT=main
ARCH=amd64
POOL="pool/$COMPONENT/p/privatetranscribe"
BINARY_DIR="dists/$SUITE/$COMPONENT/binary-$ARCH"

rm -rf "$OUT"
mkdir -p "$OUT/$POOL" "$OUT/$BINARY_DIR"

for deb in "$@"; do
  name=$(dpkg-deb --field "$deb" Package)
  version=$(dpkg-deb --field "$deb" Version)
  arch=$(dpkg-deb --field "$deb" Architecture)
  if [ "$name" != "privatetranscribe" ] || [ "$arch" != "$ARCH" ]; then
    echo "ERROR: $deb is $name $arch, expected privatetranscribe $ARCH" >&2
    exit 1
  fi
  cp "$deb" "$OUT/$POOL/${name}_${version}_${arch}.deb"
done

(
  cd "$OUT"
  apt-ftparchive packages "$POOL" > "$BINARY_DIR/Packages"
  gzip -9 -n -k "$BINARY_DIR/Packages"
  apt-ftparchive \
    -o APT::FTPArchive::Release::Origin=PrivateTranscribe \
    -o APT::FTPArchive::Release::Label=PrivateTranscribe \
    -o APT::FTPArchive::Release::Suite="$SUITE" \
    -o APT::FTPArchive::Release::Codename="$SUITE" \
    -o APT::FTPArchive::Release::Architectures="$ARCH" \
    -o APT::FTPArchive::Release::Components="$COMPONENT" \
    -o APT::FTPArchive::Release::Description="PrivateTranscribe updates" \
    release "dists/$SUITE" > "dists/$SUITE/Release.tmp"
  mv "dists/$SUITE/Release.tmp" "dists/$SUITE/Release"
  gpg --batch --yes --local-user "$APT_SIGNING_KEY_ID" \
    --clearsign --output "dists/$SUITE/InRelease" "dists/$SUITE/Release"
  gpg --batch --yes --local-user "$APT_SIGNING_KEY_ID" \
    --armor --detach-sign --output "dists/$SUITE/Release.gpg" "dists/$SUITE/Release"
)

echo "Built apt repository in $OUT:"
(cd "$OUT" && find . -type f | sort)

#!/usr/bin/env bash
# Installs tools for the iOS jobs from their release builds, at pinned
# versions, and adds them to the PATH of the next steps. Homebrew took
# 1 to 3 minutes for AXe (most of it before its download) and some 15 s
# for ccache. A download takes some seconds.
#
# Usage: macos-tools.sh <tool>...   (tools: ccache, axe)
#
# The workflow step runs this script again when a download fails
# (nick-fields/retry). Each tool starts again from an empty directory.
# To change a version, change it and the SHA-256 of its file
# (shasum -a 256, or the digest on the release page).
set -euo pipefail

CCACHE_VERSION=4.14.4
CCACHE_SHA256=de1429cbcd37d761c5b01153aa99f6f7df7b9a6796d0bd6661bea72782954c72
AXE_VERSION=2.3.0
AXE_SHA256=30ce35792b98bf65374383ff68c764a55241402b4948f8bf660b156ddcb0357a

DIR="${RUNNER_TEMP:-/tmp}/macos-tools"

# fetch <url> <sha256> <directory>: downloads and unpacks a tar.gz.
fetch() {
  local url="$1" sum="$2" dest="$3" file
  rm -rf "$dest"
  mkdir -p "$dest"
  file="$dest/$(basename "$url")"
  # A connection that hangs fails, so that the step runs again.
  curl --fail --location --silent --show-error --connect-timeout 20 -o "$file" "$url"
  echo "$sum  $file" | shasum -a 256 -c -
  tar -xzf "$file" -C "$dest"
  rm "$file"
}

for tool in "$@"; do
  case "$tool" in
    ccache)
      fetch "https://github.com/ccache/ccache/releases/download/v$CCACHE_VERSION/ccache-$CCACHE_VERSION-darwin.tar.gz" \
        "$CCACHE_SHA256" "$DIR/ccache"
      bin="$DIR/ccache/ccache-$CCACHE_VERSION-darwin"
      ;;
    axe)
      # The axe binary loads the frameworks next to it, so its directory
      # goes on the PATH as it is.
      fetch "https://github.com/cameroncooke/AXe/releases/download/v$AXE_VERSION/AXe-macOS-v$AXE_VERSION-universal.tar.gz" \
        "$AXE_SHA256" "$DIR/axe"
      bin="$DIR/axe"
      ;;
    *)
      echo "macos-tools.sh: unknown tool $tool" >&2
      exit 2
      ;;
  esac
  version="$("$bin/$tool" --version)"
  echo "$tool: ${version%%$'\n'*}"
  echo "$bin" >> "${GITHUB_PATH:-/dev/null}"
done

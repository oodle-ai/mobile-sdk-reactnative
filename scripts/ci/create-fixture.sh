#!/usr/bin/env bash
# Creates a new React Native app next to the repo and turns it into the
# Fieldwork fixture (fixtures/fieldwork): a large copy of the Fieldwork
# One demo that uses this SDK and the reference React Native SDK side by
# side. CI builds and runs it to check that both SDKs compile and load
# in one app, on each platform and React Native version.
#
# Usage: create-fixture.sh <react-native version> <sdk tarball> [none|oodle|reference|both]
# REFERENCE_SDK_VERSION sets another version of the reference SDK (also
# `latest`). SECOND_REPORTER_VERSION adds the second crash reporter, as in
# the Expo fixture (the compare runs set it, CI does not). The environment
# can send the SDKs to their real servers: see write-fixture-env.mjs.
set -euo pipefail

RN_VERSION="${1:?React Native version}"
TARBALL="$(cd "$(dirname "${2:?SDK tarball}")" && pwd)/$(basename "$2")"
PROVIDER="${3:-both}"
# The reference SDK version of the Fieldwork One demo.
REFERENCE_SDK_VERSION="${REFERENCE_SDK_VERSION:-3.12.0}"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="${RUNNER_TEMP:-/tmp}/oodle-fixture"

rm -rf "$WORK"
mkdir -p "$WORK"
cd "$WORK"
# The CLI version is pinned. A new CLI version can change what init writes
# into the app, and the nightly runs then fail with no change in this repo.
# CLI 21.1.0 sets up the iOS dependencies in init, also with
# --install-pods false. That writes library sources under ios/build, and
# tsc below then checks them. Change the version on purpose, in a PR.
REACT_NATIVE_CLI_VERSION="21.0.0"
# init and npm install download packages, so a failure can be a slow or
# unavailable package server. retry runs them again.
# shellcheck source=retry.sh
source "$REPO/scripts/ci/retry.sh"
# A failed init can leave part of the app. Remove it before each attempt,
# or the next init stops on the directory that is there.
init_app() {
  rm -rf OodleExample &&
    npx --yes "@react-native-community/cli@$REACT_NATIVE_CLI_VERSION" init OodleExample \
      --version "$RN_VERSION" --skip-git-init --install-pods false --pm npm
}
retry init_app
cd OodleExample
retry npm install --no-audit --no-fund "$TARBALL" \
  "@datadog/mobile-react-native@$REFERENCE_SDK_VERSION" \
  "@datadog/mobile-react-native-session-replay@$REFERENCE_SDK_VERSION" \
  "@datadog/mobile-react-native-babel-plugin@$REFERENCE_SDK_VERSION" \
  ${SECOND_REPORTER_VERSION:+"@sentry/react-native@$SECOND_REPORTER_VERSION"}

# fixtures/fieldwork has the paths of the app.
cp -R "$REPO/fixtures/fieldwork/." .
# The second reporter's own file replaces the one that starts none.
if [ -n "${SECOND_REPORTER_VERSION:-}" ]; then
  cp "$REPO/fixtures/fieldwork-expo/src/telemetry/second.ts" src/telemetry/second.ts
fi
node "$REPO/scripts/ci/write-fixture-env.mjs" "$PROVIDER" src/fixture-env.json

# Turn on R8 in release builds, so the consumer keep rules of both SDKs
# are checked. The template ships with R8 off.
sed -i.bak 's/enableProguardInReleaseBuilds = false/enableProguardInReleaseBuilds = true/' android/app/build.gradle
grep -q 'enableProguardInReleaseBuilds = true' android/app/build.gradle

node "$REPO/scripts/ci/generate-fixture-modules.mjs" src
npx tsc --noEmit

echo "FIXTURE_DIR=$WORK/OodleExample" >> "${GITHUB_ENV:-/dev/null}"

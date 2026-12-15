#!/usr/bin/env bash
# Creates the Fieldwork fixture (fixtures/fieldwork) as an Expo app, next
# to the repo: the same screens and walks as the bare app of
# create-fixture.sh, with the reference SDK set up through its Expo plugin
# and a second crash reporter. By default the versions are pinned: they are
# a set that apps run together (see create-crash-fixture.sh).
#
# Usage: create-expo-fixture.sh <sdk tarball> [none|oodle|reference|both]
# Environment: FIXTURE_REACT_NATIVE=latest takes the latest Expo SDK, with
# its React Native. REFERENCE_SDK_VERSION sets the reference SDK (default
# 3.11.0) and SECOND_REPORTER_VERSION the second reporter (default 8.14.3);
# each can be `latest`. The environment can also send the SDKs to their real
# servers: see write-fixture-env.mjs. SECOND_REPORTER_SETUP=native starts
# the second reporter from native code, before the JS runs (its Expo
# plugin adds the call to the app's start), as apps that want crashes from
# the start do; FIXTURE_PLATFORM (android or ios) then gives the host of the
# mock collector, which native code reads from a file at build time.
set -euo pipefail

TARBALL="$(cd "$(dirname "${1:?SDK tarball}")" && pwd)/$(basename "$1")"
PROVIDER="${2:-both}"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="${RUNNER_TEMP:-/tmp}/oodle-fixture"
REACT_NATIVE="${FIXTURE_REACT_NATIVE:-0.86.3}"
REFERENCE_SDK_VERSION="${REFERENCE_SDK_VERSION:-3.11.0}"
SECOND_REPORTER_VERSION="${SECOND_REPORTER_VERSION:-8.14.3}"
TEMPLATE=blank-typescript@sdk-57
if [ "$REACT_NATIVE" = latest ]; then TEMPLATE=blank-typescript@latest; fi
# shellcheck source=retry.sh
source "$REPO/scripts/ci/retry.sh"

rm -rf "$WORK"
mkdir -p "$WORK"
cd "$WORK"
init_app() {
  rm -rf OodleExample && npx --yes create-expo-app@5.0.0 OodleExample --template "$TEMPLATE" --no-install
}
retry init_app
cd OodleExample
# The Expo plugin of the reference SDK has the major version of the Expo
# SDK, not the version of the reference SDK. With the latest React Native,
# Expo and React Native come from the template.
node -e '
  const fs = require("fs");
  const [tarball, reactNative, reference, second] = process.argv.slice(1);
  const pinned = reactNative !== "latest";
  const p = JSON.parse(fs.readFileSync("package.json"));
  Object.assign(p.dependencies, {
    ...(pinned ? { expo: "57.0.34", "react-native": "0.86.3" } : {}),
    "expo-build-properties": pinned ? "~57.0.0" : "latest",
    "expo-datadog": pinned ? "57.0.0" : "latest",
    "@datadog/mobile-react-native": reference,
    "@datadog/mobile-react-native-session-replay": reference,
    "@datadog/mobile-react-native-babel-plugin": reference,
    "@sentry/react-native": second,
    "@oodle-ai/mobile-sdk-reactnative": "file:" + tarball,
  });
  Object.assign((p.devDependencies ??= {}), { "babel-preset-expo": pinned ? "~57.0.0" : "latest" });
  fs.writeFileSync("package.json", JSON.stringify(p, null, 2));
' "$TARBALL" "$REACT_NATIVE" "$REFERENCE_SDK_VERSION" "$SECOND_REPORTER_VERSION"
retry npm install --no-audit --no-fund

# The app of the bare fixture, then the files that the Expo app changes.
# Its Android files go in after prebuild, which creates the folder.
cp -R "$REPO/fixtures/fieldwork/App.tsx" "$REPO/fixtures/fieldwork/src" .
cp -R "$REPO/fixtures/fieldwork-expo/." .
if [ "${SECOND_REPORTER_SETUP:-default}" = native ]; then
  # The plugin writes these options to a file, which the
  # native start reads. The JS start (src/telemetry/second.ts) then does
  # not start native code again.
  node -e '
    const fs = require("fs");
    const [platform, host, liveDsn, nativeCrashes] = process.argv.slice(1);
    const app = JSON.parse(fs.readFileSync("app.json"));
    const plugin = app.expo.plugins.find((p) => Array.isArray(p) && p[0] === "@sentry/react-native/expo");
    const collector = host || (platform === "android" ? "10.0.2.2" : "localhost");
    Object.assign(plugin[1], {
      useNativeInit: true,
      options: {
        dsn: liveDsn || `http://abc123@${collector}:4318/1`,
        environment: "perf",
        debug: true,
        enableNativeCrashHandling: nativeCrashes !== "off",
      },
    });
    fs.writeFileSync("app.json", JSON.stringify(app, null, 2));
  ' "${FIXTURE_PLATFORM:?FIXTURE_PLATFORM is needed with SECOND_REPORTER_SETUP=native}" "${FIXTURE_HOST:-}" \
    "$([ "${LIVE:-0}" = 1 ] && echo "${SECOND_REPORTER_DSN:-}")" "${SECOND_REPORTER_NATIVE_CRASHES:-on}"
fi
# The native module that makes the faults of the crash cases.
cp -R "$REPO/fixtures/crash-reporters/modules" .
node "$REPO/scripts/ci/write-fixture-env.mjs" "$PROVIDER" src/fixture-env.json
node "$REPO/scripts/ci/generate-fixture-modules.mjs" src
npx tsc --noEmit
SENTRY_DISABLE_AUTO_UPLOAD=true CI=1 npx expo prebuild --no-install
cp -R "$REPO/fixtures/fieldwork/android/." android/

echo "FIXTURE_DIR=$WORK/OodleExample" >> "${GITHUB_ENV:-/dev/null}"

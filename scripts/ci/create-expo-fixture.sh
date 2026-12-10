#!/usr/bin/env bash
# Creates the Fieldwork fixture (fixtures/fieldwork) as an Expo app, next
# to the repo: the same screens and walks as the bare app of
# create-fixture.sh, with the reference SDK set up through its Expo plugin
# and a second crash reporter. The versions are pinned: they are a set
# that apps run together (see create-crash-fixture.sh).
#
# Usage: create-expo-fixture.sh <sdk tarball> [none|oodle|reference|both]
# The environment can send the SDKs to their real servers: see
# write-fixture-env.mjs.
set -euo pipefail

TARBALL="$(cd "$(dirname "${1:?SDK tarball}")" && pwd)/$(basename "$1")"
PROVIDER="${2:-both}"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="${RUNNER_TEMP:-/tmp}/oodle-fixture"
# shellcheck source=retry.sh
source "$REPO/scripts/ci/retry.sh"

rm -rf "$WORK"
mkdir -p "$WORK"
cd "$WORK"
init_app() {
  rm -rf OodleExample && npx --yes create-expo-app@5.0.0 OodleExample --template blank-typescript@sdk-57 --no-install
}
retry init_app
cd OodleExample
node -e '
  const fs = require("fs");
  const p = JSON.parse(fs.readFileSync("package.json"));
  Object.assign(p.dependencies, {
    expo: "57.0.34",
    "react-native": "0.86.3",
    "expo-build-properties": "~57.0.0",
    "expo-datadog": "57.0.0",
    "@datadog/mobile-react-native": "3.11.0",
    "@datadog/mobile-react-native-session-replay": "3.11.0",
    "@datadog/mobile-react-native-babel-plugin": "3.11.0",
    "@sentry/react-native": "8.14.3",
    "@oodle-ai/mobile-sdk-reactnative": "file:" + process.argv[1],
  });
  Object.assign((p.devDependencies ??= {}), { "babel-preset-expo": "~57.0.0" });
  fs.writeFileSync("package.json", JSON.stringify(p, null, 2));
' "$TARBALL"
retry npm install --no-audit --no-fund

# The app of the bare fixture, then the files that the Expo app changes.
# Its Android files go in after prebuild, which creates the folder.
cp -R "$REPO/fixtures/fieldwork/App.tsx" "$REPO/fixtures/fieldwork/src" .
cp -R "$REPO/fixtures/fieldwork-expo/." .
# The native module that makes the faults of the crash cases.
cp -R "$REPO/fixtures/crash-reporters/modules" .
node "$REPO/scripts/ci/write-fixture-env.mjs" "$PROVIDER" src/fixture-env.json
node "$REPO/scripts/ci/generate-fixture-modules.mjs" src
npx tsc --noEmit
SENTRY_DISABLE_AUTO_UPLOAD=true CI=1 npx expo prebuild --no-install
cp -R "$REPO/fixtures/fieldwork/android/." android/

echo "FIXTURE_DIR=$WORK/OodleExample" >> "${GITHUB_ENV:-/dev/null}"

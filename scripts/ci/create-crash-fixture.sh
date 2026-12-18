#!/usr/bin/env bash
# Creates the crash reporter fixture (fixtures/crash-reporters) next to the
# repo: an Expo app with the Oodle SDK, the reference SDK and a second crash
# reporter. The versions are pinned: they are a set that apps run together.
#
# Usage: create-crash-fixture.sh <sdk tarball>
set -euo pipefail
TARBALL="$(cd "$(dirname "${1:?SDK tarball}")" && pwd)/$(basename "$1")"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="${RUNNER_TEMP:-/tmp}/oodle-crash-fixture"
rm -rf "$WORK"
mkdir -p "$WORK"
cd "$WORK"
# The workflow step runs this script again when a download fails
# (nick-fields/retry): it starts again from an empty $WORK.
npx --yes create-expo-app@5.0.0 app --template blank-typescript@sdk-57 --no-install
cd app
node -e '
  const fs = require("fs");
  const p = JSON.parse(fs.readFileSync("package.json"));
  Object.assign(p.dependencies, {
    expo: "57.0.34",
    "react-native": "0.86.3",
    "expo-build-properties": "~57.0.0",
    "expo-datadog": "57.0.0",
    "@datadog/mobile-react-native": "3.11.0",
    "@sentry/react-native": "8.14.3",
    "@oodle-ai/mobile-sdk-reactnative": "file:" + process.argv[1],
  });
  fs.writeFileSync("package.json", JSON.stringify(p, null, 2));
' "$TARBALL"
npm install --no-audit --no-fund
cp -R "$REPO/fixtures/crash-reporters/." .
npx tsc --noEmit
SENTRY_DISABLE_AUTO_UPLOAD=true CI=1 npx expo prebuild --no-install

echo "CRASH_FIXTURE_DIR=$WORK/app" >> "${GITHUB_ENV:-/dev/null}"

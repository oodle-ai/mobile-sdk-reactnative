#!/usr/bin/env bash
# Creates a new React Native app next to the repo and turns it into the
# Fieldwork fixture (fixtures/fieldwork): a large copy of the Fieldwork
# One demo that uses this SDK and the reference React Native SDK side by
# side. CI builds and runs it to check that both SDKs compile and load
# in one app, on each platform and React Native version.
#
# Usage: create-fixture.sh <react-native version> <sdk tarball> [none|oodle|reference|both]
# REFERENCE_SDK_VERSION sets another version of the reference SDK (also
# `latest`). A 2.x version needs REFERENCE_SETUP=rum-only, and takes the
# v2 adapter of fixtures/fieldwork-reference-v2. SECOND_REPORTER_VERSION
# adds the second crash reporter, as in the Expo fixture (the compare runs
# set it, CI does not); `none` adds none. REFERENCE_SETUP=rum-only
# installs neither the session replay nor the Babel plugin of the
# reference SDK that the app does not use (v3 needs the replay package for
# its adapter). JS_ENGINE=v8-jsc runs the app on V8 on Android and on
# JavaScriptCore on iOS, in place of Hermes (React Native 0.73 only: see
# use-v8-jsc.mjs). HOST=game puts the app in a game host (React Native
# 0.73 only: fixtures/game-host, game-host.sh). The environment can send
# the SDKs to their real servers: see write-fixture-env.mjs.
set -euo pipefail

RN_VERSION="${1:?React Native version}"
TARBALL="$(cd "$(dirname "${2:?SDK tarball}")" && pwd)/$(basename "$2")"
PROVIDER="${3:-both}"
# The reference SDK version of the Fieldwork One demo.
REFERENCE_SDK_VERSION="${REFERENCE_SDK_VERSION:-3.12.0}"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="${RUNNER_TEMP:-/tmp}/oodle-fixture"
SECOND_REPORTER_VERSION="${SECOND_REPORTER_VERSION:-}"
if [ "$SECOND_REPORTER_VERSION" = none ]; then SECOND_REPORTER_VERSION=""; fi
RUM_ONLY=0
if [ "${REFERENCE_SETUP:-demo}" = rum-only ]; then RUM_ONLY=1; fi
REFERENCE_V2=0
case "$REFERENCE_SDK_VERSION" in 2.*) REFERENCE_V2=1 ;; esac
if [ "$REFERENCE_V2" = 1 ] && [ "$RUM_ONLY" = 0 ]; then
  echo "The reference SDK $REFERENCE_SDK_VERSION needs REFERENCE_SETUP=rum-only: its v2 adapter has no session replay" >&2
  exit 1
fi
REFERENCE_PACKAGES=("@datadog/mobile-react-native@$REFERENCE_SDK_VERSION")
if [ "$REFERENCE_V2" = 0 ]; then
  REFERENCE_PACKAGES+=("@datadog/mobile-react-native-session-replay@$REFERENCE_SDK_VERSION")
fi
if [ "$RUM_ONLY" = 0 ]; then
  REFERENCE_PACKAGES+=("@datadog/mobile-react-native-babel-plugin@$REFERENCE_SDK_VERSION")
fi

# The V8 packages are a pair: react-native-v8 2.3 is for React Native 0.73,
# and it is built for this major version of V8.
JS_ENGINE="${JS_ENGINE:-hermes}"
ENGINE_PACKAGES=()
case "$JS_ENGINE" in
  hermes) ;;
  v8-jsc) ENGINE_PACKAGES=("react-native-v8@2.3.0" "v8-android-jit@11.1000.4") ;;
  *) echo "JS_ENGINE must be hermes or v8-jsc, not $JS_ENGINE" >&2; exit 1 ;;
esac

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
# unavailable package server. The workflow step runs this script again
# (nick-fields/retry): it starts again from an empty $WORK.
npx --yes "@react-native-community/cli@$REACT_NATIVE_CLI_VERSION" init OodleExample \
  --version "$RN_VERSION" --skip-git-init --install-pods false --pm npm
cd OodleExample
npm install --no-audit --no-fund "$TARBALL" "${REFERENCE_PACKAGES[@]}" \
  ${SECOND_REPORTER_VERSION:+"@sentry/react-native@$SECOND_REPORTER_VERSION"} \
  ${ENGINE_PACKAGES[@]+"${ENGINE_PACKAGES[@]}"}

# fixtures/fieldwork has the paths of the app.
cp -R "$REPO/fixtures/fieldwork/." .
if [ "$REFERENCE_V2" = 1 ]; then
  cp -R "$REPO/fixtures/fieldwork-reference-v2/." .
  # Version 2 sends nothing to the mock collector without these changes: see
  # the scripts.
  case "$REFERENCE_SDK_VERSION" in
    2.0.*)
      cp -R "$REPO/fixtures/fieldwork-reference-v2.0/." .
      node "$REPO/scripts/ci/add-reference-v2.0-endpoint.mjs" .
      # It compiles its Kotlin for Java 11, and React Native 0.73 sets all
      # Java code to 17. Gradle stops when the two differ, so an app must
      # change this too.
      GRADLE=node_modules/@datadog/mobile-react-native/android/build.gradle
      sed -i.bak 's/kotlinOptions.jvmTarget = JavaVersion.VERSION_11/kotlinOptions.jvmTarget = JavaVersion.VERSION_17/' "$GRADLE"
      grep -q 'kotlinOptions.jvmTarget = JavaVersion.VERSION_17' "$GRADLE"
      ;;
    *) node "$REPO/scripts/ci/allow-reference-v2-clear-text.mjs" . ;;
  esac
  # Its iOS sources read the generated Swift header before the React
  # header that declares the promise types. On the old architecture no other
  # header brings them in, and the build fails.
  for source in node_modules/@datadog/mobile-react-native/ios/Sources/*.mm; do
    { echo '#import <React/RCTBridgeModule.h>'; cat "$source"; } > "$source.new"
    mv -f "$source.new" "$source"
  done
fi
if [ "$JS_ENGINE" = v8-jsc ]; then node "$REPO/scripts/ci/use-v8-jsc.mjs" .; fi
# The game host starts the app, in place of the React Native screen.
case "${HOST:-}" in
  '') ;;
  game)
    cp -R "$REPO/fixtures/game-host/." .
    node -e '
      const fs = require("fs");
      const file = "android/app/src/main/AndroidManifest.xml";
      const xml = fs.readFileSync(file, "utf8");
      const launcher = /\s*<intent-filter>[\s\S]*?<\/intent-filter>/;
      const filter = xml.match(launcher)?.[0];
      if (!filter) throw new Error("No launcher activity in " + file);
      const game = `<activity android:name=".GameActivity" android:exported="true"\n        android:configChanges="keyboard|keyboardHidden|orientation|screenLayout|screenSize|smallestScreenSize|uiMode">${filter}\n      </activity>\n      `;
      fs.writeFileSync(file, xml.replace(launcher, "").replace("<activity", game + "<activity"));
    '
    ;;
  *) echo "HOST must be game or not set, not $HOST" >&2; exit 1 ;;
esac
# The old activesupport that this template needs calls json with an option
# that json 3 does not have, and `pod install` then stops.
if grep -q "'activesupport'.*'< 7.1.0'" Gemfile && ! grep -q "gem 'json'" Gemfile; then
  printf "\ngem 'json', '< 3'\n" >> Gemfile
fi
# The template finds the Swift libraries through TOOLCHAIN_DIR. With an
# Xcode that has the Metal toolchain, that can be the Metal toolchain, which
# has no Swift libraries, and an app with Swift pods then does not link.
sed -i.bak 's|$(TOOLCHAIN_DIR)/usr/lib/swift|$(DEVELOPER_DIR)/Toolchains/XcodeDefault.xctoolchain/usr/lib/swift|' ios/OodleExample.xcodeproj/project.pbxproj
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

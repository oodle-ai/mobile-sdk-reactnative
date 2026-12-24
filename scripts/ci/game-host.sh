#!/usr/bin/env bash
# Runs the fixture in its game host (fixtures/game-host): a native app that
# draws its own frames and opens the React Native screens late, on top of
# its own. Builds with HOST=game of create-fixture.sh.
#
# A game engine is not in the fixture: a build of one needs a license. The
# host does what an app with an engine does to React Native: an old process,
# another first screen, and JS that starts twice in one process.
#
# It runs on an emulator, a simulator or an Android phone. For a phone,
# connect it with adb, build the app with FIXTURE_HOST=localhost, and set
# PHONE=1: the app then reaches the mock collector through `adb reverse`.
#
# The run opens the screens after OPEN_AFTER_MS, closes them, opens them
# again, and ends the app. Then check-game-host.mjs checks the data.
#
# Usage: game-host.sh android|ios <apk or .app> <output dir>
# Environment: OPEN_AFTER_MS (default 20000), CLOSE_AFTER_MS (default
#   25000), PHONE=1, SIMULATOR (iOS, default the booted one).
set -euo pipefail
PLATFORM="${1:?android|ios}"
APP="${2:?apk or .app}"
OUT="$(mkdir -p "${3:?output dir}" && cd "$3" && pwd)"
OPEN_AFTER_MS="${OPEN_AFTER_MS:-20000}"
CLOSE_AFTER_MS="${CLOSE_AFTER_MS:-25000}"
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/device.sh"

node "$HERE/../mock-collector.mjs" --api-port 4319 --out "$OUT" > "$OUT/collector.log" 2>&1 &
COLLECTOR_PID=$!
finish() {
  if [ "$PLATFORM" = android ]; then
    adb logcat -d > "$OUT/logcat.txt" 2> /dev/null || true
    if [ "${PHONE:-0}" = 1 ]; then
      adb reverse --remove tcp:4318 || true
      adb reverse --remove tcp:4319 || true
    fi
  fi
  kill "$COLLECTOR_PID" 2> /dev/null || true
}
trap finish EXIT
for _ in $(seq 30); do
  if curl -fsS http://localhost:4318/fixture/scenario > /dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS -X POST http://localhost:4318/fixture/scenario -d '{"name":"game-host","order":"reference-first"}' > /dev/null

if [ "$PLATFORM" = android ]; then
  if [ "${PHONE:-0}" = 1 ]; then
    adb reverse tcp:4318 tcp:4318
    adb reverse tcp:4319 tcp:4319
  fi
  adb install -r "$APP" > /dev/null
  clear_app_data
  adb logcat -c || true
  adb shell am start -W -n "$PKG/.GameActivity" --ei openAfterMs "$OPEN_AFTER_MS" --ei closeAfterMs "$CLOSE_AFTER_MS" > /dev/null
else
  xcrun simctl install "$SIM" "$APP"
  clear_app_data
  xcrun simctl launch "$SIM" "$BUNDLE" -openAfterMs "$OPEN_AFTER_MS" -closeAfterMs "$CLOSE_AFTER_MS" > /dev/null
fi
sleep 5
PID=$(app_pid | awk '{ print $1 }')

# The file does not exist before the first event: grep then prints nothing.
armed() {
  local n
  n=$(grep -cF '"action_name":"scenario:game-host"' "$OUT/events.ndjson" 2> /dev/null) || true
  echo "${n:-0}"
}
LIMIT=$(((2 * OPEN_AFTER_MS + CLOSE_AFTER_MS) / 1000 + 90))
for _ in $(seq "$LIMIT"); do
  if [ "$(armed)" -ge 2 ]; then break; fi
  sleep 1
done
sleep 10
# The two opens must be in one process, or they test only a new start.
if [ "$(app_pid | awk '{ print $1 }')" = "$PID" ]; then echo same > "$OUT/process.txt"; else echo changed > "$OUT/process.txt"; fi
background_app
sleep 15
kill_app
node "$HERE/check-game-host.mjs" --out "$OUT" --platform "$PLATFORM" --open-after-ms "$OPEN_AFTER_MS"

#!/usr/bin/env bash
# Compares Oodle with the reference SDK on the Fieldwork fixture, on the running
# Android emulator or a booted iOS simulator:
#   0. crash: CRASH_SCENARIOS (default: the js-fatal scenario) of CI (scripts/ci/scenarios.sh), with
#      the reference SDK uploads of its first run dropped. Then the
#      js-fatal retry runs, and must get the reference crash. In CI the
#      retry runs only when the reference SDK really loses its crash,
#      which is rare, so this tests its path each day. This part runs
#      first: on Android, scenarios.sh clears the device log.
#   1. parity: PARITY_LAUNCHES soak launches with both SDKs, with each
#      start order and each fetch (React Native's, on XHR, and one that
#      does not run on XHR, as Expo's), then parity.mjs. Its result and
#      the result of the crash part are the result of this script.
#   2. cost: cost.sh (no SDK, Oodle, the reference SDK in turn), then cost.mjs.
#   3. fields: fields.mjs compares what each event of the two SDKs holds,
#      from the data of all parts (field-map.json). It is a report: it
#      fails only when the script cannot run.
# Each part has its own mock collector and output folder, so the data of
# one does not mix with the other. The fixture must be built with this
# branch (scripts/ci/create-fixture.sh), as CI builds it.
#
# Usage: run.sh android|ios <apk or .app> <output dir>
# Environment: REPLAY (on|off, default on), PARITY_LAUNCHES (default 20),
#   CRASH_SCENARIOS (the scenarios of the crash part, default js-fatal),
#   SKIP_CRASH=1, SKIP_PARITY=1 or SKIP_COST=1 to leave out a part, SIMULATOR (iOS), and
#   the variables of soak.sh and cost.sh. COST_STEPS, COST_STEP_MS,
#   COST_ROWS and COST_VITALS set the load and the measures of the cost part only.
#   COST_ORDER sets the start order of the launches with both SDKs in the
#   cost and endurance parts (ORDER of soak.sh).
#   ENDURANCE_MIN (minutes) replaces the cost part with one long walk for
#   each of PROVIDERS, read each SERIES_S seconds (default 10), and
#   series.mjs draws CPU and memory over time. One launch each: it shows
#   trends, not small differences.
set -euo pipefail
PLATFORM="${1:?android|ios}"
APP="${2:?apk or .app}"
OUT="$(mkdir -p "${3:?output dir}" && cd "$3" && pwd)"
REPLAY="${REPLAY:-on}"
PARITY_LAUNCHES="${PARITY_LAUNCHES:-20}"
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
export REPLAY
. "$HERE/../ci/device.sh"

if [ "$PLATFORM" = android ]; then
  adb install -r "$APP" > /dev/null
  adb logcat -c || true
  trap 'stop_collector; adb logcat -d > "$OUT/logcat.txt" 2> /dev/null || true' EXIT
else
  xcrun simctl install "$SIM" "$APP"
  trap 'stop_collector' EXIT
fi

COLLECTOR_PID=
start_collector() {
  mkdir -p "$1"
  node "$REPO/scripts/mock-collector.mjs" --api-port 4319 --out "$1" > "$1/collector.log" 2>&1 &
  COLLECTOR_PID=$!
  for _ in $(seq 1 30); do
    curl -fsS http://localhost:4318/fixture/scenario > /dev/null 2>&1 && return 0
    sleep 1
  done
  echo "The mock collector did not start:"
  cat "$1/collector.log"
  return 1
}
stop_collector() {
  if [ -n "$COLLECTOR_PID" ]; then
    kill "$COLLECTOR_PID" 2> /dev/null || true
    wait "$COLLECTOR_PID" 2> /dev/null || true
    COLLECTOR_PID=
  fi
}

# The first start after an install is slow on a cold emulator, and the app
# reads its scenario with a short timeout: the first soak launch then ran
# without its scenario. One start first warms the app up. soak.sh clears
# the app data, so this start leaves nothing behind.
start_app
sleep 20
kill_app

status=0
if [ "${SKIP_CRASH:-0}" != 1 ]; then
  start_collector "$OUT/crash"
  SCENARIOS="${CRASH_SCENARIOS:-js-fatal}" LOSE_REFERENCE_CRASH=1 bash "$REPO/scripts/ci/scenarios.sh" "$PLATFORM" "$OUT/crash" || status=1
  stop_collector
fi
if [ "${SKIP_PARITY:-0}" != 1 ]; then
  start_collector "$OUT/parity"
  PROVIDER=both ORDER=alternate FETCH=alternate LAUNCHES="$PARITY_LAUNCHES" bash "$HERE/soak.sh" "$PLATFORM" "$OUT/parity"
  stop_collector
  node "$HERE/parity.mjs" --out "$OUT/parity" --platform "$PLATFORM" --replay "$REPLAY" || status=1
fi
if [ -n "${ENDURANCE_MIN:-}" ]; then
  start_collector "$OUT/endurance"
  # More steps than fit in the time, so each walk goes on until the end.
  step_ms="${COST_STEP_MS:-800}"
  for provider in ${PROVIDERS:-none oodle reference}; do
    PROVIDER="$provider" ROUND=endurance LAUNCHES=1 TAPS=off SDK_SETTINGS=shipped ORDER="${COST_ORDER:-oodle-first}" \
      LAUNCH_SECONDS=$((ENDURANCE_MIN * 60)) SERIES_S="${SERIES_S:-10}" \
      STEPS=$((ENDURANCE_MIN * 60000 * 2 / step_ms)) STEP_MS="$step_ms" ROWS="${COST_ROWS:-0}" \
      bash "$HERE/soak.sh" "$PLATFORM" "$OUT/endurance"
  done
  stop_collector
  node "$HERE/series.mjs" --out "$OUT/endurance/series.html" "$OUT/endurance/series.ndjson"
elif [ "${SKIP_COST:-0}" != 1 ]; then
  start_collector "$OUT/cost"
  STEPS="${COST_STEPS:-12}" STEP_MS="${COST_STEP_MS:-800}" VITALS="${COST_VITALS:-off}" ROWS="${COST_ROWS:-0}" ORDER="${COST_ORDER:-alternate}" \
    bash "$HERE/cost.sh" "$PLATFORM" "$OUT/cost"
  stop_collector
fi
if [ "${LIVE:-0}" = 1 ]; then
  # One more launch with both SDKs, with a name that no other run has, for
  # the check of what the reference servers stored.
  start_collector "$OUT/check"
  PROVIDER=both ROUND="check-$PLATFORM-${GITHUB_RUN_ID:-local}" LAUNCHES=1 TAPS=off SDK_SETTINGS=shipped \
    bash "$HERE/soak.sh" "$PLATFORM" "$OUT/check"
  stop_collector
fi
node "$HERE/fields.mjs" --out "$OUT" || status=1
exit "$status"

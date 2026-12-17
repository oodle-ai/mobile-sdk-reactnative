#!/usr/bin/env bash
# Runs each crash and block on the crash reporter fixture
# (fixtures/crash-reporters), with the Oodle SDK, the reference SDK and a
# second crash reporter started in each order. The same cases also run
# without Oodle (controls): a report that the others get there and lose
# with Oodle is Oodle's fault. Each SDK also runs alone, to show what it
# reports with nothing next to it. check-crash-reporters.mjs makes the table.
#
# A failed case runs again, once: a reporter can lose a report by chance.
# The reference SDK loses its report of a JS fatal in about one run of
# four, so a case in which only reports of other SDKs are lost runs up to
# two more times. The run fails if the case fails each time. With more than
# MAX_RETRIES failed cases nothing runs again: that is not chance, and the
# job has a time limit.
#
# Each case keeps the device log of both launches (device.log), with the
# debug lines of the SDKs, to find why a report did not come.
#
# Then fields.mjs gives the detail of each SDK's reports (a stack, other
# threads, binary images) and the fields that only one SDK sends.
# FIELDS=0 leaves it out (js-fatal-trials.sh, which runs this script many
# times).
#
# Each case installs the app again, so no SDK has data or a system exit
# record of the case before, and has a mock collector and folder of its own.
# The faults are real faults in the app's code. A signal sent from outside
# does not go the way that a bad memory access goes on iOS (a Mach
# exception first).
#
# Usage: crash-reporters.sh android|ios <apk or .app> <output dir>
# Environment: KINDS and ORDERS (space-separated; an order is SDK names with
#   commas), GAP (ms between SDK starts: 1500 or 0), SIMULATOR (iOS,
#   default booted), MAX_RETRIES (default 5), CRASH_APP_ID and
#   CRASH_APP_PROCESS (the app, when it is not the crash reporter fixture),
#   AFTER_SECONDS (how long the start after a crash runs, to send it;
#   default 25).
set -euo pipefail
PLATFORM="${1:?android|ios}"
APP="${2:?apk or .app}"
OUT="$(mkdir -p "${3:?output dir}" && cd "$3" && pwd)"
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
PKG="${CRASH_APP_ID:-ai.oodle.crashers}"
PROCESS="${CRASH_APP_PROCESS:-Crashers}"
SIM="${SIMULATOR:-booted}"
ORDERS="${ORDERS:-second,reference,oodle second,oodle,reference reference,second,oodle reference,oodle,second oodle,second,reference oodle,reference,second second,reference reference,second oodle reference second}"
if [ "$PLATFORM" = android ]; then
  KINDS="${KINDS:-js jvm segv hang fatal-hang}"
  adb shell settings put global hide_error_dialogs 1
  # A larger buffer, so that the log of a case is complete.
  adb logcat -G 16M || true
else
  KINDS="${KINDS:-js segv trap objc hang fatal-hang}"
fi

app_pid() {
  if [ "$PLATFORM" = android ]; then
    adb shell pidof "$PKG" 2> /dev/null | tr -d '\r' || true
  else
    xcrun simctl spawn "$SIM" launchctl list 2> /dev/null | awk -v id="UIKitApplication:$PKG[" 'index($3, id) == 1 && $1 != "-" && !n++ { print $1 }'
  fi
}
install_fresh() {
  if [ "$PLATFORM" = android ]; then
    adb uninstall "$PKG" > /dev/null 2>&1 || true
    adb install "$APP" > /dev/null
  else
    xcrun simctl uninstall "$SIM" "$PKG" > /dev/null 2>&1 || true
    xcrun simctl install "$SIM" "$APP"
  fi
}
start_app() {
  if [ "$PLATFORM" = android ]; then
    adb shell am start -n "$PKG/.MainActivity" > /dev/null
  else
    xcrun simctl launch "$SIM" "$PKG" > /dev/null
  fi
}
stop_app() {
  if [ "$PLATFORM" = android ]; then
    adb shell am force-stop "$PKG"
  else
    xcrun simctl terminate "$SIM" "$PKG" > /dev/null 2>&1 || true
  fi
}

# save_device_log <file> <start of the case>. A log that cannot be read
# does not fail the run.
save_device_log() {
  if [ "$PLATFORM" = android ]; then
    adb logcat -d > "$1" 2>&1 || true
  else
    xcrun simctl spawn "$SIM" log show --style compact --info --start "$2" \
      --predicate "process == \"$PROCESS\"" > "$1" 2>&1 || true
  fi
}

COLLECTOR_PID=
stop_collector() {
  if [ -n "$COLLECTOR_PID" ]; then
    kill "$COLLECTOR_PID" 2> /dev/null || true
    wait "$COLLECTOR_PID" 2> /dev/null || true
    COLLECTOR_PID=
  fi
}
trap stop_collector EXIT
start_collector() {
  node "$REPO/scripts/mock-collector.mjs" --out "$1" > "$1/collector.log" 2>&1 &
  COLLECTOR_PID=$!
  for _ in $(seq 30); do
    curl -fsS http://localhost:4318/fixture/scenario > /dev/null 2>&1 && return 0
    sleep 1
  done
  cat "$1/collector.log"
  return 1
}

# set_scenario <name> <order> <kind> <block ms>
set_scenario() {
  local order="\"${2//,/\",\"}\""
  curl -fsS -X POST http://localhost:4318/fixture/scenario \
    -d "{\"name\":\"$1\",\"order\":[$order],\"kind\":\"$3\",\"ms\":$4,\"gap\":${GAP:-1500}}" > /dev/null
}

run_case() {
  local order="$1" kind="$2" dir app_kind="$2" ms=0 armed=0 pid ended=0 since
  dir="$OUT/$kind/$order"
  mkdir -p "$dir"
  case "$kind" in
    # A block that ends. Android's own limit for input is 5 s, but with no
    # input there is no system ANR.
    hang) app_kind=block ms=8000 ;;
    # A block that does not end: the app is ended while it is blocked.
    fatal-hang) app_kind=block ms=600000 ;;
  esac
  install_fresh
  start_collector "$dir"
  set_scenario case "$order" "$app_kind" "$ms"
  since=$(date '+%Y-%m-%d %H:%M:%S')
  if [ "$PLATFORM" = android ]; then adb logcat -c || true; fi
  start_app
  for _ in $(seq 90); do
    if grep -F '"kind":"ready"' "$dir/fixture.ndjson" > /dev/null 2>&1; then
      armed=1
      break
    fi
    sleep 1
  done
  pid=$(app_pid)
  case "$kind" in
    hang) sleep 20 ;;
    fatal-hang)
      sleep 3
      if [ "$PLATFORM" = android ]; then
        # Input that waits on a blocked main thread makes the system ANR.
        # With hide_error_dialogs the system then ends the app itself.
        adb shell input tap 300 600 > /dev/null 2>&1 &
        sleep 2
        adb shell input tap 300 600 > /dev/null 2>&1 &
        sleep 20
      else
        # The simulator has no watchdog, so end the app as the system would.
        sleep 12
        kill -KILL "$pid" 2> /dev/null || true
        sleep 2
      fi
      ;;
    *) sleep 10 ;;
  esac
  if [ -z "$(app_pid)" ] || [ "$(app_pid)" != "$pid" ]; then ended=1; fi
  # The next start sends what each SDK saved.
  stop_app
  set_scenario after "$order" none 0
  start_app
  sleep "${AFTER_SECONDS:-25}"
  stop_app
  stop_collector
  save_device_log "$dir/device.log" "$since"
  echo "{\"platform\":\"$PLATFORM\",\"kind\":\"$kind\",\"order\":\"$order\",\"armed\":$armed,\"ended\":$ended}" >> "$OUT/cases.ndjson"
  echo "$kind $order armed=$armed ended=$ended"
}

: > "$OUT/cases.ndjson"
rm -f "$OUT/first-failures.txt" "$OUT/failed-cases.txt" "$OUT/lost-cases.txt"
for kind in $KINDS; do
  for order in $ORDERS; do
    run_case "$order" "$kind"
  done
done
# run_again <file of cases> <name of the attempt that the folder keeps>
run_again() {
  local kind order
  # File descriptor 3: the device tools in run_case read standard input.
  while read -r kind order <&3; do
    echo "Run again: $kind $order"
    rm -rf "$OUT/$kind/$order.$2"
    mv "$OUT/$kind/$order" "$OUT/$kind/$order.$2"
    run_case "$order" "$kind"
  done 3< "$1"
}
check() {
  node "$HERE/check-crash-reporters.mjs" --out "$OUT" "$@"
}
# A report, not a check: it fails only when the script cannot run.
fields() {
  [ "${FIELDS:-1}" = 1 ] || return 0
  node "$HERE/fields.mjs" --out "$OUT"
}

if check --first; then
  fields
  exit 0
fi
count=$(awk 'END { print NR }' "$OUT/failed-cases.txt")
if [ "$count" -gt 0 ] && [ "$count" -le "${MAX_RETRIES:-5}" ]; then
  /bin/cp -f "$OUT/failures.txt" "$OUT/first-failures.txt"
  run_again "$OUT/failed-cases.txt" first
  for attempt in second third; do
    if check --first; then break; fi
    [ -s "$OUT/lost-cases.txt" ] || break
    /bin/cp -f "$OUT/lost-cases.txt" "$OUT/run-again.txt"
    run_again "$OUT/run-again.txt" "$attempt"
  done
fi
status=0
check || status=$?
fields
exit "$status"

#!/usr/bin/env bash
# Runs the crash and offline scenarios on the fixture app, after the smoke
# run, on the same emulator or simulator and mock collector.
#
# Each scenario starts the app with a command that the app reads from the
# collector (fixtures/fieldwork/src/scenario.ts), ends the app the way the
# scenario says, starts it again, and lets it send what it saved. Then
# check-scenarios.mjs checks what the collector got. The fixture runs the
# Oodle SDK and the reference SDK together, so every crash also checks that
# each SDK still gets the crash when the other one is installed.
#
# Usage: scenarios.sh android|ios <collector dir>
# Environment:
#   SCENARIOS             the scenarios to run, from js-fatal, jvm-crash,
#                         signal-crash, launches, offline and
#                         collector-garbage, with spaces between them.
#                         Default: all of them.
#   REFERENCE_SDK_VERSION the version in the app, when it is not the default.
#   LOSE_REFERENCE_CRASH  1: the collector drops the reference SDK uploads
#                         of the first js-fatal run, as if the reference SDK
#                         lost its crash. Then the js-fatal retry must run
#                         and must get the crash. Without this, the retry
#                         runs only when the reference SDK really loses
#                         the crash, which is rare, so its path is not
#                         tested. The compare workflow sets it.
set -euo pipefail
PLATFORM="${1:?android|ios}"
OUT="${2:?collector dir}"
COLLECTOR=http://localhost:4318
HERE="$(cd "$(dirname "$0")" && pwd)"
EVENTS="$OUT/events.ndjson"
REFERENCE="$OUT/reference.ndjson"
DROPPED="$OUT/reference-dropped.ndjson"
SCENARIOS="${SCENARIOS:-js-fatal jvm-crash signal-crash launches offline collector-garbage}"
LOSE_REFERENCE_CRASH="${LOSE_REFERENCE_CRASH:-0}"
# The Android build of the reference SDK v2 has no native crash reporter, so
# it cannot report a signal. Oodle's report of it is checked all the same.
REFERENCE_SIGNAL_CRASH=1
case "$PLATFORM:${REFERENCE_SDK_VERSION:-}" in android:2.*) REFERENCE_SIGNAL_CRASH=0 ;; esac
RAN="$OUT/scenarios.txt"
: > "$RAN"
# app_pid, start_app, kill_app.
. "$HERE/device.sh"

if [ "$PLATFORM" = android ]; then
  # A JVM exception on the main thread of the app.
  jvm_crash() { adb shell am crash "$PKG"; }
  # A fatal signal. The shell user cannot signal an app process, so this
  # needs root, which emulator images without Play services allow.
  signal_crash() { adb shell kill -SEGV "$(app_pid)"; }
  # The same signal, but the system takes more than a second to write the
  # tombstone, as it can for a large app. It then does not add the tombstone
  # to the exit record. The writer first waits for tombstoned, which is
  # stopped, so that it cannot finish before the first stop. Then it runs in
  # short steps, because it takes the time of the crash in one of them. An
  # error must not leave a process stopped.
  slow_signal_crash() {
    adb shell "kill -STOP \$(pidof tombstoned)
      kill -SEGV $(app_pid)
      sleep 1
      writer=\$(pidof crash_dump64 crash_dump32)
      kill -STOP \$writer
      kill -CONT \$(pidof tombstoned)
      for i in \$(seq 8); do
        kill -CONT \$writer 2> /dev/null
        sleep 0.03
        kill -STOP \$writer 2> /dev/null
        sleep 1.3
        [ -n \"\$(pidof crash_dump64 crash_dump32)\" ] || break
      done
      kill -CONT \$writer 2> /dev/null" || true
  }
  after_crash() {
    # A crash dialog in front would hide the next start.
    adb shell am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS > /dev/null || true
  }
  CAN_SIGNAL=0
  adb root || true
  # adbd restarts as root, and wait-for-device can return before the old
  # connection drops.
  sleep 3
  adb wait-for-device
  if [ "$(adb shell id -u | tr -d '\r')" = 0 ]; then CAN_SIGNAL=1; fi
  # The second crash of an app within a minute shows the "keeps stopping"
  # dialog, and the process does not end until the dialog is closed. The
  # scenarios crash the app one after another, so the dialogs are off.
  adb shell settings put global hide_error_dialogs 1
  # The device log of the scenarios is kept with the collector data, for
  # a run that fails.
  adb logcat -c || true
  trap 'adb logcat -d > "$OUT/scenarios-logcat.txt" 2> /dev/null || true' EXIT
else
  # Simulator apps are processes of the host user, so the host can signal them.
  signal_crash() { kill -SEGV "$(app_pid)"; }
  after_crash() { :; }
  CAN_SIGNAL=1
  # The simulator log of the scenarios is kept with the collector data,
  # as the device log is on Android.
  LOG_START=$(date '+%Y-%m-%d %H:%M:%S')
  trap 'xcrun simctl spawn booted log show --style compact --start "$LOG_START" \
    --predicate "process == \"OodleExample\" OR (process == \"runningboardd\" AND eventMessage CONTAINS \"OodleExample\")" \
    > "$OUT/scenarios-simulator-log.txt" 2> /dev/null || true' EXIT
fi

# runs <scenario>: SCENARIOS includes it.
runs() { [[ " $SCENARIOS " == *" $1 "* ]]; }

# set_scenario <name> [order] [offline] [reference: store|drop]
set_scenario() {
  local body
  body=$(printf '{"name":"%s","order":"%s","offline":%s,"reference":"%s"}' "$1" "${2:-oodle-first}" "${3:-false}" "${4:-store}")
  curl -fsS -X POST "$COLLECTOR/fixture/scenario" -d "$body" > /dev/null
}

# wait_for <what> <seconds> <command...>
wait_for() {
  local what="$1" seconds="$2"
  shift 2
  for _ in $(seq "$seconds"); do
    if "$@"; then return 0; fi
    sleep 1
  done
  echo "Timed out after ${seconds}s waiting for $what"
  return 1
}

# set_scenario_json <json>: a scenario with fields that set_scenario does not set.
set_scenario_json() {
  curl -fsS -X POST "$COLLECTOR/fixture/scenario" -d "$1" > /dev/null
}

count() {
  local n
  n=$(grep -cF "$1" "$EVENTS" 2> /dev/null) || true
  echo "${n:-0}"
}
armed() { [ "$(count "\"action_name\":\"scenario:$1\"")" -gt 0 ]; }
# The process with this pid has ended. A new process of the app does not
# count: on Android a WorkManager job of the reference SDK can start one
# in the background just after a crash.
pid_gone() { ! app_pid | tr ' ' '\n' | grep -x "$1" > /dev/null; }
more_crashes_than() { [ "$(count '"error_is_crash":1')" -gt "$1" ]; }
# The second grep reads all its input (no -q). A `grep -q` that stops at
# the first match can end the first grep with SIGPIPE, and with pipefail
# a crash that arrived then reads as not arrived. The body is a JSON string
# in the line, so its quotes have a backslash. A handled error has
# is_crash false, and it is not the crash.
# reference_crash <scenario> [file]: the file of stored uploads by default.
reference_crash() { grep -F "\"scenario\":\"$1\"" "${2:-$REFERENCE}" 2> /dev/null | grep -F 'is_crash\":true' > /dev/null; }
offline_actions_sent() { [ "$(count '"action_name":"Offline action')" -ge 3 ]; }
walk_done() { [ "$(count "\"action_name\":\"soak:done:$1\"")" -gt 0 ]; }

# crash_run <name> <order> <self|jvm|signal|slow-signal> [reference: store|drop]
crash_run() {
  local name="$1" order="$2" how="$3" reference="${4:-store}" crashes pid file="$REFERENCE"
  [ "$reference" = store ] || file="$DROPPED"
  echo "--- scenario $name ($order, $how, reference uploads: $reference)"
  set_scenario "$name" "$order" false "$reference"
  start_app
  wait_for "the app to send scenario:$name" 60 armed "$name"
  pid=$(app_pid | awk '{ print $1 }')
  case "$how" in
    jvm) jvm_crash ;;
    signal) signal_crash ;;
    slow-signal) slow_signal_crash ;;
    self) ;; # The app throws the JS fatal error itself.
  esac
  wait_for "the app to end" 30 pid_gone "$pid"
  after_crash
  crashes=$(count '"error_is_crash":1')
  # The next start sends the crash. Its uploads are tagged with this name.
  set_scenario "after-$name" "$order" false "$reference"
  start_app
  wait_for "the Oodle crash report of $name" 60 more_crashes_than "$crashes"
  # check-scenarios.mjs reports a missing reference SDK crash; do not stop here.
  # A new process opens a new connection, and on the CI macOS runners the
  # system proxy lookup for it can take about 30 s, on top of the upload
  # delay of the reference SDK.
  # With dropped uploads, the wait also keeps a late upload of this crash
  # out of the next run.
  if [[ "$how" != *signal ]] || [ "$REFERENCE_SIGNAL_CRASH" = 1 ]; then
    wait_for "the reference SDK crash report of $name" 90 reference_crash "after-$name" "$file" || true
  fi
  echo "$name" >> "$RAN"
}

# js_fatal_reference_crash: a js-fatal run so far has the reference crash.
js_fatal_reference_crash() {
  local name
  for name in $(grep -x 'js-fatal.*' "$RAN" || true); do
    if reference_crash "$name" || reference_crash "after-$name"; then return 0; fi
  done
  return 1
}

if runs js-fatal; then
  # The reference SDK writes its JS crash on native background queues, and
  # passes the crash on to the next handler after its own short wait. React
  # Native can end the process before the write is done, and the reference
  # SDK then loses the crash. A second run tells that race from a crash
  # chain that the Oodle SDK broke: a broken chain loses the crash in all
  # runs. check-scenarios.mjs passes the reference check of js-fatal when
  # one of the runs has the crash. With LOSE_REFERENCE_CRASH the first run
  # always loses it, so the retry can lose it in the race too: it then gets
  # one more run, as the first run gets one.
  if [ "$LOSE_REFERENCE_CRASH" = 1 ]; then
    crash_run js-fatal oodle-first self drop
    retries="js-fatal-retry js-fatal-retry-2"
  else
    crash_run js-fatal oodle-first self
    retries="js-fatal-retry"
  fi
  for name in $retries; do
    if js_fatal_reference_crash; then break; fi
    echo "The reference SDK did not report the crash of js-fatal; running it again as $name"
    crash_run "$name" oodle-first self
  done
fi
if [ "$PLATFORM" = android ] && runs jvm-crash; then
  crash_run jvm-crash oodle-first jvm
  crash_run jvm-crash-reference-first reference-first jvm
fi
if runs signal-crash; then
  if [ "$CAN_SIGNAL" = 1 ]; then
    # On iOS, the reference SDK v2 does not pass a signal on to the handler
    # before it, so Oodle gets the signal only when it starts second.
    case "$PLATFORM:${REFERENCE_SDK_VERSION:-}" in
      ios:2.*) ;;
      *) crash_run signal-crash oodle-first signal ;;
    esac
    crash_run signal-crash-reference-first reference-first signal
    if [ "$PLATFORM" = android ]; then crash_run signal-crash-slow-dump oodle-first slow-signal; fi
  else
    echo "SKIP signal-crash: adb root is not available on this emulator image"
  fi
fi

# The ways that Android starts an app, for the app start time (LaunchTracker.kt).
if [ "$PLATFORM" = android ] && runs launches; then
  # A cold start. Then the activity ends and the process stays: a start
  # with CLEAR_TASK ends the activity in the background and makes a new one.
  echo "--- scenario launch-cold"
  set_scenario launch-cold
  start_app
  wait_for "the app to send scenario:launch-cold" 60 armed launch-cold
  background_app
  sleep 3
  adb shell am start -W -f 0x10008000 -n "$PKG/.MainActivity" > /dev/null
  sleep 5
  # Android ends the process in the background, and the user comes back.
  echo "--- scenario launch-restored"
  set_scenario launch-restored
  background_app
  sleep 5
  launch_pid=$(app_pid | awk '{ print $1 }')
  adb shell am kill "$PKG"
  wait_for "the background process to end" 20 pid_gone "$launch_pid"
  foreground_app
  wait_for "the app to send scenario:launch-restored" 60 armed launch-restored
  # A broadcast starts the process, as a push message does, and the user
  # opens the app later. The receiver is one of a library that each React
  # Native app has; the shell may call it.
  echo "--- scenario launch-prestarted"
  set_scenario launch-prestarted
  kill_app
  adb shell am broadcast -f 32 -a androidx.profileinstaller.action.SKIP_FILE \
    -n "$PKG/androidx.profileinstaller.ProfileInstallReceiver" > /dev/null
  sleep 3
  # With no process, the start below is a cold one, and the check fails.
  echo "The process before the activity: $(app_pid)"
  sleep 12
  foreground_app
  wait_for "the app to send scenario:launch-prestarted" 60 armed launch-prestarted
  sleep 5
  echo launches >> "$RAN"
fi

# No network, then the app is killed without a background event, so only
# what the SDK saved after the failed sends survives. The next start, with
# the network back, sends it.
if runs offline; then
  echo "--- scenario offline"
  set_scenario offline oodle-first true
  start_app
  # The app saves to device storage, which CI cannot see. The time covers
  # the start, the scenario's actions, one flush and the save delay.
  sleep 20
  kill_app
  set_scenario after-offline
  start_app
  wait_for "the offline actions" 60 offline_actions_sent
  echo offline >> "$RAN"
fi

# The collector answers each Oodle upload with garbage: a page with
# success, 4xx and 5xx with bad headers, a cut answer, no answer, a reset
# (scripts/mock-collector.mjs, GARBAGE_REPLIES). The app must run its soak
# walk to the end and still run after it. A start with the collector back
# to normal then sends a crash, if the SDK ended the app.
if runs collector-garbage; then
  echo "--- scenario collector-garbage"
  set_scenario_json '{"name":"collector-garbage","collector":"garbage","steps":24,"seed":7}'
  start_app
  wait_for "the app to send scenario:collector-garbage" 60 armed collector-garbage
  garbage_pid=$(app_pid | awk '{ print $1 }')
  wait_for "the walk of collector-garbage to end" 120 walk_done collector-garbage
  # Time for more uploads, with their garbage answers and retries.
  sleep 20
  # The process that ran the walk must still run. A new process of the app
  # does not count (pid_gone). With no pid, the app ended before the walk.
  if [ -z "$garbage_pid" ] || pid_gone "$garbage_pid"; then
    echo "app-ended" > "$OUT/collector-garbage.txt"
  else
    echo "app-runs" > "$OUT/collector-garbage.txt"
  fi
  set_scenario after-collector-garbage
  start_app
  sleep 20
  echo collector-garbage >> "$RAN"
fi

set_scenario none
node "$HERE/check-scenarios.mjs" --out "$OUT" --platform "$PLATFORM" \
  --scenarios "$SCENARIOS" --lose-reference-crash "$LOSE_REFERENCE_CRASH" \
  --reference-signal-crash "$REFERENCE_SIGNAL_CRASH"

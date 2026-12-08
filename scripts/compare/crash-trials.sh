#!/usr/bin/env bash
# Counts how often a JS fatal error is lost, for three setups in turn:
#   oodle-first      both SDKs, Oodle starts first
#   reference-first  both SDKs, the reference SDK starts first
#   reference-only   the reference SDK alone
# Each trial clears the app data, so a report that arrives belongs to it.
# The app throws the error itself (fixtures/fieldwork/src/scenario.ts).
#
# Usage: crash-trials.sh android|ios <collector dir>
# Environment: CRASH_TRIALS, the trials for each setup (default 30).
# The mock collector must run, and the app must be installed.
set -euo pipefail
PLATFORM="${1:?android|ios}"
OUT="${2:?collector dir}"
HERE="$(cd "$(dirname "$0")" && pwd)"
TRIALS="${CRASH_TRIALS:-30}"
EVENTS="$OUT/events.ndjson"
REFERENCE="$OUT/reference.ndjson"
RESULTS="$OUT/trials.txt"
: > "$RESULTS"
. "$HERE/../ci/device.sh"
if [ "$PLATFORM" = android ]; then
  adb shell settings put global hide_error_dialogs 1
fi

set_scenario() {
  curl -fsS -X POST http://localhost:4318/fixture/scenario \
    -d "$(printf '{"name":"%s","order":"%s","provider":"%s"}' "$1" "$2" "$3")" > /dev/null
}
# The greps read all their input (no -q): see scripts/ci/scenarios.sh.
reference_crash() { grep -F "\"scenario\":\"$1\"" "$REFERENCE" 2> /dev/null | grep -F 'is_crash\":true' > /dev/null; }
reference_got() { reference_crash "$1" || reference_crash "after-$1"; }
oodle_crashes() {
  local n
  n=$(grep -cF '"error_is_crash":1' "$EVENTS" 2> /dev/null) || true
  echo "${n:-0}"
}
pid_gone() { ! app_pid | tr ' ' '\n' | grep -x "$1" > /dev/null; }

trial() {
  local setup="$1" name="$2" order=oodle-first provider=both pid before oodle=- reference=no ended=no
  [ "$setup" = oodle-first ] || order=reference-first
  [ "$setup" != reference-only ] || provider=reference
  kill_app > /dev/null 2>&1 || true
  clear_app_data
  before=$(oodle_crashes)
  set_scenario "$name" "$order" "$provider"
  start_app
  sleep 2
  pid=$(app_pid | awk '{ print $1 }')
  for _ in $(seq 60); do
    if [ -z "$pid" ] || pid_gone "$pid"; then ended=yes; break; fi
    sleep 1
  done
  set_scenario "after-$name" "$order" "$provider"
  start_app
  for _ in $(seq 90); do
    if reference_got "$name" && { [ "$provider" = reference ] || [ "$(oodle_crashes)" -gt "$before" ]; }; then break; fi
    sleep 1
  done
  if reference_got "$name"; then reference=yes; fi
  if [ "$provider" = both ]; then
    oodle=no
    if [ "$(oodle_crashes)" -gt "$before" ]; then oodle=yes; fi
  fi
  echo "$setup $name ended=$ended reference=$reference oodle=$oodle" | tee -a "$RESULTS"
}

n=0
for _ in $(seq "$TRIALS"); do
  for setup in oodle-first reference-first reference-only; do
    n=$((n + 1))
    # The name must match the JS fatal scenario of the app.
    trial "$setup" "js-fatal-retry-$n"
  done
done

summary() {
  echo "## JS fatal trials ($PLATFORM)"
  echo
  echo '| Setup | Trials | Reference SDK lost | Oodle lost |'
  echo '|---|---|---|---|'
  awk '{ t[$1]++; if ($4 == "reference=no") r[$1]++; if ($5 == "oodle=no") o[$1]++ }
    END { for (s in t) printf "| %s | %d | %d | %s |\n", s, t[s], r[s], (s == "reference-only" ? "-" : o[s] + 0) }' "$RESULTS"
}
summary | tee "$OUT/trials.md"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then cat "$OUT/trials.md" >> "$GITHUB_STEP_SUMMARY"; fi

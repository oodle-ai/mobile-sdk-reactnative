#!/usr/bin/env bash
# Repeats the JavaScript fatal case of crash-reporters.sh, to count how
# often a reporter loses its report. One case is not a rate: a report can
# be lost by chance. Each trial runs the two setups of an app that adds
# Oodle: the reference SDK and the second reporter, without Oodle and
# with it (started in the order reference, oodle, second), with no wait
# between the SDKs.
#
# Usage: js-fatal-trials.sh android|ios <apk or .app> <output dir> <trials>
set -euo pipefail
PLATFORM="${1:?android|ios}"
APP="${2:?apk or .app}"
OUT="$(mkdir -p "${3:?output dir}" && cd "$3" && pwd)"
TRIALS="${4:?trials}"
HERE="$(cd "$(dirname "$0")" && pwd)"

for i in $(seq 1 "$TRIALS"); do
  # The check of one trial fails on a lost report, which is what the
  # trials count, so its result does not stop them.
  KINDS=js ORDERS="reference,second reference,oodle,second" GAP=0 MAX_RETRIES=0 FIELDS=0 \
    bash "$HERE/crash-reporters.sh" "$PLATFORM" "$APP" "$OUT/trial-$i" > "$OUT/trial-$i.log" 2>&1 || true
  # The device logs are large, and the counts do not need them.
  find "$OUT/trial-$i" -name device.log -delete
  node "$HERE/count-js-fatal-trials.mjs" "$OUT" > "$OUT/trials.md"
  echo "$(date -u +%T) trial $i of $TRIALS done"
done
cat "$OUT/trials.md"
# A lost report does not fail the run, but trials that did not run do.
if ! grep -q '^| reference' "$OUT/trials.md"; then
  echo "No trial ran its crash. See the trial logs."
  exit 1
fi
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then cat "$OUT/trials.md" >> "$GITHUB_STEP_SUMMARY"; fi

#!/usr/bin/env bash
# Runs a command again when it fails. Use it only for the steps that
# download dependencies (npm, Bundler, CocoaPods, Homebrew): a package
# server that is slow or down for some minutes must not fail a run that
# takes an hour. Do not use it for a build or a check: a failure there
# is real, and a retry only makes the run longer.
#
# Usage: retry.sh <command> [args...]
# Or source this file and call retry, to retry a shell function.
# RETRY_ATTEMPTS (default 3) sets the number of attempts. RETRY_DELAY
# (default 30) sets the seconds before the second attempt; the wait
# doubles after each failure.
retry() {
  local attempts="${RETRY_ATTEMPTS:-3}" delay="${RETRY_DELAY:-30}" n=1 status
  until "$@"; do
    status=$?
    if [ "$n" -ge "$attempts" ]; then
      echo "::error::Failed $attempts times (exit $status): $*" >&2
      return "$status"
    fi
    # A warning, so a retry that then passes stays visible on the run.
    echo "::warning::Attempt $n of $attempts failed (exit $status): $*. Next attempt in ${delay}s." >&2
    sleep "$delay"
    n=$((n + 1))
    delay=$((delay * 2))
  done
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -uo pipefail
  retry "$@"
fi

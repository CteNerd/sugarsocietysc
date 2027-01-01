#!/usr/bin/env bash
# Validates a manual preview/release request. Inputs: MODE, COMMIT_SHA, SOURCE_REF, RELEASE_SHA.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

case "${MODE:-}" in
  preview) ;;
  release)
    [[ "${SOURCE_REF:-}" == "refs/heads/main" ]] || fail "Releases must run from main."
    [[ "${COMMIT_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || fail "A release needs the full 40-character commit_sha."
    ;;
  *) fail "mode must be preview or release." ;;
esac

if [[ -n "${COMMIT_SHA:-}" && "$COMMIT_SHA" != "${RELEASE_SHA:-}" ]]; then
  fail "commit_sha $COMMIT_SHA is not the commit this run would deploy (${RELEASE_SHA:-unknown})."
fi

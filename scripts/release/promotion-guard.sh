#!/usr/bin/env bash
# Runs in the production job, after approval. Inputs: VERIFIED_SHA (set only by a passing staging
# smoke test), RELEASE_SHA, SOURCE_REF, REPOSITORY, GH_TOKEN.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ "${SOURCE_REF:-}" == "refs/heads/main" ]] || fail "Production deployments must use main."
[[ -n "${VERIFIED_SHA:-}" ]] || fail "No passing staging smoke test was recorded for this run."
[[ "$VERIFIED_SHA" == "${RELEASE_SHA:-}" ]] ||
  fail "Staging verified $VERIFIED_SHA, not the commit being promoted (${RELEASE_SHA:-unknown})."

main_sha="$(gh api "repos/$REPOSITORY/git/ref/heads/main" --jq .object.sha)"
[[ "$main_sha" == "$RELEASE_SHA" ]] ||
  fail "Main advanced after staging validation. Release the newer main commit instead."

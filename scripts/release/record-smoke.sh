#!/usr/bin/env bash
# Records the commit as smoke-verified only if every deployed check ran and passed.
# Usage: record-smoke.sh <playwright-json-report>. Inputs: GITHUB_SHA, GITHUB_OUTPUT.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

report="${1:-}"
[[ -s "$report" ]] || fail "Smoke report is missing."
node -e '
  const { stats } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (!(stats.expected > 0) || stats.skipped !== 0 || stats.unexpected !== 0 || stats.flaky !== 0) {
    console.error("Smoke checks did not all run and pass: " + JSON.stringify(stats));
    process.exit(1);
  }
' "$report" || fail "Staging smoke tests do not qualify this commit for production."

head_sha="$(git rev-parse HEAD)"
[[ "$head_sha" == "${GITHUB_SHA:-}" ]] || fail "Checked-out commit differs from the run commit."
echo "sha=$head_sha" >> "$GITHUB_OUTPUT"

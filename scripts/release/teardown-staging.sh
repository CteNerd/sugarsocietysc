#!/usr/bin/env bash
# Deletes the temporary staging Api and Data stacks, in that order. Takes no arguments: the target
# is always staging. Runs only in GitHub Actions so that it holds the aws-release lock.
# Inputs: CONFIRM, AWS_ACCOUNT_ID, GITHUB_ACTIONS, GITHUB_REF.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

readonly TARGET_ENV="dev"
readonly STACKS=("SugarSocietySc-dev-Api" "SugarSocietySc-dev-Data")

[[ $# -eq 0 ]] || fail "This script takes no arguments; it only ever targets staging."
[[ "${GITHUB_ACTIONS:-}" == "true" ]] || fail "Run staging teardown from its workflow, not by hand."
[[ "${GITHUB_REF:-}" == "refs/heads/main" ]] || fail "Staging teardown must run from main."
[[ "${CONFIRM:-}" == "teardown SugarSocietySc-dev" ]] ||
  fail "Type exactly: teardown SugarSocietySc-dev"

cd "$repo_root/packages/infra"
expected_account="$(node -p "require('./cdk.json').context.environments.dev.account")"
[[ "${AWS_ACCOUNT_ID:-}" == "$expected_account" ]] || fail "AWS_ACCOUNT_ID does not match cdk.json."
actual_account="$(aws sts get-caller-identity --query Account --output text)"
[[ "$actual_account" == "$expected_account" ]] || fail "Authenticated AWS account does not match."

# Check both stacks before deleting either.
present=()
for stack in "${STACKS[@]}"; do
  status="$(stack_status "$stack")"
  [[ "$status" != "ABSENT" ]] || { echo "$stack is already absent."; continue; }
  [[ "$status" != *_IN_PROGRESS ]] || fail "$stack is $status; another operation is active."
  tag="$(aws cloudformation describe-stacks --stack-name "$stack" \
    --query "Stacks[0].Tags[?Key=='Environment'].Value | [0]" --output text)"
  [[ "$tag" == "$TARGET_ENV" ]] || fail "$stack is not tagged Environment=$TARGET_ENV."
  present+=("$stack")
done

for stack in ${present[@]+"${present[@]}"}; do
  npx cdk destroy -c env="$TARGET_ENV" "$stack" --exclusively --force
  [[ "$(stack_status "$stack")" == "ABSENT" ]] || fail "$stack still exists after destroy."
done

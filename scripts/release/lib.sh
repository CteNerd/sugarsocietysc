#!/usr/bin/env bash
# Shared helpers for the release scripts. Source this file; do not run it.

fail() {
  echo "::error::$*" >&2
  exit 1
}

# Prints the stack status, or ABSENT only when CloudFormation positively says the stack does not
# exist. Any other error (access denied, throttling, expired session) returns non-zero.
stack_status() {
  local name="$1" output
  if output="$(aws cloudformation describe-stacks --stack-name "$name" \
    --query 'Stacks[0].StackStatus' --output text 2>&1)"; then
    [[ "$output" =~ ^[A-Z_]+$ ]] || { echo "::error::Unreadable status for $name." >&2; return 1; }
    printf '%s' "$output"
  elif [[ "$output" == *"(ValidationError)"*"Stack with id $name does not exist"* ]]; then
    printf 'ABSENT'
  else
    echo "::error::Cannot determine whether $name exists: $output" >&2
    return 1
  fi
}

#!/usr/bin/env bash
# Blocks a NAT-free deployment unless it cannot strand a Lambda. Inputs: DEPLOY_ENV, NAT_COUNT.
# Every inventory call must succeed; an unreadable or ambiguous answer blocks the deployment.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ "${DEPLOY_ENV:-}" == "dev" || "${DEPLOY_ENV:-}" == "prod" ]] || fail "DEPLOY_ENV must be dev or prod."
[[ "${NAT_COUNT:-}" =~ ^[0-9]+$ ]] || fail "NAT_COUNT must be a number."
[[ "$NAT_COUNT" == "0" ]] || exit 0

api_stack="SugarSocietySc-${DEPLOY_ENV}-Api"
api_status="$(stack_status "$api_stack")"

if [[ "$api_status" != "ABSENT" ]]; then
  # Existing deployment: every deployed API Lambda must already be non-VPC on the Data API.
  functions="$(aws cloudformation list-stack-resources \
    --stack-name "$api_stack" \
    --query "StackResourceSummaries[?ResourceType=='AWS::Lambda::Function'].PhysicalResourceId" \
    --output text)"
  [[ -n "$functions" && "$functions" != "None" ]] ||
    fail "$api_stack ($api_status) has no readable Lambdas. Deploy and verify Data API with NAT retained before removing NAT."
  for function_name in $functions; do
    config="$(aws lambda get-function-configuration \
      --function-name "$function_name" \
      --query '{vpcId:VpcConfig.VpcId,driver:Environment.Variables.DATABASE_DRIVER}' \
      --output json)"
    node -e 'const c = JSON.parse(process.argv[1]); process.exit(c.vpcId || c.driver !== "data-api" ? 1 : 0)' "$config" ||
      fail "Every deployed API Lambda must be non-VPC and use Data API before NAT removal ($function_name is not)."
  done
  exit 0
fi

# Clean bootstrap: staging only, and only with positive evidence that nothing depends on a NAT.
[[ "$DEPLOY_ENV" == "dev" ]] || fail "$api_stack is absent. Only staging may be bootstrapped without a NAT."

nats="$(aws ec2 describe-nat-gateways \
  --query 'NatGateways[].{id:NatGatewayId,state:State,tags:Tags}' --output json)" ||
  fail "Cannot list NAT gateways."
node -e '
  const list = JSON.parse(process.argv[1]);
  if (!Array.isArray(list)) throw new Error("unexpected NAT inventory");
  for (const nat of list) {
    if (nat.state === "deleted") continue;
    const tags = Object.fromEntries((nat.tags || []).map((t) => [t.Key, t.Value]));
    const stack = tags["aws:cloudformation:stack-name"];
    const staging = [stack, tags.Name].some((v) => v && v.startsWith("SugarSocietySc-dev-")) ||
      (tags.Project === "SugarSocietySC" && tags.Environment !== "prod");
    if (staging) { console.error(`Staging NAT exists: ${nat.id}`); process.exit(1); }
    if (!stack) { console.error(`Cannot attribute NAT ${nat.id} to an environment`); process.exit(1); }
  }
' "$nats" || fail "Cannot establish that no staging NAT exists."

interfaces="$(aws ec2 describe-network-interfaces \
  --filters 'Name=description,Values=AWS Lambda VPC ENI-SugarSocietySc-dev-*' \
  --query 'NetworkInterfaces[].NetworkInterfaceId' --output json)" ||
  fail "Cannot list staging Lambda network interfaces."
node -e 'const l = JSON.parse(process.argv[1]); process.exit(Array.isArray(l) && l.length === 0 ? 0 : 1)' "$interfaces" ||
  fail "Staging Lambda network interfaces exist; a VPC-attached Lambda may remain."

echo "Clean NAT-free staging bootstrap: $api_stack is absent and no staging NAT or Lambda interface exists."

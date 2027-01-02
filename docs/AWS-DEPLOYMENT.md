# AWS Deployment Setup

A push to `main` runs [Release CI](../.github/workflows/ci.yml) only. It deploys nothing. Deployments
are manual runs of the [Deploy to AWS workflow](../.github/workflows/deploy-aws.yml), in one of two modes:

- `preview`: validate the selected branch, deploy it to staging and run the deployed smoke tests.
- `release`: `main` only, with `commit_sha` set to the full SHA of the commit being released. Deploy
  that commit to staging, pass the smoke tests, then request production approval for the same commit.

Production runs only when every staging smoke check ran and passed for that commit. Missing, skipped,
failed or cancelled checks block it. See [Release-only staging](#release-only-staging) for the sequence.

The [single-environment reusable workflow](../.github/workflows/deploy-environment.yml) deploys CDK,
applies migrations, publishes the CRA build, waits for CloudFront invalidation and runs the same
API/desktop/mobile tests in one job. All checkouts are pinned to the triggering SHA, not a moving
branch. Only deployment and teardown jobs request OIDC.

## GitHub configuration

Create `dev` and `prod` GitHub Environments under Settings → Environments. Configure these **variables**
in each environment. Require reviewers for `prod` and restrict its deployment branches to `main`;
restrict `dev` to the branches your team intends to deploy.

Production currently has required review and a main-only branch policy; preserve both. The workflow
does not create these GitHub protection rules, so retain them even when changing pipeline YAML.
Merging deploys nothing.

### Release sequencing and shared staging

The orchestrator holds the `aws-release` concurrency group across validation, staging deployment/tests,
production approval and production deployment/tests. Previews and staging teardown use the same group. This deliberately
blocks other releases and previews while a production approval is pending; approve, reject or cancel
the pending run to free staging. Running deployments are never automatically cancelled.

GitHub concurrency keeps one running and one pending run; a newer request can replace an older
pending run, and ordering is not guaranteed. This is a latest-pending-release policy, not a FIFO queue.
After approval, production compares the triggering SHA with current main and fails before assuming
AWS credentials if it is stale. Resume the newest main release instead; do not approve an old run
expecting it to deploy current source. Direct CLI deployments bypass this workflow lock and must not
be run concurrently.

Production artifacts are rebuilt for production-specific configuration from the exact staging-tested
source SHA; they are not byte-identical copies of the staging frontend/CDK assembly. Initial CI tests
and read-only staging smoke tests do not prove all business acceptance criteria: reviewers must still
check the outstanding checkout, authentication and operational acceptance gates before approval.

Configure branch protection/rulesets for `main` to require **Release gate** from
[Release CI](../.github/workflows/ci.yml), and require branches to be up to date before merging.
The gate always runs, including documentation-only PRs, and requires successful API, infrastructure,
and frontend jobs. Workflow changes do not configure repository protection automatically.

| Variable | Purpose |
| --- | --- |
| `AWS_REGION` | Must match that environment's `packages/infra/cdk.json` region. |
| `AWS_ACCOUNT_ID` | AWS account the workflow is allowed to deploy into; the workflow checks the assumed account. |
| `AWS_DEPLOY_ROLE_ARN` | IAM role ARN that trusts this repository's GitHub OIDC identity. |
| `WEB_DOMAIN_NAME` | Frontend host configured for that environment in CDK (for example, dev or production host). |
| `STRIPE_PUBLISHABLE_KEY` | Stripe publishable key for the matching environment; this is public frontend configuration, not a secret. |
| `NEWSLETTER_FROM_EMAIL` | SES-verified sender address for campaign email in the matching AWS account/region. |
| `NEWSLETTER_SIGNATURE` | Standard email signature displayed below admin-composed campaign text; defaults to the business name if omitted. |
| `RECAPTCHA_SITE_KEY` | Public Google reCAPTCHA v2 checkbox site key for the matching environment's website domain. |

No long-lived AWS access key is needed in GitHub, and the workflow needs no GitHub Actions secrets:
it requests short-lived credentials through GitHub OIDC. Keep Stripe secret/webhook keys, Google OAuth
client secret, and database credentials in AWS Secrets Manager, not GitHub Actions or source control.
Cognito, API, bucket, and distribution values are read from deployed CloudFormation outputs by the
workflow.

## Google reCAPTCHA for the Contact form

1. Open the [Google reCAPTCHA Admin Console](https://www.google.com/recaptcha/admin/create) and register
   a site using **Challenge (v2)** → **"I'm not a robot" Checkbox**.
2. Add the exact website host for each environment to its allowed domains. Add `localhost` for local
   development. Google provides a public **site key** and a private **secret key**.
3. Set the public site key as the `RECAPTCHA_SITE_KEY` variable in each matching GitHub Environment.
   The deploy workflow exposes it only to the frontend build as `REACT_APP_RECAPTCHA_SITE_KEY`.
4. Store the private key in the SecretString of an AWS Secrets Manager secret named
   `sugarsocietysc/dev/google-recaptcha` or `sugarsocietysc/prod/google-recaptcha`, formatted as JSON:
   `{ "secretKey": "<Google reCAPTCHA secret key>" }`. The API Contact Lambda reads the `secretKey`
   value; do not put the private key in GitHub variables or frontend configuration.
5. For local development, put `REACT_APP_RECAPTCHA_SITE_KEY` and `GOOGLE_RECAPTCHA_SECRET` in the
   root `.env.local` file. Use a test key pair or a site key registered for `localhost`. Restart the
   web and API dev servers after changing the file.

Contact requests are stored in the database, emailed to the two Sugar Society contact addresses, and
purged from the database after 365 days by the existing daily contact-retention schedule. The email
sender uses the environment's SES-verified `NEWSLETTER_FROM_EMAIL`.

## AWS OIDC and CDK bootstrap

Before the first workflow run, an AWS administrator must:

1. Add GitHub's OIDC identity provider (`token.actions.githubusercontent.com`) to the target AWS account
   if it is not already present.
2. Create the deploy IAM role ARN configured as `AWS_DEPLOY_ROLE_ARN`. Its trust policy must restrict
   `token.actions.githubusercontent.com:aud` to `sts.amazonaws.com` and the `sub` claim to this
   repository and the corresponding GitHub Environment (`repo:CteNerd/sugarsocietysc:environment:dev`
   or `repo:CteNerd/sugarsocietysc:environment:prod`), rather than allowing arbitrary repositories or
   branches.
3. Grant the role permission to assume the environment's CDK bootstrap deployment/file-publishing
   roles, and permission to read the named CloudFormation outputs, publish to the WebStack bucket,
   create and read invalidations on its CloudFront distribution, invoke the migration Lambda, and query its AWS account
   identity. Lean-rollout preflights also require `cloudformation:ListStackResources` on the selected
   API stack and `lambda:GetFunctionConfiguration` on its functions. The CloudFormation execution
   role must support EventBridge Scheduler schedule groups and the scoped Scheduler execution role.
   CDK bootstrap roles must trust this deploy role. Keep the production role/environment
   separately protected. The CDK CloudFormation execution policy also needs scoped service permissions
   for resources in these stacks (including SQS, Lambda, SES `SendEmail`, WAF, CloudWatch, Cognito,
   Aurora, S3, and CloudFront), plus full lifecycle permissions — not just `sns:Publish` — for the
   environment's alarm topic (`arn:aws:sns:<region>:<account>:sugarsocietysc-<env>-alarms`):
   `sns:CreateTopic`, `sns:SetTopicAttributes`, `sns:GetTopicAttributes`, `sns:TagResource`,
   `sns:Subscribe`, `sns:Unsubscribe`, `sns:ListSubscriptionsByTopic`, `sns:Publish`, and
   `sns:DeleteTopic` — otherwise CDK fails to create/update the topic and its email subscription on
   deploy.
4. Bootstrap each account/region once with the repository's CDK version and approved CloudFormation
   execution policy. Review the policy and planned stack changes before the first deployment.
5. Confirm the imported ACM certificate is issued in `us-east-1`, covers the environment's configured
   web domain, and is valid. DNS remains externally managed.

### CloudFront invalidation waiter permission

The deployment role needs both `cloudfront:CreateInvalidation` and `cloudfront:GetInvalidation`
on the environment's distribution ARN (`arn:aws:cloudfront::<account>:distribution/<distribution-id>`).
The AWS CLI `invalidation-completed` waiter calls `GetInvalidation`; create permission alone is
insufficient. These permissions belong to the GitHub deployment role, not only the CDK execution role.

For an existing role that already creates invalidations, add this scoped read statement while
preserving its other permissions:

```json
{
  "Effect": "Allow",
  "Action": "cloudfront:GetInvalidation",
  "Resource": "arn:aws:cloudfront::<account>:distribution/<distribution-id>"
}
```

Resolve `WebDistributionId` from the matching Web stack and verify each role can read its own
distribution, not the other environment's. Deployment roles are provisioned outside these CDK stacks;
merging workflow changes does not update their IAM policies.

If staging fails at `Invalidate CloudFront cache` with `AccessDenied`, assets and migrations may
already be published but deployed browser tests have not run. Fix the role permission; do not remove
the waiter or bypass staging tests. Rerunning the deployment is a separate operator action and will
repeat deployment/publication before testing. Production remains gated on staging success and approval.

CloudWatch alarms (API 5xxs, inventory-hold-expiry errors, guest-order and contact-submission purges, newsletter worker
errors, and the newsletter DLQ) publish to a per-environment SNS topic
(`sugarsocietysc-<env>-alarms`), which emails `environments.<env>.alertEmail` from `cdk.json`. AWS
sends a confirmation email to that address on first deploy — someone must click it before
notifications start flowing.

The managed WAF rules are attached to the CloudFront website distribution only; AWS WAFv2 cannot attach
directly to an HTTP API (API Gateway v2). Instead, the HTTP API's default stage has an explicit
per-environment throttle (50 req/s steady-state, burst 100) to cap abuse/runaway traffic beyond the
account-wide default. This is rate-limiting only — it does not provide managed rule groups (SQLi, XSS,
bad-bot signatures, etc.) the way the website's WAF does. If/when the API is exposed to more
general-purpose automated callers (for example an MCP-style integration), revisit putting a CloudFront
distribution (with its own WAF Web ACL) in front of the HTTP API instead of calling its `execute-api`
endpoint directly — that change affects the public API URL and requires re-registering the Stripe
webhook endpoint.

### API default stage logical IDs

The deployed API stacks have different CloudFormation logical IDs for their `$default` stage:
dev uses `HttpApiDefaultStage3EEB07D6`, while prod uses `HttpApiDefaultStage439BF176` because it was
first deployed with a standalone `HttpStage`. `ApiStack` preserves the prod logical ID when
configuring the built-in default stage. Keep this override: removing it makes CloudFormation try
to create a second `$default` stage on the same API and fail early validation with "already exists".
Do not delete the existing stage to work around this error; preserving its logical ID updates it
in place and keeps the API URL and throttling settings unchanged.

The shared Node 22 release checks cover API/shared types and builds, API unit and PostgreSQL integration
tests, infrastructure types/assertions and dev/prod synth, and frontend tests plus a strict production
build. The frontend job also runs six desktop/mobile Playwright checks against that local production
build, so browser failures block the required PR Release gate. Main repeats the same checks before
deployment. A failed, skipped, or cancelled validation job fails the release gate and blocks deployment.
After validation, the deployment job synthesizes the selected environment once, validates settings,
assumes the role, checks rollout prerequisites, and deploys that exact cloud assembly. It requires
nonempty API/Cognito/Web outputs and a successful migration response, checks `/health` before frontend
publication, builds the frontend with deployed values, syncs assets, waits for CloudFront invalidation,
and runs health plus deployed API/browser smoke tests. HTTP smoke tests and job durations are bounded; production environment approval
is still required independently of CI success.

### Deployed-environment smoke tests

#### PR browser gate (no deployment)

Every PR runs the browser scenarios against a loopback-only server for the actual CRA production
build. The catalog GET is fulfilled with a controlled empty fixture; synthetic Cognito configuration
allows anonymous routes to initialize without contacting a real user pool. This checks rendering,
desktop/mobile navigation, deep-link serving, empty-catalog UI and login redirects, not backend or
authenticated behavior. No staging access or credentials are required. The same browser test source
is used after deployment with fixtures disabled and actual API requests.

```bash
CI=true \
REACT_APP_API_BASE_URL=http://127.0.0.1:4174 \
REACT_APP_COGNITO_USER_POOL_ID=us-east-1_browserfixture \
REACT_APP_COGNITO_CLIENT_ID=browser-fixture-client \
npm run build --workspace=@sugarsocietysc/web
npx playwright install chromium
npm run test:browser:pr
```

The PR test server is started and stopped by Playwright and refuses to reuse an existing server.
Reports and failure screenshots/traces are uploaded from the required frontend job for seven days.

#### Real deployed checks

Each environment deployment runs the smoke suite before it is considered successful.
The [Deployed smoke tests workflow](../.github/workflows/deployed-smoke.yml) can be dispatched
manually with `web_url` and `api_url` HTTPS origins to test
already deployed code without changing AWS resources. When newly adding a workflow on a PR branch,
GitHub will not offer its manual dispatch until it exists on the default branch. Before merge, run
the already registered **Release CI** workflow on the PR branch, select `run_deployed_smoke`, and
provide both origins; it runs the same smoke workflow after normal validation without deploying.
The local command below also works before merge. The smoke workflow uses no AWS credentials or test accounts.

```bash
npx playwright install chromium
SMOKE_WEB_URL=https://dev.sugarsocietysc.com \
SMOKE_API_URL=https://YOUR_API.execute-api.us-east-1.amazonaws.com \
npm run test:smoke
```

Both URLs are required and validated; there is no implicit production target. Ten checks cover:

- Actual database connectivity via `/health`, public event listing and a detail read when events exist,
  invalid identifier handling, and anonymous admin catalog rejection.
- Desktop and mobile Chromium: home rendering, navigation to the contact form, SPA deep links,
  anonymous admin-to-login redirect, and pre-sale rendering with the **expected real API**, not mocks.
- Empty catalogs are valid and reported, not seeded automatically. They do not prove menu or checkout
  readiness. Browser navigation waits for DOM readiness and asserts application content instead of
  waiting for unrelated external images to finish loading.

Tests make only read requests; browser writes are blocked and fail the suite. They do not log in,
create users/orders, reserve inventory, submit contact/newsletter forms, or trigger payment/webhook
or message delivery. Authenticated admin parity, Stripe test-mode checkout/refunds, Scheduler
delivery, privacy purges, alarm delivery and pause/resume behavior still need separately approved
fixtures and acceptance checks. Mobile coverage emulates a phone in Chromium, not real iOS/Safari.

The smoke job has a ten-minute timeout, the suite a five-minute deadline, and no automatic retries.
A failure makes the deployment workflow fail **after publication**; this is detection, not automatic
rollback. Inspect the uploaded HTML report, failure screenshots and traces (seven-day retention)
before deciding whether to fix forward or use the rollback procedure.

## Lean Data API rollout

The November 3 dev deployment of `abeb0f74` completed migrations and frontend publication. A read-only
assessment then found all 13 dev API stack Lambdas on Data API without VPC attachment, Aurora PostgreSQL
16.13 with its HTTP endpoint enabled at 0.5-2 ACU, polling enabled, and the dev NAT retained. Release
logs show the same day's merge (`d67c7566`) updating the production stacks. None of this certifies
checkout, scheduled expiration, pause/resume, or current live state.

The operating target is AWS-only hosting, one
persistent production environment, local `pg` development, and temporary staging. Keep PostgreSQL
repositories and SQL transactions; only the transport changes in AWS. All live changes below need
explicit operator approval.

### Validation before rollout

```bash
npm run lint
npm run test --workspace=@sugarsocietysc/api
npm run test:integration --workspace=@sugarsocietysc/api
npm run validate:lean --workspace=@sugarsocietysc/infra
npm run synth:dev --workspace=@sugarsocietysc/infra
npm run synth:prod --workspace=@sugarsocietysc/infra
CI=true npm run test --workspace=@sugarsocietysc/web -- --watchAll=false --runInBand
CI=true npm run build
```

The integration suite downloads a platform-specific PostgreSQL 16 executable during dependency
installation, binds only loopback on a temporary port, creates synthetic databases, and removes its
own temporary directory afterward. Normal `npm ci` runs the native package's symlink setup; if you
installed with `--ignore-scripts`, rebuild the installed `@embedded-postgres/<platform>` package.
It executes real SQL, migrations, locks, oversell/payment/expiry races, and rollback, but emulates
the Data API wire response. Migration clients and every pooled connection's close event are awaited
before server shutdown to avoid connection-termination races on Linux CI; `Pool.end()` alone can
return before sockets close. CI runs it without an AWS account or Docker.

### Approved deployment sequence

1. **Confirm recovery and alerts first.** Verify a usable production snapshot/PITR policy and test
   restoration in staging. Verify the production SNS alarm topic has an actual confirmed subscriber
   and delivers a test notification: the billing investigation found none despite a previously
   successful CloudFormation subscription. Source code is not proof of delivery.
2. **Deploy the transport without changing expiration or idle capacity.** Keep
   `inventoryExpiryMode: "polling"`, `auroraMinCapacity: 0.5`, and `natGateways: 1` in the selected
   CDK environment. Review the change set: enable the existing cluster's HTTP endpoint and remove
   Lambda VPC attachment, not replace the database. Cluster, subnet, security-group, API-stage logical
   IDs and legacy exports are preserved. AWS runtime uses `DATABASE_DRIVER=data-api`,
   `DB_CLUSTER_ARN`, `DB_SECRET_ARN`, and `DB_NAME`; Data API authorization remains scoped to the
   cluster and its managed secret. Existing DB host/port exports remain for staged rollback.
3. **Apply bundled migrations and test the real runtime.** The workflow invokes the migration
   Lambda after deploying. The Data API runner keeps the existing `pgmigrations` history, generates
   SQL through node-pg-migrate, executes statements sequentially in one transaction, and acquires a
   transaction-level advisory lock. Test health, catalog arrays/dates, auth/admin access, newsletter
   persistence, contact queue delivery, guest checkout, simultaneous final-stock checkout, Stripe
   test-mode success/duplicate/late webhook refunds, and privacy purges in temporary staging.
   Do not switch to live payments or certify transport compatibility from local tests alone.
4. **Enable scheduled expiry while retaining 0.5 ACU.** Change only `inventoryExpiryMode` to
   `"scheduled"` and review/synth/deploy with approval. The workflow performs a read-only prerequisite
   invocation of the *already deployed* migration Lambda with
   `{"checkInventoryExpiryReady":true}`; an old Lambda or missing table blocks this deployment.
   For manual CDK operations, perform that check yourself before deployment.
   Checkout atomically records a durable task with its reservation. Deterministic one-time Scheduler
   events release only the selected unpaid order; duplicate deliveries and paid orders do not
   release sold stock. Scheduling failures are logged and left for reconciliation, not retried as
   duplicate checkouts. Verify Scheduler creation/delivery, scoped pass-role trust, failure queues,
   alarms, premature/duplicate events, and payment/expiration races in AWS.
5. **Opt in to pause only after latency acceptance.** Set `auroraMinCapacity: 0`,
   keep scheduled mode, and set `auroraAutoPauseSeconds` (300-86400; default 300). The context parser
   rejects zero ACU with polling. Aurora PostgreSQL 16.13 is configured; verify the deployed engine
   and region still support zero ACU. Measure actual pause periods, cold API latency, resume
   rejections, checkout/webhook behavior, and queue redelivery after resume. Accept the measured UX
   and alarm behavior before production. Keep 0.5 ACU if cold latency is unacceptable.
6. **Remove NAT independently.** Only after every deployed Lambda has no VPC attachment and legacy
   private-subnet/security-group imports are no longer consumed, set that environment's
   `natGateways: 0`. The workflow checks every currently deployed API Lambda has no VPC and selects
   Data API before allowing this change. Review an explicitly approved Network-only change set/deployment; do not combine
   this with the first transport rollout. Existing subnet logical IDs/exports remain, while the NAT
   and its public IPv4 are removed. This is the first guaranteed idle-network saving.
7. **Retire permanent dev deliberately.** Export or preserve any wanted dev data/configuration,
   test rebuilding temporary staging, and approve its teardown separately. Dev removal policies
   may destroy its database; never use a blanket destroy as an unreviewed cost fix. Keep prod
   deletion protection, backups, privacy retention, secrets, queues and alarms. WAF removal is not
   part of this change.

### Timing, scaling and migration limits

- Scheduler has minute-level precision, not exact-second expiry. SQL timestamps remain authoritative:
  expired reservations stop reducing available stock even if an order's status cleanup lags.
- Hourly reconciliation wakes Aurora; daily privacy purges and normal traffic also prevent continuous
  sleep. Reconciliation processes up to 100 pending tasks per invocation and performs the legacy
  expiry sweep. During a scheduling/delivery outage, cleanup may lag by an hour or longer with a
  backlog; monitor failures and run an approved dispatcher invocation to drain/recover tasks.
- Accepted expiry Lambda failures and exhausted Scheduler delivery failures reach a 14-day failure
  queue with an alarm. The durable SQL task also enables reconciliation when no Lambda invocation
  was accepted. Queued contact/newsletter workloads and privacy retention remain unchanged.
- Data API reads use the writer, responses must stay within 1 MiB and 64 KiB per row, and each query
  needs an HTTP round trip. Add pagination for growing administrative datasets. Large reports,
  streaming/COPY, session-level settings, and read-replica routing require a separate execution path.
- Calls on one transaction are serialized. Transactions expire after three minutes of inactivity;
  migrations are also bounded by the 60-second migration Lambda timeout. Keep migration batches
  short. Nontransactional migrations and builders requiring a live `pg` session are rejected,
  rather than silently applied partially; approve a dedicated runner for those migrations.
- SDK retries are disabled for Data API. Only explicit `DatabaseResumingException` rejections retry,
  up to five waits totalling 15 seconds. Ambiguous network errors and commits are not blindly replayed.
  Application/Stripe idempotency and live latency checks remain essential.
- SQL stays parameterized with explicit UUID/array/timestamp casts. UUID-looking Cognito subjects and
  Stripe references remain text. Vendor-specific transport is confined to the database adapter;
  future domain endpoints retain PostgreSQL relationships and transactions.

### Rollback and cost confirmation

Before NAT removal, rollback can restore the previous VPC/`pg` runtime because subnet/secret/endpoint
exports are retained. Do not undo migration history or drop the outbox during runtime rollback.
If reverting after NAT removal, restore the Network NAT first before restoring any VPC-attached
Lambda. Disable pause by restoring minimum 0.5 ACU; restore polling only after pausing is disabled.
If scheduled processing fails, alert, invoke the expiry sweep/dispatcher with operator approval,
and confirm held stock, paid orders, late refunds and durable tasks reconcile.

After approved changes, compare tagged Cost Explorer service/usage charges and Aurora pause metrics
over representative idle and ordering periods. No savings are claimed by this PR. Keep the detailed
billing investigation locally as historical evidence, not a deployed-state record.

## Production NAT removal

`cdk.json` now sets production `natGateways: 0`. Nothing changes in AWS until the Network stack is
deployed. Every step below that writes to AWS needs explicit operator approval.

**Merging is not enough to keep this Network-only.** Merging deploys nothing, but the next `release`
run deploys all production stacks (`cdk deploy --all`), including this removal, with no change-set
pause. To review it on its own, run the change set below from the merged commit before starting
another release. Direct CLI deployments bypass the `aws-release` lock, so confirm no release or
preview run is active or pending.

### Evidence recorded 2027-01-01, refreshed 2027-01-02

Read-only checks (`sugar-society-readonly`, account `425061472162`, `us-east-1`), last run
2027-01-02 09:22 UTC, after the production release that finished at about 01:18 UTC:

- One live NAT, `nat-040009c50b8250872`, with public IP `3.88.88.95`
  (`eipalloc-0ea077cd73a82351f`). The only routes to it are the two private-egress `0.0.0.0/0` routes.
- All 13 production API Lambdas have no VPC attachment, use Data API, and have no extra versions or
  aliases. `nat-preflight.sh` passes with `NAT_COUNT=0`. No Lambda version in the region has a VPC
  attachment.
- Invoke permissions on the API Lambdas name only the production HTTP API (`cpapfynz10`) and the two
  schedule rules in the `Api` stack. The two queue mappings are enabled. EventBridge Scheduler listed
  no schedules.
- Neither private-egress subnet export, nor the legacy Lambda security-group export, has an importer.
  `Data` still imports the VPC and isolated subnets, which this change keeps.
- The VPC has no instances or VPC endpoints. Its interfaces are the NAT's, one RDS interface in an
  isolated subnet, and two unattached (`available`) interfaces left over from `CatalogFn`
  (`eni-06553936869bd1ab5`, `eni-0b40fddb6398fd6c9`). They send no traffic; leave them alone here.

Not verified, because the read-only role is denied the calls: NAT traffic metrics
(`cloudwatch:GetMetricStatistics`), deployed templates (`cloudformation:GetTemplate`), EventBridge
rule targets (`events:ListRules`), API integration targets (`apigateway:GET`), and VPC peering,
transit gateway and VPN listings. No route table points at any of those, and no
transit gateway interface exists in the VPC. The deployed Network logical IDs and types match the
template synthesized from `main` (28 of 28), but property values were not compared with AWS.

Offline synth before and after: production `Data`, `Auth`, `Web` and `Api` templates and all dev
templates are identical. Production `Network` removes the four resources listed below and updates
`CDKMetadata`.

### Change-set review

1. With an operator role (not the read-only profile), rerun the preflight on Linux or WSL. Under Git
   Bash on Windows, `CRLF` in AWS CLI output breaks its function-name loop.
   ```bash
   DEPLOY_ENV=prod NAT_COUNT=0 bash scripts/release/nat-preflight.sh
   ```
2. Record the baseline: run the smoke checks below and note the results.
3. Create the change set without executing it:
   ```bash
   (cd packages/infra && npx cdk deploy SugarSocietySc-prod-Network -c env=prod --exclusively \
     --method=prepare-change-set --change-set-name prod-remove-nat)
   aws cloudformation describe-change-set --stack-name SugarSocietySc-prod-Network \
     --change-set-name prod-remove-nat \
     --query 'Changes[].ResourceChange.[Action,LogicalResourceId,ResourceType,Replacement]' --output table
   ```
4. Expect exactly these removals:

   | Logical ID | Type |
   | --- | --- |
   | `VpcpublicSubnet1NATGatewayA036E8A6` | `AWS::EC2::NatGateway` |
   | `VpcpublicSubnet1EIP411541E6` | `AWS::EC2::EIP` |
   | `VpcprivateegressSubnet1DefaultRoute8024DE89` | `AWS::EC2::Route` |
   | `VpcprivateegressSubnet2DefaultRouteC804F6D0` | `AWS::EC2::Route` |

   The only other acceptable entry is `Modify` of `CDKMetadata` without replacement. Anything else
   (an add, a replacement, or a change to a VPC, subnet, route table or export) means stop and delete
   the change set.
5. After approval, execute it:
   ```bash
   aws cloudformation execute-change-set --stack-name SugarSocietySc-prod-Network \
     --change-set-name prod-remove-nat
   aws cloudformation wait stack-update-complete --stack-name SugarSocietySc-prod-Network
   ```
   CloudFormation deletes removed resources during cleanup, after the update has committed. A failed
   delete does not roll the stack back, so check the stack events for `DELETE_FAILED`.

### Smoke checks

Run before and after execution:

```bash
API_URL="$(aws cloudformation describe-stacks --stack-name SugarSocietySc-prod-Api \
  --query "Stacks[0].Outputs[?OutputKey=='HttpApiUrl'].OutputValue | [0]" --output text)"
SMOKE_WEB_URL=https://www.sugarsocietysc.com SMOKE_API_URL="$API_URL" npm run test:smoke
```

After execution, also confirm:

```bash
aws ec2 describe-nat-gateways --nat-gateway-ids nat-040009c50b8250872 --query 'NatGateways[0].State'
aws ec2 describe-addresses --filters Name=allocation-id,Values=eipalloc-0ea077cd73a82351f
aws ec2 describe-route-tables --filters Name=route.nat-gateway-id,Values=nat-040009c50b8250872
```

Expect `deleted`, no addresses and no route tables. Smoke tests are read-only and do not exercise
checkout, Stripe webhooks, contact or newsletter delivery. Watch the production alarms and Lambda
errors afterward, including the next scheduled expiry and purge runs.

### Rollback

- **Before execution:** delete the change set
  (`aws cloudformation delete-change-set --stack-name SugarSocietySc-prod-Network
  --change-set-name prod-remove-nat`) and revert the commit.
- **After execution:** revert the commit (`natGateways: 1` and the matching assertion in
  `release.test.js`) and merge the revert to `main`, otherwise the next release removes the NAT again.
  Then repeat the change-set procedure: expect the same four logical IDs as `Add`, plus possibly the
  `CDKMetadata` modification. Run the smoke checks.

The replacement NAT gets a new ID and public IP. `3.88.88.95` is released and should be treated as
unrecoverable, so first check that no external service allowlists it. Restore the NAT before
attaching any Lambda to the VPC again.

## Release-only staging

Staging is NAT-free (`natGateways: 0`), uses five-minute inventory polling and 0.5 minimum ACU.
Production uses the same three settings. Between releases, `Auth`, `Network` (free without a NAT) and `Web`
stay; `Api` and `Data` are deleted. `Web` keeps the hostname, certificate and distribution, so DNS is
set once. The site stays reachable between releases, but its API calls fail.

### Before the first run (each item needs its own approval)

1. Add to the **dev** deploy role, on `Resource: "*"`: `ec2:DescribeNatGateways` and
   `ec2:DescribeNetworkInterfaces`. It also needs `cloudformation:DescribeStacks` on the dev `Api` and
   `Data` stacks. The CDK execution role needs delete permissions for everything in those two stacks.
   These roles are managed outside this repository; a missing permission blocks the run.
2. Confirm the secrets `sugarsocietysc/dev/stripe` (test keys only) and
   `sugarsocietysc/dev/google-recaptcha` exist.
3. Remove any `dev` CNAME in Squarespace left from an earlier distribution. CloudFront can reject a
   new distribution while the record points elsewhere.
4. Run a `preview` from `main`. The preflight allows a NAT-free bootstrap only when the dev `Api` stack
   is positively absent and no staging NAT or staging Lambda network interface exists.
5. After `Web` is created, add the `dev` CNAME to its `WebDistributionDomain` output. The smoke tests
   fail until DNS resolves; run the `preview` again.

### Release sequence

1. Merge to `main`. Release CI runs; nothing deploys.
2. Start the release for that exact commit:
   `gh workflow run deploy-aws.yml --ref main -f mode=release -f commit_sha=<full SHA>`
3. The run validates the request, runs CI, deploys staging, applies migrations, publishes the site and
   runs the smoke tests. It then waits for production approval.
4. While it waits, configure and seed staging (below) and run the Stripe test-mode checks. Smoke tests
   pass on an empty catalog, so they do not prove checkout.
5. Approve or reject production. The job re-checks the verified SHA and that `main` has not moved.
6. Tear down staging.

### What to set up on each fresh staging database

- Seed sample events (an AWS write, needs approval): invoke the `SeedFn` function from the dev `Api`
  stack. Events are dated in the future, so checkout tests may need an order window moved to today.
- In Stripe **test mode**, change the webhook endpoint URL to `<HttpApiUrl>/webhooks/stripe`. The API
  URL changes on every rebuild.
- Sign in again with test users. Cognito accounts persist in `Auth`; database profiles and orders do not.
- Alarm email: a new SNS subscription is created each time and delivers only if confirmed.
- Images uploaded through admin stay in the staging bucket, but their database rows are gone.
- A fresh database does not test upgrading existing data. For a risky migration, first preview the
  current production commit, seed it, then release the new commit before tearing down.

### Teardown (after approval)

`gh workflow run teardown-staging.yml --ref main -f confirm='teardown SugarSocietySc-dev'`

The [teardown workflow](../.github/workflows/teardown-staging.yml) takes no environment input. It checks
the account, stack names and `Environment=dev` tag, then destroys `SugarSocietySc-dev-Api` followed by
`SugarSocietySc-dev-Data`, each with `--exclusively`. It shares the release lock, so it waits for an
active release, including one awaiting approval. The staging database and its data are **deleted with
no final snapshot**.

GitHub keeps only one pending run per group: starting a teardown while another run is already queued
cancels the queued one. A cancelled release never reaches production.

### Cautions

- A failed first deployment can leave `Api` in `ROLLBACK_COMPLETE`, which the preflight blocks. Teardown
  removes it. A stack stuck in `REVIEW_IN_PROGRESS` must be deleted by an operator.
- A `preview` of a branch cut before this change, or re-running an old push run, uses the old workflow
  and configuration and can recreate a staging NAT.

## DNS (Squarespace, not Route53)

This domain's real DNS is managed in Squarespace (migrated from Google Domains), not Route53 — CDK
never touches Route53 for it. After each environment's first successful deploy, read the
`WebDistributionDomain` CloudFormation output and create/update a CNAME in Squarespace's DNS panel:

| Record | Points to |
| --- | --- |
| `dev.sugarsocietysc.com` | dev `WebStack`'s `WebDistributionDomain` output |
| `www.sugarsocietysc.com` | prod `WebStack`'s `WebDistributionDomain` output |

## Switching Stripe to the live account (production)

1. In the Stripe Dashboard, switch to **Live mode** and copy the live publishable key
   (`pk_live_...`) and secret key (`sk_live_...`).
2. Update the `prod` GitHub Environment variable `STRIPE_PUBLISHABLE_KEY` to the live publishable key.
3. Create (or update) the `sugarsocietysc/prod/stripe` Secrets Manager secret with the live secret key
   and a placeholder webhook secret (the real one isn't known until step 5):
   ```bash
   aws secretsmanager create-secret \
     --name sugarsocietysc/prod/stripe \
     --description "Stripe live-mode credentials for Sugar Society SC prod (Pre-Sale deposits)" \
     --secret-string '{"secretKey":"sk_live_...","webhookSecret":"whsec_placeholder"}'
   ```
   (Run this yourself rather than pasting the live secret key into chat. Use `put-secret-value`
   instead of `create-secret` if the secret already exists.)
4. Run the `Deploy to AWS` workflow for `prod`. This deploys the API Gateway and gives you the live
   `HttpApiUrl` output (also visible in the workflow logs / CloudFormation console).
5. In the Stripe Dashboard (live mode) → Developers → Webhooks, add an endpoint at
   `<prod HttpApiUrl>/webhooks/stripe`, subscribe it to the events the app already handles in dev, and
   copy the generated signing secret (`whsec_...`).
6. Update the real webhook secret into the same Secrets Manager secret:
   ```bash
   aws secretsmanager put-secret-value \
     --secret-id sugarsocietysc/prod/stripe \
     --secret-string '{"secretKey":"sk_live_...","webhookSecret":"whsec_..."}'
   ```
   No redeploy is required — Lambdas read the secret at cold start, so new invocations pick it up
   automatically (existing warm instances pick it up after their next cold start).
7. Send a real test webhook event from the Stripe Dashboard and confirm it's processed (check
   CloudWatch logs for `WebhooksStripeFn`).

## Enabling Google sign-in for an environment

The dev and prod Google OAuth Client IDs are already configured as
`environments.<env>.googleOAuthClientId` in `packages/infra/cdk.json`. Before deploying, verify the
existing Google OAuth clients and complete these environment-specific checks:

1. In Google Cloud Console → APIs & Services → Credentials, confirm the authorized redirect URI
   includes the exact Cognito callback shown by the `GoogleRedirectUri` output from the environment's
   `Auth` stack (`https://<hosted-ui-domain>/oauth2/idpresponse`). The app callback
   (`https://<domainName>/auth/callback`) is configured on the Cognito app client, not as Google's
   provider callback.
2. Confirm the matching client secret is present in the `GoogleOAuthClientSecret` Secrets Manager
   secret (`sugarsocietysc/<env>/google-oauth-client-secret`). Its value must be a JSON object with a
   `clientSecret` key because `auth-stack.ts` reads it via `secretValueFromJson('clientSecret')`:
   ```bash
   aws secretsmanager put-secret-value \
     --secret-id sugarsocietysc/<env>/google-oauth-client-secret \
     --secret-string '{"clientSecret":"<google-client-secret>"}'
   ```
   Run that command yourself only if the secret needs to be populated or rotated; never paste the
   secret into source control or chat.
3. The dev and prod CDK contexts already include the `ADMIN_EMAILS` allowlist and
   `ADMIN_EMAIL_DOMAIN=sugarsocietysc.com`. Keep the list restricted to individually approved
   employees; the domain by itself does not grant admin access. The API promotes an account only when
   it is on the allowlist, has a verified email on the configured domain, and its Cognito token
   contains a Google federated identity. If Google supplies an `hd` claim, it must match the configured
   domain as well. Removing an address from the allowlist demotes it on the next profile lookup or
   auth sync and blocks admin requests immediately. Inactive users are never granted admin access.
   Existing-session reconciliation updates only identity/role fields, not contact details or
   newsletter preferences.
4. The Google identity provider must map `email_verified` to Google's `email_verified` attribute,
   in addition to email and names. `AuthStack` configures this explicitly. An absent mapping can
   allow successful Google login while leaving the user ineligible for admin access. Verify the
   mapping without exposing OAuth secrets:
   ```bash
   aws cognito-idp describe-identity-provider \
     --user-pool-id <environment-user-pool-id> \
     --provider-name Google \
     --query 'IdentityProvider.AttributeMapping'
   ```
5. Redeploy the environment only when the Cognito client/secret, attribute mapping, redirect registration, or allowlist
   configuration changes. Confirm an admin can sign in through the Google button and a non-allowlisted
   user cannot access admin API routes.

### Admin access parity smoke test

Perform these checks separately in dev and prod after an explicitly approved deployment; the
environments share eligibility policy, not user pools or database records.

1. Confirm both environments configure the same approved admin allowlist/domain and map
   `email_verified`. CDK synth checks infrastructure intent; inspect the deployed provider as well.
2. Log out and use **Sign in with Google** again for an allowlisted account. For an existing browser
   Google session, use a fresh session if necessary to complete a new provider login. Reloading an old
   ID token, or refreshing it without a new provider login, does not prove the mapped attribute has
   been populated.
3. Confirm `/auth-sync/me` reports an active admin profile, the navigation exposes every admin
   destination, and `/admin` loads. Verify section links work on mobile and desktop, including
   reloading `/admin#orders`. Check a protected admin API request succeeds.
4. Reload the page and confirm restored-session profile reconciliation preserves admin access and
   saved newsletter preferences. Log out and verify admin links disappear.
5. Sign in as a non-allowlisted customer and verify both the UI and protected admin API deny access.
   An allowlisted email/password identity must also remain ineligible; do not substitute email-only
   checks or manually promote a database record.
6. Check the storefront at narrow widths and on physical iPhone Safari: visible +/- controls,
   increment/decrement and stock limits, usable menu scrolling, no horizontal overflow, and
   accessible account/admin forms. Use Stripe test mode for any payment smoke test, never a
   production purchase as a layout check.

Profile verification failures show a retry action rather than a misleading access-denied state.
For an allowlisted identity that still fails eligibility, use sanitized API diagnostics for
verified-email/federation/domain claim presence; never log or share tokens, OAuth secrets, or PII.
Until the approved rollout and these real-login/device checks complete, live parity remains
unverified even when local tests and synth pass.

## First dev run and production cutover

Run Actions → Deploy to AWS → Run workflow → `preview` only after the environment variables, OIDC role,
CDK bootstrap, domain/certificate, Cognito redirects, SES-verified sender, and runtime Secrets Manager
secrets are ready.
Review workflow output and smoke-test sign-in, checkout/webhook, campaign delivery, and admin APIs.
Do not select `release` until production protection requires an approval and the production rollback/DNS
plan is ready. Production DNS changes must be made by an authorized operator; the workflow does not
modify external DNS.

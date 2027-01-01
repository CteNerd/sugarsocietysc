// Offline checks for the release path. AWS, GitHub and CDK are replaced by stubs on PATH.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
const SHA = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const OTHER_SHA = 'b'.repeat(40);

function run(script, { env = {}, stubs = {}, args = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-test-'));
  const log = path.join(dir, 'calls.log');
  fs.writeFileSync(log, '');
  for (const [name, body] of Object.entries(stubs)) {
    fs.writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\necho "${name} $*" >> "$CALL_LOG"\n${body}\n`, { mode: 0o755 });
  }
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH');
  const result = spawnSync('bash', [path.join('scripts/release', script).replace(/\\/g, '/'), ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...env, CALL_LOG: log.replace(/\\/g, '/'), [pathKey]: `${dir}${path.delimiter}${process.env[pathKey]}` },
  });
  const calls = fs.readFileSync(log, 'utf8');
  fs.rmSync(dir, { recursive: true, force: true });
  return { ok: result.status === 0, output: `${result.stdout}${result.stderr}`, calls };
}

// ---- NAT preflight -------------------------------------------------------------------------------

const absent = (name) =>
  `echo "An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id ${name} does not exist" >&2; exit 254`;
const denied = (operation) =>
  `echo "An error occurred (AccessDenied) when calling the ${operation} operation: not authorized" >&2; exit 254`;
const prodNat = '[{"id":"nat-prod","state":"available","tags":[{"Key":"aws:cloudformation:stack-name","Value":"SugarSocietySc-prod-Network"},{"Key":"Project","Value":"SugarSocietySC"},{"Key":"Environment","Value":"prod"}]}]';
const devNat = '[{"id":"nat-dev","state":"available","tags":[{"Key":"aws:cloudformation:stack-name","Value":"SugarSocietySc-dev-Network"}]}]';

function awsStub({ stack = absent('SugarSocietySc-dev-Api'), nats = prodNat, natCall, enis = '[]', functions = 'fn-a fn-b', lambda = '{"vpcId":"","driver":"data-api"}' } = {}) {
  return `case "$1 $2" in
  "cloudformation describe-stacks") ${stack} ;;
  "cloudformation list-stack-resources") echo '${functions}' ;;
  "ec2 describe-nat-gateways") ${natCall || `echo '${nats}'`} ;;
  "ec2 describe-network-interfaces") echo '${enis}' ;;
  "lambda get-function-configuration") echo '${lambda}' ;;
  *) echo "unexpected aws call: $*" >&2; exit 99 ;;
esac`;
}
const preflight = (options, env = {}) =>
  run('nat-preflight.sh', { env: { DEPLOY_ENV: 'dev', NAT_COUNT: '0', ...env }, stubs: { aws: awsStub(options) } });

test('preflight allows a clean staging bootstrap', () => {
  const result = preflight();
  assert.ok(result.ok, result.output);
  assert.match(result.output, /Clean NAT-free staging bootstrap/);
});

test('preflight ignores deleted staging NATs', () => {
  assert.ok(preflight({ nats: devNat.replace('available', 'deleted') }).ok);
});

for (const [name, options, env] of [
  ['an existing staging NAT', { nats: devNat }],
  ['a NAT it cannot attribute', { nats: '[{"id":"nat-x","state":"available","tags":null}]' }],
  ['access denied on the stack lookup', { stack: denied('DescribeStacks') }],
  ['access denied on the NAT inventory', { natCall: denied('DescribeNatGateways') }],
  ['an unreadable NAT inventory', { nats: 'None' }],
  ['a leftover staging Lambda interface', { enis: '["eni-1"]' }],
  ['a VPC-attached Lambda', { stack: 'echo UPDATE_COMPLETE', lambda: '{"vpcId":"vpc-1","driver":"data-api"}' }],
  ['a Lambda on the pg driver', { stack: 'echo UPDATE_COMPLETE', lambda: '{"vpcId":"","driver":"pg"}' }],
  ['an existing Api stack with no Lambdas', { stack: 'echo REVIEW_IN_PROGRESS', functions: 'None' }],
  ['bootstrapping production', { stack: absent('SugarSocietySc-prod-Api') }, { DEPLOY_ENV: 'prod' }],
]) {
  test(`preflight blocks ${name}`, () => {
    const result = preflight(options, env);
    assert.equal(result.ok, false, result.output);
    assert.doesNotMatch(result.output, /unexpected aws call|Clean NAT-free/);
  });
}

test('preflight passes an existing non-VPC Data API deployment', () => {
  const result = preflight({ stack: 'echo UPDATE_COMPLETE' });
  assert.ok(result.ok, result.output);
});

test('preflight makes no AWS calls while a NAT is configured', () => {
  const result = preflight({}, { NAT_COUNT: '1' });
  assert.ok(result.ok);
  assert.equal(result.calls, '');
});

// ---- Request, smoke and promotion gates -----------------------------------------------------------

const request = (env) => run('request-guard.sh', {
  env: { MODE: 'release', COMMIT_SHA: SHA, RELEASE_SHA: SHA, SOURCE_REF: 'refs/heads/main', ...env },
}).ok;

test('release requests must name the exact main commit', () => {
  assert.ok(request({}));
  assert.ok(request({ MODE: 'preview', COMMIT_SHA: '', SOURCE_REF: 'refs/heads/feature' }));
  assert.equal(request({ COMMIT_SHA: '' }), false);
  assert.equal(request({ COMMIT_SHA: SHA.slice(0, 8) }), false);
  assert.equal(request({ COMMIT_SHA: OTHER_SHA }), false);
  assert.equal(request({ SOURCE_REF: 'refs/heads/feature' }), false);
  assert.equal(request({ MODE: 'preview', COMMIT_SHA: OTHER_SHA }), false);
  assert.equal(request({ MODE: '' }), false);
});

function record(stats, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-test-'));
  const report = path.join(dir, 'smoke.json').replace(/\\/g, '/');
  const output = path.join(dir, 'output').replace(/\\/g, '/');
  if (stats) fs.writeFileSync(report, JSON.stringify({ stats }));
  fs.writeFileSync(output, '');
  const result = run('record-smoke.sh', { args: [report], env: { GITHUB_SHA: SHA, GITHUB_OUTPUT: output, ...env } });
  const recorded = fs.readFileSync(output, 'utf8');
  fs.rmSync(dir, { recursive: true, force: true });
  return { ...result, recorded };
}
const passed = { expected: 10, skipped: 0, unexpected: 0, flaky: 0 };

test('only a complete passing smoke run records the commit', () => {
  assert.equal(record(passed).recorded.trim(), `sha=${SHA}`);
  for (const stats of [null, { ...passed, expected: 0 }, { ...passed, skipped: 1 }, { ...passed, unexpected: 1 }, { ...passed, flaky: 1 }]) {
    const result = record(stats);
    assert.equal(result.ok, false, JSON.stringify(stats));
    assert.equal(result.recorded, '');
  }
  assert.equal(record(passed, { GITHUB_SHA: OTHER_SHA }).recorded, '');
});

const promote = (env, mainSha = SHA) => run('promotion-guard.sh', {
  env: { VERIFIED_SHA: SHA, RELEASE_SHA: SHA, SOURCE_REF: 'refs/heads/main', REPOSITORY: 'o/r', ...env },
  stubs: { gh: `echo ${mainSha}` },
}).ok;

test('promotion rejects missing, mismatched and stale commits', () => {
  assert.ok(promote({}));
  assert.equal(promote({ VERIFIED_SHA: '' }), false);
  assert.equal(promote({ VERIFIED_SHA: OTHER_SHA }), false);
  assert.equal(promote({}, OTHER_SHA), false);
  assert.equal(promote({ SOURCE_REF: 'refs/heads/feature' }), false);
});

// ---- Workflow wiring ------------------------------------------------------------------------------

const deploy = read('.github/workflows/deploy-aws.yml');
const environment = read('.github/workflows/deploy-environment.yml');
const teardownWorkflow = read('.github/workflows/teardown-staging.yml');

test('production job condition blocks anything but a verified release', () => {
  const condition = deploy.match(/\n {2}production:\n(?:.*\n)*? {4}if: \$\{\{ (.*) \}\}\n/)[1];
  assert.doesNotMatch(condition, /always\(|cancelled\(|failure\(/);
  const evaluate = new Function('inputs', 'github', 'needs', `return (${condition.replace(/==/g, '===')});`);
  const production = ({ mode = 'release', ref = 'refs/heads/main', result = 'success', verified = SHA } = {}) =>
    evaluate({ mode }, { ref, sha: SHA }, { staging: { result, outputs: { smoke_verified_sha: verified } } });
  assert.equal(production(), true);
  for (const blocked of [
    { result: 'failure' }, { result: 'skipped' }, { result: 'cancelled' },
    { verified: '' }, { verified: OTHER_SHA }, { mode: 'preview' }, { ref: 'refs/heads/feature' },
  ]) assert.equal(production(blocked), false, JSON.stringify(blocked));
});

test('only manual runs deploy, sharing one lock, with smoke results wired to production', () => {
  for (const workflow of [deploy, teardownWorkflow]) {
    const triggers = workflow.slice(workflow.indexOf('\non:\n'), workflow.indexOf('\npermissions:'));
    assert.doesNotMatch(triggers, /\n {2}(push|pull_request|schedule|workflow_run):/);
    assert.match(workflow, /\nconcurrency:\n {2}group: aws-release\n {2}cancel-in-progress: false\n/);
  }
  assert.match(deploy, /verified_sha: \$\{\{ needs\.staging\.outputs\.smoke_verified_sha \}\}/);
  assert.match(environment, /id: smoke\n/);
  assert.match(environment, /steps\.smoke\.outcome == 'success'/);
  assert.match(environment, /run: bash scripts\/release\/promotion-guard\.sh/);
  assert.doesNotMatch(environment, /continue-on-error/);
  assert.match(read('.github/workflows/ci.yml'), /push:\n {4}branches: \[main\]/);
});

test('staging is NAT-free with five-minute polling; production is unchanged', () => {
  const { dev, prod } = JSON.parse(read('packages/infra/cdk.json')).context.environments;
  assert.deepEqual([dev.natGateways, dev.inventoryExpiryMode, dev.auroraMinCapacity], [0, 'polling', 0.5]);
  assert.deepEqual([prod.natGateways, prod.inventoryExpiryMode, prod.auroraMinCapacity], [1, 'polling', 0.5]);
});

// ---- Teardown --------------------------------------------------------------------------------------

function teardown({ env = {}, args = [], account = '425061472162', status = 'UPDATE_COMPLETE', tag = 'dev' } = {}) {
  return run('teardown-staging.sh', {
    args,
    env: { GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/heads/main', CONFIRM: 'teardown SugarSocietySc-dev', AWS_ACCOUNT_ID: '425061472162', ...env },
    stubs: {
      aws: `if [[ "$1" == "sts" ]]; then echo ${account}; exit; fi
name="$4"
if grep -q "cdk destroy -c env=dev $name " "$CALL_LOG"; then ${absent('$name')}; fi
if [[ "$*" == *Tags* ]]; then echo ${tag}; else echo ${status}; fi`,
      npx: 'exit 0',
    },
  });
}
const destroyed = (result) => [...result.calls.matchAll(/npx cdk destroy -c env=(\S+) (\S+) --exclusively --force/g)].map((m) => `${m[1]}:${m[2]}`);

test('teardown deletes only staging Api, then Data', () => {
  const result = teardown();
  assert.ok(result.ok, result.output);
  assert.deepEqual(destroyed(result), ['dev:SugarSocietySc-dev-Api', 'dev:SugarSocietySc-dev-Data']);
});

test('teardown cannot be pointed at production or run unguarded', () => {
  for (const options of [
    { args: ['prod'] },
    { env: { CONFIRM: 'teardown SugarSocietySc-prod' } },
    { env: { GITHUB_ACTIONS: '' } },
    { env: { GITHUB_REF: 'refs/heads/feature' } },
    { env: { AWS_ACCOUNT_ID: '000000000000' } },
    { account: '000000000000' },
    { status: 'UPDATE_IN_PROGRESS' },
    { tag: 'prod' },
  ]) {
    const result = teardown(options);
    assert.equal(result.ok, false, JSON.stringify(options));
    assert.deepEqual(destroyed(result), []);
  }
  // A DEPLOY_ENV leaked from another step must not change the target.
  assert.ok(destroyed(teardown({ env: { DEPLOY_ENV: 'prod', TARGET_ENV: 'prod' } })).every((d) => d.startsWith('dev:')));
  assert.doesNotMatch(read('scripts/release/teardown-staging.sh'), /prod/i);
});

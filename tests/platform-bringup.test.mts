import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const dir = mkdtempSync(path.join(tmpdir(), 'bringup-'));
mkdirSync(path.join(dir, 'keys'));
writeFileSync(path.join(dir, 'keys/priv.pem'), 'PRIVATE'); writeFileSync(path.join(dir, 'keys/pub.pem'), 'PUBLIC');
const secrets = ['FAKE_TOKEN_9a1', 'FAKE_DB_9a2', 'FAKE_MIG_9a3', 'FAKE_AWS_9a4', 'FAKE_SESSION_9a5_padding_padding_padding', 'FAKE_COMPOSIO_9a6', 'FAKE_HOOK_9a7'];
const body = (prefix = 'trial-platform') => `APP_PREFIX=${prefix}
FLY_ORG_SLUG=trial-org
FLY_API_TOKEN=${secrets[0]}
PLATFORM_URL=https://trial-platform.fly.dev
GATEWAY_URL=https://trial-gateway.fly.dev
DATABASE_URL=postgres://u:${secrets[1]}@h/db
MIGRATION_DATABASE_URL=postgres://o:${secrets[2]}@h/db
AWS_REGION=us-east-1
TENANT_KMS_KEY_ID=arn:aws:kms:us-east-1:1:key/fake
AWS_ACCESS_KEY_ID=AKIAFAKE
AWS_SECRET_ACCESS_KEY=${secrets[3]}
BACKUP_BUCKET=bucket
SESSION_SECRET=${secrets[4]}
COMPOSIO_API_KEY=${secrets[5]}
COMPOSIO_WEBHOOK_SECRET=${secrets[6]}
PLATFORM_PRIVATE_KEY_FILE=${dir}/keys/priv.pem
PLATFORM_PUBLIC_KEY_FILE=${dir}/keys/pub.pem
PLATFORM_TENANT_LIMIT=10
TENANT_METERING=1
`;
const make = (name: string, mode: number, text: string) => { const f = path.join(dir, name); writeFileSync(f, text); chmodSync(f, mode); return f; };
const run = (args: string[]) => spawnSync('bash', [path.join(root, 'infra/platform/bringup.sh'), ...args], { encoding: 'utf8', env: { ...process.env, PATH: process.env.PATH } });

test('dry run prints ordered flyctl commands and no secret value', () => {
  const r = run(['--env', make('ok.env', 0o600, body())]);
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout + r.stderr;
  for (const s of secrets) assert.equal(out.includes(s), false, 'secret leaked');
  const order = ['Step 1', 'Step 2', 'Step 3', 'Step 4', 'Step 5', 'Step 7', 'Step 9', 'Step 10'].map(s => out.indexOf(s));
  assert.deepEqual([...order].sort((a, b) => a - b), order); assert.ok(order.every(i => i >= 0));
  assert.match(out, /flyctl apps create trial-platform-platform --org trial-org/);
  assert.match(out, /--ha=false/); assert.match(out, /secrets import --stage/); assert.match(out, /secrets unset/);
  assert.doesNotMatch(out, /\+ flyctl [^\n]*-a swarm-team\b/);
});
test('refuses a world readable env file, the production prefix and a repo-local file', () => {
  assert.match(run(['--env', make('open.env', 0o644, body())]).stderr, /0600/);
  assert.match(run(['--env', make('prod.env', 0o600, body('swarm-team'))]).stderr, /production/);
  const inRepo = path.join(root, 'bringup-test.env'); writeFileSync(inRepo, body()); chmodSync(inRepo, 0o600);
  try { assert.match(run(['--env', inRepo]).stderr, /outside the git checkout/); } finally { spawnSync('rm', ['-f', inRepo]); }
});
test('scripts are valid bash', () => {
  for (const f of ['bringup.sh', 'smoke.sh']) assert.equal(spawnSync('bash', ['-n', path.join(root, 'infra/platform', f)]).status, 0);
});
// Fake tools on PATH only. Nothing here reaches Fly or the network.
const fakeBin = (name: string, files: Record<string, string>) => {
  const bin = path.join(dir, name); mkdirSync(bin);
  for (const [tool, script] of Object.entries(files)) { writeFileSync(path.join(bin, tool), `#!/usr/bin/env bash\n${script}\n`); chmodSync(path.join(bin, tool), 0o755); }
  return bin;
};
test('dry run of the unfilled example env file reaches every step', () => {
  const r = run(['--env', make('example.env', 0o600, readFileSync(path.join(root, 'infra/platform/bringup.env.example'), 'utf8'))]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const step of ['Step 3', 'Step 5', 'Step 10', 'Done (dry run)']) assert.ok(r.stdout.includes(step), step);
});
test('apply mode stops at the first failing flyctl command', () => {
  const log = path.join(dir, 'flyctl.log');
  const bin = fakeBin('failing-bin', { flyctl: `echo "$*" >> '${log}'; case "$1 $2" in "apps list") echo '[]';; "apps create") exit 3;; esac` });
  const r = spawnSync('bash', [path.join(root, 'infra/platform/bringup.sh'), '--env', make('apply.env', 0o600, body()), '--apply', '--yes', '--from', '2', '--to', '3'],
    { encoding: 'utf8', cwd: tmpdir(), env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /Command failed \(exit 3\)/);
  assert.doesNotMatch(r.stdout, /Done \(applied\)/);
  assert.doesNotMatch(readFileSync(log, 'utf8'), /secrets import/);
});
test('smoke requires exactly one platform machine and an exact tenant limit', () => {
  const pretty = (o: unknown) => JSON.stringify(o, null, 2).replace(/'/g, '');
  const bin = fakeBin('smoke-bin', {
    curl: `echo '{"ok":true,"role":"platform","platform":true,"state":"invite_needed"}'`,
    flyctl: `case "$1 $2" in
  "machines list") if [ "$MACHINES" = 2 ]; then echo '[{"id":"m1","config":{"id":"c1"}},{"id":"m2"}]'; else echo '[{"id":"m1","config":{"id":"c1"}}]'; fi;;
  "ssh console") echo '${pretty({ policy: { mode: 'invite' }, capacity: { current: 0, limit: 100 }, tenants: [] })}';;
esac` });
  const smoke = (machines: string, limit: string) => spawnSync('bash', [path.join(root, 'infra/platform/smoke.sh'), '--platform', 'https://p.example', '--gateway', 'https://g.example', '--app', 'trial-platform-platform', '--limit', limit],
    { encoding: 'utf8', env: { ...process.env, MACHINES: machines, PATH: `${bin}:${process.env.PATH}` } });
  const one = smoke('1', '100'); assert.equal(one.status, 0, one.stdout); assert.match(one.stdout, /ALL CHECKS PASSED/);
  const two = smoke('2', '100'); assert.equal(two.status, 1); assert.match(two.stdout, /FAIL {2}exactly one platform machine/);
  const prefix = smoke('1', '10'); assert.equal(prefix.status, 1); assert.match(prefix.stdout, /FAIL {2}tenant limit is 10/);
  assert.equal(spawnSync('bash', [path.join(root, 'infra/platform/smoke.sh'), '--platform', "https://p.example'; true", '--gateway', 'https://g.example']).status, 2);
});

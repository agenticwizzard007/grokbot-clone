// Backup and restore for the staging app data (SQLite database on the Fly volume).
// Needs flyctl logged in or FLY_API_TOKEN set. Never prints database contents.
//
//   node scripts/staging-data.mjs backup  [--keep 7]
//   node scripts/staging-data.mjs list
//   node scripts/staging-data.mjs verify  --name swarm-YYYYMMDDTHHMMSSZ.db
//   node scripts/staging-data.mjs pull    --name <backup> [--out DIR]   (copies a backup to this computer)
//   node scripts/staging-data.mjs restore --name <backup> [--dry-run] --yes
//
// Backups live in /data/backups on the same volume, next to the daily Fly volume snapshots.
// Pull a copy off the volume before any risky change. Volume snapshots are the disaster
// recovery path if the whole volume is lost (see docs/staging-release.md).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = process.env.STAGING_APP || 'swarm-team-app';
const REMOTE_SCRIPT = '/tmp/staging-data-remote.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));

export function parseArgs(argv) {
  const [action, ...rest] = argv;
  const o = { action, name: '', keep: '', out: '.', dryRun: false, yes: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--name') o.name = rest[++i] || '';
    else if (a === '--keep') o.keep = rest[++i] || '';
    else if (a === '--out') o.out = rest[++i] || '.';
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--yes') o.yes = true;
    else throw new Error(`Unknown argument ${a}`);
  }
  if (!['backup', 'list', 'verify', 'pull', 'restore'].includes(action)) throw new Error('Action must be backup, list, verify, pull or restore');
  if (['verify', 'pull', 'restore'].includes(action) && !/^swarm-\d{8}T\d{6}Z\.db$/.test(o.name)) throw new Error('--name must be a backup file name such as swarm-20261203T040000Z.db (run list to see them)');
  if (action === 'restore' && !o.dryRun && !o.yes) throw new Error('restore replaces the live database; rerun with --dry-run to check, or --yes to proceed');
  return o;
}

export function remoteArgs(o) {
  const args = [o.action === 'pull' ? 'verify' : o.action];
  if (o.name) args.push('--name', o.name);
  if (o.keep) args.push('--keep', o.keep);
  if (o.dryRun) args.push('--dry-run');
  return args;
}

const fly = (args, opts = {}) => execFileSync('flyctl', args, { encoding: 'utf8', timeout: 240_000, ...opts });

function runRemote(args) {
  fly(['ssh', 'sftp', 'shell', '-a', APP], { input: `put ${path.join(here, 'staging-data-remote.mjs')} ${REMOTE_SCRIPT}\n`, stdio: ['pipe', 'pipe', 'inherit'] });
  const out = fly(['ssh', 'console', '-a', APP, '-C', `sh -c 'cd /app && node ${REMOTE_SCRIPT} ${args.join(' ')}'`], { stdio: ['ignore', 'pipe', 'inherit'] });
  const line = out.trim().split('\n').filter(l => l.startsWith('{') || l.startsWith('[')).pop();
  if (!line) throw new Error(`Unexpected remote output: ${out.slice(0, 300)}`);
  return JSON.parse(line);
}

async function health(url, tries, wait) {
  for (let i = 0; i < tries; i++) {
    try { if ((await fetch(url, { signal: AbortSignal.timeout(5000) })).ok) return true; } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, wait));
  }
  return false;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const result = runRemote(remoteArgs(o));
  if (o.action === 'pull') {
    fs.mkdirSync(o.out, { recursive: true });
    const dest = path.join(o.out, o.name);
    fly(['ssh', 'sftp', 'get', `/data/backups/${o.name}`, dest, '-a', APP]);
    result.pulledTo = dest;
  }
  if (o.action === 'restore' && result.restored) {
    const url = `https://${APP}.fly.dev/api/health`;
    if (!(await health(url, 18, 5000))) {
      const machines = JSON.parse(fly(['machines', 'list', '-a', APP, '--json']));
      for (const m of machines) fly(['machine', 'restart', m.id, '-a', APP]);
      result.restartedMachine = true;
      result.healthy = await health(url, 24, 5000);
    } else result.healthy = true;
  }
  console.log(JSON.stringify(result, null, 2));
  if (result.healthy === false) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exit(1); });
}

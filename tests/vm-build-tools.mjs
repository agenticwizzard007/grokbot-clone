// Run against a locally built VM image. No registry writes, credentials or real user data.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const image=process.argv[2];
if (!image) throw new Error('Usage: node tests/vm-build-tools.mjs <local-image-tag>');
const fixture=fileURLToPath(new URL('./fixtures/vm-native-addon',import.meta.url));
const result=spawnSync('docker',['run','--rm','--pull=never','--network=none','--user','agent',
  '--mount',`type=bind,source=${fixture},target=/fixture,readonly`,
  '--entrypoint','bash',image,'-lc',`
set -euo pipefail
[ "$(id -un)" = agent ]
make --version >/dev/null
g++ --version >/dev/null
pkg-config --version >/dev/null
git --version >/dev/null
if sudo -n true 2>/dev/null; then exit 1; fi
[ -z "$(find /var/lib/apt/lists -type f -print -quit)" ]
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
python3 -m venv "$work/venv"
"$work/venv/bin/python" -c 'import sys; assert sys.prefix != sys.base_prefix'
cp -R /fixture "$work/addon"
cd "$work/addon"
# NodeSource's nodejs package includes headers. Prove npm ci can build an addon without downloads.
npm_config_nodedir=/usr npm ci --offline
npm test
`],{stdio:'inherit',timeout:120000});
if(result.error) throw result.error;
assert.equal(result.status,0,'VM image must build a native addon and create a Python venv as agent');
console.log('VM build-tools smoke: passed (offline npm ci + C++ addon, Python venv, pkg-config, Git).');

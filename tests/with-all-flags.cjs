// Test-only preload: enable all feature flags, including fixture child processes.
// Explicit off/log controls always win. Never inherit provider credentials into fixtures.
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const {syncBuiltinESMExports} = require('node:module');
const source = fs.readFileSync(path.resolve(__dirname, '../server/src/lib/flags.ts'),'utf8').split('export const FLAGS = {')[1].split('} as const')[0];
const flags = Object.fromEntries([...source.matchAll(/^  ([a-z_]+): '(?:off|on|log)'/gm)].map(m=>['SWARM_FLAG_'+m[1].toUpperCase(),'on']));
for (const [k,v] of Object.entries(flags)) if (process.env[k] === undefined) process.env[k]=v;
const preload = '--require=' + __filename;
function envWithFlags(env) { const inherited = Object.fromEntries(Object.keys(flags).map(k => [k, process.env[k] ?? flags[k]])); const next = {...inherited,...(env||process.env)}; if (!(next.NODE_OPTIONS||'').includes(preload)) next.NODE_OPTIONS = ((next.NODE_OPTIONS||'')+' '+preload).trim(); return next; }
for (const key of ['spawn','spawnSync','execFile','execFileSync']) { const original=cp[key]; cp[key]=function(file,args,options,...rest) { if (Array.isArray(args)) return original.call(this,file,args,{...options,env:envWithFlags(options?.env)},...rest); return original.apply(this,arguments); }; }
syncBuiltinESMExports();

// Test-only preload: enable all feature flags, including fixture child processes.
// Explicit off/log controls always win. Never inherit provider credentials into fixtures.
const cp = require('node:child_process');
const {syncBuiltinESMExports} = require('node:module');
const inventory = require('../server/src/lib/flag-metadata.json');
// Stop kinds inherit the enabled parent; explicit per-kind controls must remain authoritative.
const flags = Object.fromEntries([...inventory.productFlags, inventory.boot].map(row => ['SWARM_FLAG_'+row.feature.toUpperCase(), 'on']));
for (const [k,v] of Object.entries(flags)) if (process.env[k] === undefined) process.env[k]=v;
const preload = '--require=' + __filename;
function envWithFlags(env) { const inherited = Object.fromEntries(Object.keys(flags).map(k => [k, process.env[k] ?? flags[k]])); const next = {...inherited,...(env||process.env)}; if (!(next.NODE_OPTIONS||'').includes(preload)) next.NODE_OPTIONS = ((next.NODE_OPTIONS||'')+' '+preload).trim(); return next; }
for (const key of ['spawn','spawnSync','execFile','execFileSync']) { const original=cp[key]; cp[key]=function(file,args,options,...rest) { if (Array.isArray(args)) return original.call(this,file,args,{...options,env:envWithFlags(options?.env)},...rest); return original.apply(this,arguments); }; }
syncBuiltinESMExports();

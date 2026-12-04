// Generates scan-exceptions.json entries for HIGH/CRITICAL findings that have NO upstream fix, from the
// Trivy reports of a release dry run (.context/tenant-release/reports/<image>.json).
// It never excepts a finding with a fix: if any report contains a fixable HIGH/CRITICAL finding it lists them
// and exits without writing. Every package must belong to a reviewed family below, so an unreviewed package
// fails instead of receiving a generic note. Desktop-only families are only accepted in the desktop images.
//
// Usage: node infra/tenant-host/generate-scan-exceptions.mjs [reportDir] [--write]
// Without --write it prints the counts and leaves scan-exceptions.json unchanged.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {IMAGES,readFindings,validateExceptions,evaluateScan} from './scan-gate.mjs';

// The owner decision these entries record. A renewal is a new reviewed decision: update these values and rerun.
export const DECISION={
  ref:'t210u',
  approvedBy:'agenticwizzard007',
  approved:'2026-12-04',
  expires:'2027-01-03',
  policySuffix:' Owner decision t210u (2026-12-04): reviewed 30-day exceptions approved for the no-fix HIGH/CRITICAL findings listed here.',
};
const CLOSING=`No upstream fix is available. Owner approved a reviewed 30-day exception (${DECISION.ref}).`;
const DESKTOP_IMAGES=['desktop','desktopBase'];
const IMAGE_LABELS={
  app:'app image (shared app, runner and MCP)',
  hostBase:'hostBase image (tenant host base)',
  host:'host image (assembled tenant host)',
  desktopBase:'desktopBase image (desktop base)',
  desktop:'desktop image (desktop with companion)',
};
export const FAMILIES=[
  {name:'util-linux',packages:['bsdutils','libblkid1','liblastlog2-2','libmount1','libsmartcols1','libuuid1','login','mount','util-linux'],
    note:'util-linux component: its CVEs concern mount helpers, nsenter cgroup joins and X-mount options. Tenant workloads run as nonroot UID 10001 with all capabilities dropped and no-new-privileges; the host mount path is checked by the nested-container containment gate.'},
  {name:'libacl1',packages:['libacl1'],
    note:'libacl1 is a dependency of base utilities; tenant workloads run as nonroot UID 10001 with all capabilities dropped.'},
  {name:'ncurses',packages:['libncursesw6','libtinfo6','ncurses-base','ncurses-bin'],
    note:'ncurses is a terminal library pulled in by base utilities; no Swarm service parses untrusted terminal data through it.'},
  {name:'python3.13',match:pkg=>/^(lib)?python3\.13(-[a-z]+)?$/.test(pkg),
    note:'Python is installed for runtime tooling; Swarm services are Node.js. Tenant workloads run as nonroot UID 10001 inside confined containers.'},
  {name:'sqlite',packages:['libsqlite3-0'],
    note:'SQLite FTS5/session CVEs need crafted databases or changesets; each tenant database lives on its own encrypted volume inside its own tenant VM.'},
  {name:'systemd',packages:['libsystemd0','libudev1'],
    note:'The finding is in systemd-homed home-record signature checks; systemd-homed is not run in the tenant images (only the shared library is present).'},
  {name:'expat',packages:['libexpat1'],
    note:'Expat XML parser denial-of-service findings; tenant workloads run as nonroot UID 10001 inside confined containers with memory limits.'},
  {name:'perl-base',packages:['perl-base'],
    note:'perl-base Archive-Tar denial of service needs a crafted tar header; tenant workloads run as nonroot UID 10001.'},
  {name:'libxml2',packages:['libxml2'],desktopOnly:true,
    note:'Desktop-only libxml2 pulled in by the desktop stack; the desktop runs in its own confined container with the desktop-only seccomp profile.'},
  {name:'desktop-x11',desktopOnly:true,
    packages:['libcups2t64','libcurl3t64-gnutls','libfontenc1','libtiff6','libx11-6','libx11-data','libx11-xcb1','libxi6','libxrender1','libxtst6','wget','xdg-utils','xserver-common','xvfb'],
    note:'Desktop-only X11/Xvfb/font/printing/curl/tiff/wget/xdg library pulled in by the desktop stack; the desktop runs in its own confined container with the desktop-only seccomp profile and browser sandbox enabled.'},
];
export const familyOf=pkg=>FAMILIES.find(f=>f.packages?f.packages.includes(pkg):f.match(pkg));
const RANK={HIGH:0,CRITICAL:1};

// reports: {image: trivyReport}. Returns {exceptions, fixable, unknown}.
export function buildExceptions(reports,decision=DECISION){
  const rows=new Map(),fixable=[],unknown=[];
  for(const image of IMAGES){
    if(!reports[image])throw Error(`Missing scan report for ${image}`);
    for(const f of readFindings(reports[image])){
      if(f.fixed){fixable.push({image,...f});continue;}
      const family=familyOf(f.package);
      if(!family||(family.desktopOnly&&!DESKTOP_IMAGES.includes(image))){unknown.push({image,...f,family:family?.name});continue;}
      const key=`${f.id}|${f.package}|${image}`,row=rows.get(key);
      if(row){row.installed.add(f.installed);if(RANK[f.severity]>RANK[row.severity])row.severity=f.severity;continue;}
      rows.set(key,{id:f.id,package:f.package,installed:new Set([f.installed]),image,severity:f.severity,family});
    }
  }
  const order=Object.fromEntries(IMAGES.map((image,i)=>[image,i]));
  const exceptions=[...rows.values()]
    .sort((a,b)=>order[a.image]-order[b.image]||a.package.localeCompare(b.package)||a.id.localeCompare(b.id,undefined,{numeric:true}))
    .map(r=>({id:r.id,package:r.package,installed:[...r.installed].sort().join(', '),image:r.image,severity:r.severity,
      reachability:`${IMAGE_LABELS[r.image]}: ${r.family.note} ${CLOSING}`,
      approvedBy:decision.approvedBy,approved:decision.approved,expires:decision.expires}));
  return {exceptions,fixable,unknown};
}
export function withPolicy(policy,decision=DECISION){
  return policy.includes(decision.policySuffix.trim())?policy:policy+decision.policySuffix;
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  const args=process.argv.slice(2),write=args.includes('--write');
  const reportDir=args.find(a=>!a.startsWith('--'))??'.context/tenant-release/reports';
  const target=new URL('./scan-exceptions.json',import.meta.url);
  try{
    const reports=Object.fromEntries(IMAGES.map(image=>[image,JSON.parse(fs.readFileSync(path.join(reportDir,`${image}.json`),'utf8'))]));
    const {exceptions,fixable,unknown}=buildExceptions(reports);
    for(const f of fixable)console.error(`FIXABLE ${f.image} ${f.severity} ${f.id} ${f.package} ${f.installed} -> ${f.fixed}`);
    for(const f of unknown)console.error(`UNREVIEWED ${f.image} ${f.severity} ${f.id} ${f.package} ${f.installed}${f.family?` (family ${f.family} is desktop-only)`:''}`);
    if(fixable.length||unknown.length)throw Error(`${fixable.length} fixable and ${unknown.length} unreviewed HIGH/CRITICAL findings; nothing written`);
    const doc={policy:withPolicy(JSON.parse(fs.readFileSync(target,'utf8')).policy),exceptions};
    validateExceptions(doc);
    const now=Date.parse(`${DECISION.approved}T00:00:00Z`);
    for(const image of IMAGES){
      const r=evaluateScan(reports[image],doc,now,image);
      console.log(`${image}: ${exceptions.filter(e=>e.image===image).length} exceptions; ${r.total} HIGH/CRITICAL, ${r.accepted.length} under exception, ${r.violations.length} blocking`);
    }
    console.log(`total exceptions: ${exceptions.length} (CRITICAL: ${exceptions.filter(e=>e.severity==='CRITICAL').map(e=>`${e.id} ${e.package} ${e.image}`).join('; ')||'none'})`);
    if(write)fs.writeFileSync(target,JSON.stringify(doc,null,2)+'\n');
    else console.log('Dry run: pass --write to update scan-exceptions.json');
  }catch(error){console.error(error.message);process.exitCode=1;}
}

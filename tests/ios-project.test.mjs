import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const project = fs.readFileSync('apple/Swarm.xcodeproj/project.pbxproj', 'utf8');
const spec = fs.readFileSync('apple/project.yml', 'utf8');
const objects = new Map([...project.matchAll(/^\t\t([A-F0-9]{24}) \/\* (.*?) \*\/ = \{(.*?)(?:^\t\t\};|\};$)/gms)].map(m => [m[1], { name: m[2], body: m[3] }]));
const ids = text => [...text.matchAll(/\b[A-F0-9]{24}\b/g)].map(m => m[0]);
function target(name) {
  const result = [...objects.values()].find(o => o.name === name && o.body.includes('isa = PBXNativeTarget;'));
  assert.ok(result, `Missing target ${name}`);
  return result.body;
}
const phases = body => ids(/buildPhases = \((.*?)\);/s.exec(body)?.[1] ?? '').map(id => objects.get(id));

test('generated project pins the spec package and links Sparkle only to the Mac target', () => {
  const packageSpec = /Sparkle:\s+url: (\S+)\s+exactVersion: (\S+)/.exec(spec);
  assert.ok(packageSpec);
  const reference = [...objects.values()].find(o => o.body.includes('isa = XCRemoteSwiftPackageReference;') && o.body.includes(packageSpec[1]));
  assert.ok(reference, 'Regenerate project.yml: Sparkle package reference is missing');
  assert.ok(reference.body.includes(`version = ${packageSpec[2]};`));
  assert.ok(reference.body.includes('kind = exactVersion;'));
  const mac = target('Swarm-macOS'), ios = target('Swarm-iOS');
  assert.ok(phases(mac).some(p => p?.body.includes('Sparkle in Frameworks')));
  assert.ok(!phases(ios).some(p => p?.body.includes('Sparkle in Frameworks')));
});

test('every shared Swift source is included in both generated app targets', () => {
  const swift = fs.readdirSync('apple/Swarm', { recursive: true }).filter(p => p.endsWith('.swift')).map(p => path.basename(p));
  for (const name of ['Swarm-iOS', 'Swarm-macOS']) {
    const sources = phases(target(name)).find(p => p?.body.includes('isa = PBXSourcesBuildPhase;'));
    assert.ok(sources);
    for (const file of swift) assert.ok(sources.body.includes(`${file} in Sources`), `Regenerate project.yml: ${file} missing from ${name}`);
  }
});

test('connection return sources and tests occur exactly once in their native targets', () => {
  for (const file of ['ConnectReturn.swift', 'ConnectReturnTests.swift']) {
    const references = [...objects.values()].filter(o => o.name === file && o.body.includes('isa = PBXFileReference;'));
    assert.equal(references.length, 1, `${file} must have one shared file reference`);
  }
  for (const name of ['Swarm-iOS', 'Swarm-macOS', 'Swarm-iOSTests', 'Swarm-macOSTests']) {
    const sources = phases(target(name)).find(p => p?.body.includes('isa = PBXSourcesBuildPhase;'));
    assert.ok(sources);
    const files = ids(sources.body).map(id => objects.get(id)?.name);
    assert.equal(files.filter(file => file === 'ConnectReturn.swift in Sources').length, 1, name);
    assert.equal(files.filter(file => file === 'ConnectReturnTests.swift in Sources').length, name.endsWith('Tests') ? 1 : 0, name);
  }
});

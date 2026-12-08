import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { citationHelpers } from './fixtures/citation-performance.mjs';
const baseline = '2f5f095c3e20d1317a5d1797bc386e53c1722dd7';
const revision = process.argv[2] ?? 'head';
const source = revision === 'base' ? execFileSync('git', ['show', `${baseline}:companion/cli-bridge.mjs`], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }) : undefined;
const h = citationHelpers(undefined, source);
const short = 'A normal search result about the weather, with no credentials or secrets.';
const json = JSON.stringify(Array.from({length:2000}, (_, i) => ({title:`Result ${i}`,url:'https://example.test/page',snippet:short})));
const observe = h.nativeSearchObserver('codex', () => {});
const sentence = 'An ordinary sentence with a source https://example.test/page. ';
const reply = JSON.stringify({text:sentence.repeat(Math.ceil(1_000_000 / sentence.length)).slice(0,1_000_000),tool_calls:[]});
for (const [name, input, iterations, run] of [
  ['short text',short,20000,text=>h.redactText(text)],
  ['search JSON',json,1,text=>h.redactText(text)],
  ['1M reply',reply,1,text=>observe.citeReply(text)],
]) {
  for (let i=0;i<5;i++) run(input);
  const times=[];
  for (let sample=0;sample<3;sample++) {
    const start=performance.now();
    for(let i=0;i<iterations;i++) run(input);
    times.push((performance.now()-start)/iterations);
  }
  console.log(JSON.stringify({revision,name,bytes:Buffer.byteLength(input),medianMs:+times.sort((a,b)=>a-b)[1].toFixed(6)}));
}

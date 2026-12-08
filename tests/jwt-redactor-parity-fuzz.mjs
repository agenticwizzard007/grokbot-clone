import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { citationHelpers } from './fixtures/citation-performance.mjs';
const baseline = '2f5f095c3e20d1317a5d1797bc386e53c1722dd7';
const source = execFileSync('git', ['show', `${baseline}:companion/cli-bridge.mjs`], {encoding:'utf8',maxBuffer:4*1024*1024});
const base=citationHelpers(undefined,source), head=citationHelpers();
let seed=0x486abc, cases=0, replies=0;
const random=n=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return(seed>>>0)%n;};
const pick=a=>a[random(a.length)];
const tokens=['eyJ','eyJ-','eyJ_','EYJ','eyj','EyJ','a','0','_','-','.','..',' ', '/', 'é','中','😀','\ud800','\udc00','\n'];
function check(text, full=false) {
  assert.equal(head.redactText(text),base.redactText(text),`case ${cases}: ${JSON.stringify(text)}`);
  if(full) for(const provider of ['codex','claude']) {
    const make=h=>{
      const events=[], observe=h.nativeSearchObserver(provider,event=>events.push(event));
      const results=[{url:'https://example.test/'+text,title:text}];
      if(provider==='codex') observe({type:'item.completed',item:{id:'jwt',type:'web_search',results}});
      else {
        observe({type:'assistant',message:{content:[{type:'tool_use',id:'jwt',name:'WebSearch',input:{query:'fixture'}}]}});
        observe({type:'user',message:{content:[{type:'tool_result',tool_use_id:'jwt',content:results}]}});
      }
      return {events,reply:observe.citeReply(JSON.stringify({text:'https://example.test/'+text,tool_calls:[]}))};
    };
    assert.deepEqual(make(head),make(base),`provider ${provider}, case ${cases}`);
    replies++;
  }
  cases++;
}
const jwt='eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
for(const prefix of ['', 'a','0','_','-','é','中','😀','\ud800']) for(const value of [jwt,jwt.toUpperCase(),jwt.replaceAll('.',''),jwt+'.extra','eyJ-'.repeat(64),jwt+'.'+jwt]) check(prefix+value,true);
for(let a=0;a<=12;a++) for(let b=0;b<=12;b++) for(let c=0;c<=12;c++) {
  for(const prefix of ['', '_', '-', 'é']) check(prefix+'eyJ'+'a'.repeat(a)+'.'+'b'.repeat(b)+'.'+'c'.repeat(c));
}
for(let i=0;i<200000;i++) {
  let text=Array.from({length:random(40)},()=>pick(tokens)).join('');
  if(i%2===0) text=pick(['','a','_','-','é','😀'])+'eyJ'+text+'.'+pick(tokens).repeat(random(20))+'.'+pick(tokens).repeat(random(20));
  if(i%7===0) text+=jwt;
  check(text,i%10===0);
}
console.log(JSON.stringify({baseline,cases,replies,failures:0}));

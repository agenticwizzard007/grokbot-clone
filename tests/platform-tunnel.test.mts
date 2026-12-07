import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { WebSocket } from 'ws';
import { TunnelBroker } from '../server/src/platform/tunnel.js';
import { FRAME_BYTES, SOCKET_BYTES, decodeFrame, relayClose } from '../server/src/runtime/tunnel-protocol.js';
import { TenantSessions } from '../server/src/platform/tenant-sessions.js';

const sessionKey = 'fixture-shared-platform-session-key-0123456789';
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const defer = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };

async function fixture(viewerPingMs?: number) {
  const sessions = new Map(['a','b'].map(id => [id, { tenant_id:id,hash:hash(id),generation:'1',created_at:new Date(),authenticated_at:new Date(),expires_at:new Date(Date.now()+60000) }]));
  const pairings = new Map<string, {tenant_id:string;scope:string;generation:string}>();
  const query = async(sql:string,args:any[]) => {
    if (sql.includes('companion_routes')) return {rows:pairings.get(args[0])?.scope===args[1]?[pairings.get(args[0])]:[],rowCount:pairings.has(args[0])?1:0};
    if (sql.includes('SELECT s.*')) {
      const row = [...sessions.values()].find(s=>s.hash===args[0]&&s.tenant_id===args[1]&&s.generation===args[2]&&s.expires_at.getTime()>Date.now());
      return {rows:row?[row]:[],rowCount:row?1:0};
    }
    return {rows:[],rowCount:1};
  };
  const directory = { session: async (raw:string) => sessions.get(raw),pool:{query},transaction:async(fn:any)=>fn({query}) };
  const identity = { verify:async(token:string)=>{if(!sessions.has(token))throw new Error('bad identity');return {tenant:token,generation:'1',machine:token};},sign:async(c:unknown)=>JSON.stringify(c) };
  const broker = new TunnelBroker(directory as any, identity as any, ['https://swarm.test'], sessionKey, viewerPingMs);
  broker.setDirectoryReady(true);
  const server = createServer(); broker.attach(server); server.listen(0, '127.0.0.1'); await once(server,'listening');
  const port = (server.address() as any).port;
  const clients:WebSocket[]=[];
  async function connect(tenant:string) {
    const ws=new WebSocket(`ws://127.0.0.1:${port}/internal/runtime/tunnel`,{headers:{authorization:`Bearer ${tenant}`},maxPayload:FRAME_BYTES});
    clients.push(ws);await once(ws,'open');return ws;
  }
  function forward(tenant='a',signal?:AbortSignal){return broker.forward(new Request('https://swarm.test/api/me',{headers:{cookie:`swarm_session=${tenant}`,'x-swarm-tenant':'b',authorization:'Bearer injected'},signal}),sessions.get(tenant));}
  return {broker,port,connect,forward,clients,pairings,sessions,directory,identity,close:async()=>{for(const w of clients)w.terminate();await new Promise<void>(r=>server.close(()=>r()));}};
}

test('tenant response failure before headers settles the HTTP request',async()=>{
  const f=await fixture();try{const ws=await f.connect('a');ws.on('message',b=>{const m=JSON.parse(b.toString());if(m.type==='request-end')ws.send(JSON.stringify({type:'end',id:m.id}));});
  const r=await f.forward();assert.equal(r.status,502);
  }finally{await f.close();}
});
test('tunnel strips supplied identity headers and respects response credits',async()=>{
  const f=await fixture();try{const ws=await f.connect('a');let credits=0;
    ws.on('message',b=>{const m=JSON.parse(b.toString());if(m.type==='request'){
      assert.equal(m.headers.authorization,undefined);assert.equal(m.headers['x-swarm-tenant'],undefined);
      const cookie=m.headers.cookie.slice('swarm_session='.length);
      assert.notEqual(cookie,'a');assert.equal(JSON.parse(m.authorization).session,hash(cookie));
      assert.equal(f.sessions.has(cookie),false);
      assert.equal(JSON.parse(m.authorization).sub,'a');ws.send(JSON.stringify({type:'head',id:m.id,status:200}));
    }else if(m.type==='credit'){
      credits++;ws.send(JSON.stringify({type:'chunk',id:m.id,data:Buffer.from(`chunk${credits}`).toString('base64')}));
      if(credits===3)ws.send(JSON.stringify({type:'end',id:m.id}));
    }});
    const r=await f.forward();assert.equal(await r.text(),'chunk1chunk2chunk3');assert.equal(credits,3);
    assert.equal(r.headers.get('content-security-policy'),"sandbox; default-src 'none'; frame-ancestors 'none'");
  }finally{await f.close();}
});
test('foreign runtime cannot answer another tenant request and revocation closes it',async()=>{
  const f=await fixture();try{const a=await f.connect('a'),b=await f.connect('b');
    const got=once(a,'message');const result=f.forward();const [raw]=await got;const m=JSON.parse(raw.toString());
    b.send(JSON.stringify({type:'head',id:m.id,status:200}));b.send(JSON.stringify({type:'end',id:m.id}));
    f.broker.revoke('a',hash('a'));assert.equal((await result).status,502);
  }finally{await f.close();}
});
test('viewer relays maximum-size frames within the encoded tunnel frame limit',async()=>{
  const f=await fixture();try{const a=await f.connect('a');
    const incoming=once(a,'message');const viewer=new WebSocket(`ws://127.0.0.1:${f.port}/api/bots/bot_a/screen`,['binary'],{headers:{cookie:'swarm_session=a',origin:'https://swarm.test'}});f.clients.push(viewer);
    await once(viewer,'open');const [raw]=await incoming;const m=JSON.parse(raw.toString());
    const output=once(viewer,'message');const data=Buffer.alloc(SOCKET_BYTES,7);a.send(JSON.stringify({type:'socket-data',id:m.id,data:data.toString('base64'),binary:true}));
    const [received]=await output;assert.deepEqual(received,data);
  }finally{await f.close();}
});
test('frame decoder bounds allocation and rejects non-base64 input',()=>{
  assert.throws(()=>decodeFrame('A'.repeat(1024),1));assert.throws(()=>decodeFrame('!!!!',1024));
  assert.equal(decodeFrame(Buffer.alloc(SOCKET_BYTES).toString('base64'),SOCKET_BYTES).length,SOCKET_BYTES);
});

test('native pairing routes only by a registered owner and exact computer scope',async()=>{
  const f=await fixture();try{
    const a=await f.connect('a');const token='fixture-native-pairing',hash=createHash('sha256').update(token).digest('hex');
    f.pairings.set(hash,{tenant_id:'a',scope:'native-local',generation:'1'});
    const incoming=once(a,'message');const native=new WebSocket(`ws://127.0.0.1:${f.port}/api/companion/local`);f.clients.push(native);await once(native,'open');
    native.send(JSON.stringify({type:'hello',version:1,token}));const [raw]=await incoming;const m=JSON.parse(raw.toString());
    assert.equal(m.path,'/api/companion/local');assert.equal(JSON.parse(m.authorization).sub,'a');assert.equal(JSON.parse(m.authorization).pairing,hash);assert.equal(m.cookie,undefined);
    const wrong=new WebSocket(`ws://127.0.0.1:${f.port}/api/cli-bridge`);f.clients.push(wrong);await once(wrong,'open');const closed=once(wrong,'close');wrong.send(JSON.stringify({type:'hello',version:1,token}));assert.equal((await closed)[0],4401);
    const revoked=once(native,'close');f.broker.revokeCompanions('a','native-local');assert.equal((await revoked)[0],4401);
  }finally{await f.close();}
});

test('delegated sessions are stable across platform replicas and separated by owner, generation and browser session',()=>{
  const first=new TenantSessions({} as any,sessionKey),second=new TenantSessions({} as any,sessionKey);
  assert.equal(first.token('a','1',hash('a')),second.token('a','1',hash('a')));
  const baseline=first.token('a','1',hash('a'));
  for(const [tenant,generation,session] of [['b','1',hash('a')],['a','2',hash('a')],['a','1',hash('b')]])assert.notEqual(first.token(tenant,generation,session),baseline);
  assert.throws(()=>new TenantSessions({} as any,''));
});

test('HTTP body waits recheck revocation even if no local notification was received',async()=>{
  const f=await fixture();try {
    const runtime=await f.connect('a'),frames:any[]=[];runtime.on('message',raw=>frames.push(JSON.parse(raw.toString())));
    let release!:()=>void;
    const body=new ReadableStream<Uint8Array>({start(c){release=()=>{c.enqueue(Buffer.from('{}'));c.close();};}});
    const result=f.broker.forward(new Request('https://swarm.test/api/settings',{method:'POST',body,duplex:'half'} as any),f.sessions.get('a'));
    f.sessions.delete('a');release();
    assert.equal((await result).status,502);assert.equal(frames.some(m=>m.type==='request'),false);
  } finally {await f.close();}
});

test('HTTP revocation cancels a pending body reader without waiting for client completion',async()=>{
  const f=await fixture();try {
    await f.connect('a');const cancelled=defer();
    const body=new ReadableStream<Uint8Array>({cancel(){cancelled.resolve();}});
    const result=f.broker.forward(new Request('https://swarm.test/api/settings',{method:'POST',body,duplex:'half'} as any),f.sessions.get('a'));
    f.broker.revoke('a',hash('a'));assert.equal((await result).status,502);await cancelled.promise;
  } finally {await f.close();}
});

for(const kind of ['http','viewer'] as const)for(const notify of [false,true])test(`${kind} rejects revocation during signing (${notify?'local notification':'directory only'})`,async()=>{
  const f=await fixture(),entered=defer(),release=defer();try {
    const runtime=await f.connect('a'),frames:any[]=[];runtime.on('message',raw=>frames.push(JSON.parse(raw.toString())));
    f.identity.sign=async claims=>{entered.resolve();await release.promise;return JSON.stringify(claims);};
    let result:Promise<Response>|undefined,closed:Promise<any[]>|undefined;
    if(kind==='http')result=f.forward();
    else {
      const viewer=new WebSocket(`ws://127.0.0.1:${f.port}/api/bots/bot_a/screen`,['binary'],{headers:{cookie:'swarm_session=a',origin:'https://swarm.test'}});
      f.clients.push(viewer);viewer.on('error',()=>{});closed=new Promise(resolve=>viewer.once('close',(...args)=>resolve(args)));
    }
    await entered.promise;f.sessions.delete('a');if(notify)f.broker.revoke('a',hash('a'));release.resolve();
    if(result)assert.equal((await result).status,502);else await closed;
    assert.equal(frames.some(m=>m.type==='request'||m.type==='socket'),false);
  } finally {release.resolve();await f.close();}
});

test('viewer uses only a delegated cookie; one-session revocation maps its hash and leaves other sessions open',async()=>{
  const f=await fixture();try {
    const runtime=await f.connect('a'),frames:any[]=[];runtime.on('message',raw=>frames.push(JSON.parse(raw.toString())));
    f.sessions.set('second',{...f.sessions.get('a')!,hash:hash('second')});
    async function viewer(raw:string) {
      const incoming=once(runtime,'message');
      const ws=new WebSocket(`ws://127.0.0.1:${f.port}/api/bots/bot_a/screen`,['binary'],{headers:{cookie:`swarm_session=${raw}`,origin:'https://swarm.test'}});
      f.clients.push(ws);await once(ws,'open');const [frame]=await incoming;
      return {ws,frame:JSON.parse(frame.toString())};
    }
    const a=await viewer('a'),b=await viewer('second'),derived=a.frame.cookie.slice('swarm_session='.length);
    assert.notEqual(derived,'a');assert.equal(JSON.parse(a.frame.authorization).session,hash(derived));
    assert.notEqual(a.frame.cookie,b.frame.cookie);assert.equal(await f.directory.session(derived),undefined);
    const closed=once(a.ws,'close');f.broker.revoke('a',hash('a'));assert.equal((await closed)[0],4401);
    assert.equal(b.ws.readyState,WebSocket.OPEN);
    assert.ok(frames.some(m=>m.type==='revoke'&&m.session===hash(derived)));
  } finally {await f.close();}
});

for(const notify of [false,true])test(`native pairing revocation during signing prevents relay (${notify?'local notification':'directory only'})`,async()=>{
  const f=await fixture(),entered=defer(),release=defer();try{
    const runtime=await f.connect('a'),frames:any[]=[];runtime.on('message',raw=>frames.push(JSON.parse(raw.toString())));
    const token='native-signing-race';f.pairings.set(hash(token),{tenant_id:'a',scope:'native-local',generation:'1'});
    f.identity.sign=async claims=>{entered.resolve();await release.promise;return JSON.stringify(claims);};
    const native=new WebSocket(`ws://127.0.0.1:${f.port}/api/companion/local`);f.clients.push(native);await once(native,'open');const closed=once(native,'close');
    native.send(JSON.stringify({type:'hello',version:1,token}));await entered.promise;
    f.pairings.delete(hash(token));if(notify)f.broker.revokeCompanions('a','native-local');release.resolve();
    assert.equal((await closed)[0],4401);assert.equal(frames.some(m=>m.type==='socket'),false);
  }finally{release.resolve();await f.close();}
});

// Verifier Major 10: the browser decides between "sign in again", "asleep" and "retry" from the
// close code, so the gateway forwards the runtime's code and keeps 4401 for real revocation only.
async function openViewer(f:Awaited<ReturnType<typeof fixture>>,runtime:WebSocket,options:{autoPong?:boolean}={}) {
  const incoming=once(runtime,'message');
  const ws=new WebSocket(`ws://127.0.0.1:${f.port}/api/bots/bot_a/screen`,['binary'],{headers:{cookie:'swarm_session=a',origin:'https://swarm.test'},...options});
  f.clients.push(ws);ws.on('error',()=>{});
  const closed=new Promise<[number,string]>(resolve=>ws.once('close',(code,reason)=>resolve([code,reason.toString()])));
  await once(ws,'open');const [frame]=await incoming;
  return {ws,closed,id:JSON.parse(frame.toString()).id as string};
}
for (const [sent,expected] of [
  [{code:4404,reason:'The computer is asleep.'},[4404,'The computer is asleep.']],
  [{code:4410,reason:"This Bot's browser is closed."},[4410,"This Bot's browser is closed."]],
  [{code:4401,reason:'Session expired or revoked'},[4401,'Session expired or revoked']],
  [{code:1013,reason:'Reconnecting to the computer.'},[1013,'Reconnecting to the computer.']],
  [{code:1006,reason:''},[1011,'The screen connection was interrupted.']],
  [{},[1011,'The screen connection was interrupted.']],
] as const) test(`viewer forwards the runtime close ${'code' in sent?sent.code:'without a code'} as ${expected[0]}`,async()=>{
  const f=await fixture();try{
    const runtime=await f.connect('a');const v=await openViewer(f,runtime);
    runtime.send(JSON.stringify({type:'end',id:v.id,...sent}));
    assert.deepEqual(await v.closed,expected);
  }finally{await f.close();}
});
test('a runtime restart or tenant-wide notice is retryable; only a session revocation says sign in again',async()=>{
  const f=await fixture();try{
    let runtime=await f.connect('a');let v=await openViewer(f,runtime);
    runtime.terminate();assert.equal((await v.closed)[0],1012,'tunnel loss is a service restart, not 4401');
    runtime=await f.connect('a');v=await openViewer(f,runtime);
    f.broker.revoke('a');assert.equal((await v.closed)[0],1012,'a host revision or suspend is not a sign-out');
    runtime=await f.connect('a');v=await openViewer(f,runtime);
    f.broker.setDirectoryReady(false);assert.equal((await v.closed)[0],1012,'a lost revocation feed is retryable');
    f.broker.setDirectoryReady(true);
    runtime=await f.connect('a');v=await openViewer(f,runtime);
    f.broker.revoke('a',hash('a'));assert.equal((await v.closed)[0],4401);
  }finally{await f.close();}
});
for (const autoPong of [true,false]) test(`gateway viewer keepalive ${autoPong?'keeps an idle screen open':'drops a half-open browser'}`,async()=>{
  const f=await fixture(30);try{
    const runtime=await f.connect('a');const frames:any[]=[];runtime.on('message',raw=>frames.push(JSON.parse(raw.toString())));
    const v=await openViewer(f,runtime,{autoPong});let pings=0;v.ws.on('ping',()=>pings++);
    if (autoPong) {
      await new Promise(resolve=>setTimeout(resolve,200));
      assert.equal(v.ws.readyState,WebSocket.OPEN);assert.ok(pings>=3,String(pings));
    } else {
      await v.closed;
      await new Promise(resolve=>setTimeout(resolve,20));
      assert.ok(frames.some(m=>m.type==='cancel'&&m.id===v.id),'the runtime side is released');
    }
  }finally{await f.close();}
});
test('an admitted computer companion reconnects after a runtime restart instead of seeing a rejected pairing',async()=>{
  const f=await fixture();try{
    let runtime=await f.connect('a');const token='fixture-native-pairing',pairing=createHash('sha256').update(token).digest('hex');
    f.pairings.set(pairing,{tenant_id:'a',scope:'native-local',generation:'1'});
    async function companion() {
      const incoming=once(runtime,'message');const ws=new WebSocket(`ws://127.0.0.1:${f.port}/api/companion/local`);f.clients.push(ws);await once(ws,'open');
      const closed=new Promise<number>(resolve=>ws.once('close',code=>resolve(code)));
      ws.send(JSON.stringify({type:'hello',version:1,token}));const [raw]=await incoming;
      return {closed,id:JSON.parse(raw.toString()).id as string};
    }
    let c=await companion();runtime.terminate();assert.equal(await c.closed,1012);
    runtime=await f.connect('a');c=await companion();runtime.send(JSON.stringify({type:'end',id:c.id,code:4409,reason:'replaced by a newer connection'}));assert.equal(await c.closed,4409);
    runtime=await f.connect('a');c=await companion();f.broker.revoke('a');assert.equal(await c.closed,1012);
  }finally{await f.close();}
});
test('relayed close codes are always sendable and reasons fit the frame',()=>{
  for (const code of [1000,1001,1011,1012,1013,3000,4401,4999]) assert.equal(relayClose(code,'x').code,code);
  for (const code of [1004,1005,1006,1015,999,2999,5000,1.5,'4401',null]) assert.equal(relayClose(code,'x').code,1011);
  const long=relayClose(4404,'é'.repeat(200));assert.ok(Buffer.byteLength(long.reason)<=123);
  assert.equal(relayClose(4404,{}).reason,'');
});

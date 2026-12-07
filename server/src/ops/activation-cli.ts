#!/usr/bin/env node
/** Run inside the serving machine. This CLI never opens SQLite or imports app runtime modules. */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import inventory from '../lib/flag-metadata.json' with {type:'json'};

export async function activationRequest(socketPath:string, input:unknown):Promise<any> {
  return new Promise((resolve,reject)=>{
    const req=http.request({socketPath,path:'/activation',method:'POST',headers:{'Content-Type':'application/json'},timeout:20_000},res=>{
      const chunks:Buffer[]=[];let size=0;
      res.on('data',chunk=>{size+=chunk.length;if(size>16*1024*1024){req.destroy(new Error('Operator response too large'));return;}chunks.push(chunk);});
      res.on('end',()=>{try {const data=JSON.parse(Buffer.concat(chunks).toString());if(res.statusCode!==200)reject(new Error(data.error??'Operator failed'));else resolve(data);}catch(error){reject(error);}});
      res.on('error',reject);
    });
    req.on('timeout',()=>req.destroy(new Error('Operator request timed out')));req.on('error',reject);req.end(JSON.stringify(input));
  });
}
async function main() {
  const {values,positionals}=parseArgs({allowPositionals:true,options:{
    socket:{type:'string'},accounts:{type:'string'},changes:{type:'string'},reason:{type:'string'},output:{type:'string'},plan:{type:'string'},id:{type:'string'},manifest:{type:'string'},expected:{type:'string'},receipts:{type:'string'},targets:{type:'string'},
  }});
  const command=positionals[0];
  if(positionals.length!==1 || !['inspect','plan','apply','verify','revert'].includes(command)) throw new Error('Usage: activation-cli.js inspect|plan|apply|verify|revert --socket /data/operator/activation.sock [--accounts id,id]');
  const socketPath=values.socket??process.env.SWARM_ACTIVATION_SOCKET;
  if(!socketPath || !path.isAbsolute(socketPath)) throw new Error('An absolute --socket path or SWARM_ACTIVATION_SOCKET is required');
  const read=(file:string|undefined)=>{if(!file)throw new Error('Required private JSON file missing');return JSON.parse(fs.readFileSync(file,'utf8'));};
  const input:any={command};
  if(['inspect','plan','verify'].includes(command)) input.accounts=values.accounts?.split(',');
  if(command==='plan') {
    if(!values.output)throw new Error('plan requires --output for an immutable private file');
    if(fs.existsSync(values.output))throw new Error('Refusing to overwrite an existing plan');
    input.reason=values.reason;
    input.changes=values.changes ? read(values.changes) : Object.fromEntries([...inventory.productFlags,...inventory.stopGateKinds,inventory.boot].map(row=>[row.feature,'on']));
  }
  if(command==='apply')input.plan=read(values.plan);
  if(command==='revert'){input.id=values.id;input.reason=values.reason;}
  if(command==='verify')Object.assign(input,{manifest:values.manifest?read(values.manifest):inventory,expected:read(values.expected),receipts:read(values.receipts),requiredAccounts:read(values.targets)});
  const result=await activationRequest(socketPath,input);
  const serialized=JSON.stringify(result,null,2)+'\n';
  if(values.output){const fd=fs.openSync(values.output,'wx',command==='plan'?0o400:0o600);try{fs.writeFileSync(fd,serialized);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}process.stdout.write(JSON.stringify({command,output:values.output,id:result.id??null,ok:result.ok??null})+'\n');}
  else process.stdout.write(serialized);
  if(command==='verify'&&!result.ok)process.exitCode=1;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)main().catch(error=>{console.error(error instanceof Error?error.message:'Activation operator failed');process.exitCode=1;});

/** No TCP listener or public route. OS socket permissions authenticate the local operator. */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs/promises';
import path from 'node:path';
import { inspectActivation, planActivation, applyActivation, revertActivation, verifyActivation, initializeActivationLedger, setActivationRuntimeReady } from './activation.js';

export async function startActivationOperator(socketPath = process.env.SWARM_ACTIVATION_SOCKET) {
  if (!socketPath) return null;
  if (!path.isAbsolute(socketPath)) throw new Error('Activation socket path must be absolute');
  const dir = path.dirname(socketPath);
  await fs.mkdir(dir, {recursive:true,mode:0o700});
  const parent = await fs.lstat(dir);
  if (parent.isSymbolicLink() || !parent.isDirectory() || (parent.mode & 0o022) || parent.uid !== process.getuid?.()) throw new Error('Activation socket needs an operator-owned directory without group or public writes');
  try {
    const stat = await fs.lstat(socketPath);
    if (!stat.isSocket() || stat.uid !== process.getuid?.()) throw new Error('Unsafe activation socket path');
    const active = await new Promise<boolean>((resolve,reject) => {
      const probe = net.connect(socketPath); probe.once('connect',()=>{probe.destroy();resolve(true);});
      probe.once('error',(error:NodeJS.ErrnoException)=>{ if (error.code === 'ECONNREFUSED') resolve(false); else reject(error); });
    });
    if (active) throw new Error('An activation operator is already serving this socket');
    await fs.unlink(socketPath);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  initializeActivationLedger();
  setActivationRuntimeReady(process.env.SWARM_NO_SCHEDULER !== '1');
  const server = http.createServer(async (req,res) => {
    if (req.method !== 'POST' || req.url !== '/activation') {res.writeHead(404).end();return;}
    try {
      const chunks:Buffer[]=[]; let bytes=0;
      for await (const chunk of req) {bytes+=chunk.length; if (bytes>4*1024*1024) throw new Error('Operator request too large'); chunks.push(chunk);}
      const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      let result:unknown;
      switch(input.command) {
        case 'inspect': result=inspectActivation(input.accounts); break;
        case 'plan': result=planActivation(input); break;
        case 'apply': result=applyActivation(input.plan); break;
        case 'revert': result=revertActivation(input); break;
        case 'verify': result=verifyActivation(input); break;
        default: throw new Error('Unknown activation command');
      }
      res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(result));
    } catch (error) {
      // All request errors are local only. SQL/parser errors may contain request data, so don't echo them.
      const message = error instanceof Error && !(error instanceof SyntaxError) && !('code' in error) ? error.message : 'Invalid operator request';
      res.writeHead(400,{'Content-Type':'application/json'}).end(JSON.stringify({error:message}));
    }
  });
  server.requestTimeout=15_000;
  // Node creates the socket synchronously during listen. Restrictive umask closes the pre-chmod window.
  const mask=process.umask(0o077);
  try { await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(socketPath,resolve);}); }
  finally {process.umask(mask);}
  await fs.chmod(socketPath,0o600);
  server.unref();
  return server;
}

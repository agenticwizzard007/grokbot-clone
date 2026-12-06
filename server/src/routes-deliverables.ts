import { Hono } from 'hono';
import { z } from 'zod';
import { db } from './db.js';
import { sha256 } from './lib/ids.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { DeliverableError, getRoutineRun, listArtifacts, listDeliveries, listRoutineRuns,
  getArtifact, getDelivery, getDeliveryTarget, requestDelivery, retryDelivery, sendDelivery, prepareDeliveryAction, deliveryDestinationSchema, deliveryByKey, deliveryCommand, recordDeliveryCommand, reconcileDelivery, targetIdentity } from './deliverables/index.js';

import { imageInfo } from './deliverables/images.js';
import { flagMode } from './lib/flags.js';
import { listTestRunDrafts } from './routines/test-run.js';
import { artifactLibrary, collaborationArtifact, sharedArtifactContent, artifactMembers, setArtifactMember, artifactComments, addArtifactComment } from './deliverables/collaboration.js';

/** Owner-only delivery actions; artifact reads and discussions also honor explicit team access. */
export const deliverablesApi = new Hono<AuthVars>();
deliverablesApi.use('*', requireUser);
deliverablesApi.onError((e, c) => {
  if (e instanceof DeliverableError) return c.json({ error: e.message }, e.status);
  if (e instanceof z.ZodError || e instanceof SyntaxError) return c.json({ error: 'Invalid deliverable request.' }, 400);
  console.warn('[deliverables] operation failed', e.name);
  return c.json({ error: 'Deliverable operation failed.' }, 500);
});

deliverablesApi.get('/library', c => {
  const offset = z.coerce.number().int().min(0).max(100000).parse(c.req.query('offset') ?? 0);
  return c.json(artifactLibrary(c.get('user').id, offset, c.req.query('botId')));
});
deliverablesApi.get('/artifacts/:artifactId', c => {
  const userId = c.get('user').id, id = c.req.param('artifactId');
  return c.json({ artifact: collaborationArtifact(userId, id), members: artifactMembers(userId, id), comments: artifactComments(userId, id) });
});
deliverablesApi.get('/artifacts/:artifactId/delivery-history', c => {
  const userId = c.get('user').id, artifact = getArtifact(userId, c.req.param('artifactId'));
  return c.json({ artifacts: [{ ...artifact, deliveries: listDeliveries(userId, artifact.id) }] });
});
deliverablesApi.get('/artifacts/:artifactId/content', c => {
  const { artifact, content } = sharedArtifactContent(c.get('user').id, c.req.param('artifactId'));
  const isText = artifact.mimeType.startsWith('text/') || /\.(md|txt|csv|json|html|css|js|ts|tsx|jsx|py|xml|yaml|yml|sql)$/i.test(artifact.filename);
  return c.json({ text: isText && content.length <= 1024 * 1024 ? content.toString('utf8') : null }, 200, { 'Cache-Control': 'private, no-store' });
});
deliverablesApi.post('/artifacts/:artifactId/members', async c => {
  const body = z.object({ email: z.string().trim().email().max(254), role: z.enum(['viewer', 'commenter', 'remove']) }).strict().parse(await c.req.json());
  return c.json({ members: setArtifactMember(c.get('user').id, c.req.param('artifactId'), body.email, body.role) });
});
deliverablesApi.post('/artifacts/:artifactId/comments', async c => {
  const body = z.object({ body: z.string().trim().min(1).max(4000), requestId: z.string().uuid() }).strict().parse(await c.req.json());
  return c.json({ comments: addArtifactComment(c.get('user').id, c.req.param('artifactId'), body.body, body.requestId) });
});
deliverablesApi.get('/bots/:botId', (c) => {
  const userId = c.get('user').id;
  const artifacts = listArtifacts(userId, c.req.param('botId')).map((a) => ({ ...a, deliveries: listDeliveries(userId, a.id) }));
  return c.json({ artifacts });
});
deliverablesApi.get('/bots/:botId/runs', (c) => c.json({ runs: listRoutineRuns(c.get('user').id, c.req.param('botId'), c.req.query('routineId')) }));
deliverablesApi.get('/runs/:runId', (c) => {
  const userId = c.get('user').id, run = getRoutineRun(userId, c.req.param('runId'));
  return c.json({ run, artifacts: listArtifacts(userId, run.botId, run.id),
    ...(run.kind === 'test' && flagMode('routine_test_run', userId) === 'on' ? { testDrafts: listTestRunDrafts(userId, run.id) } : {}),
  });
});
deliverablesApi.get('/artifacts/:artifactId/download', (c) => {
  const { artifact, content } = sharedArtifactContent(c.get('user').id, c.req.param('artifactId'));
  const asciiName = artifact.filename.replace(/[^A-Za-z0-9._-]/g, '_');
  return c.body(content, 200, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(artifact.filename).replace(/['()*]/g, (s) => `%${s.charCodeAt(0).toString(16)}`)}`,
    'Content-Length': String(content.length),
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
});
/**
 * Inline preview of an agent's image output for the chat and the artifact library. The owner and
 * accounts the owner explicitly shared the artifact with (who may already download it) get the
 * image; another account or a guessed id gets 404, and no session gets 401. Only png, jpeg, webp,
 * gif and svg whose bytes match their type are served; everything else stays a download. SVG is
 * always served as image/svg+xml (also for rows stored as application/octet-stream) and the UI
 * shows it only through <img>, where scripts never run; the policy below also blocks scripts and
 * other loads when the URL is opened directly. Inline styles stay allowed so CSS animation in an
 * svg still plays. Every request is checked (no-cache), and the content hash lets the browser
 * reuse its copy after that check.
 */
deliverablesApi.get('/artifacts/:artifactId/preview', (c) => {
  const { artifact, content } = sharedArtifactContent(c.get('user').id, c.req.param('artifactId'));
  const image = imageInfo(content, artifact.filename, artifact.mimeType);
  if (!image) throw new DeliverableError('Not found.', 404);
  const asciiName = artifact.filename.replace(/[^A-Za-z0-9._-]/g, '_');
  const etag = `"${artifact.sha256}"`;
  const headers = {
    'Content-Type': image.mimeType,
    'Content-Disposition': `inline; filename="${asciiName}"`,
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-cache', ETag: etag,
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
  if (c.req.header('If-None-Match')?.split(',').some(tag => tag.trim() === etag)) return c.body(null, 304, headers);
  return c.body(content, 200, { ...headers, 'Content-Length': String(content.length) });
});
const channelSchema=z.enum(['library','imessage','sms','whatsapp']);
function requestKey(value:string|undefined,required=true) {
 if(!value && !required)return undefined;
 if(!value||value.length>200||/[^\x21-\x7e]/.test(value))throw new DeliverableError('A stable Idempotency-Key is required.');
 return value;
}
const fingerprint=(kind:string,id:string,body:unknown)=>sha256(JSON.stringify([kind,id,body]));
deliverablesApi.get('/deliveries/:deliveryId',c=>c.json({delivery:getDelivery(c.get('user').id,c.req.param('deliveryId'))}));
deliverablesApi.post('/artifacts/:artifactId/delivery-preview',async c=>{
 const {channel}=z.object({channel:channelSchema}).strict().parse(await c.req.json());
 const userId=c.get('user').id,artifact=getArtifact(userId,c.req.param('artifactId'));
 const prepared=await prepareDeliveryAction(userId,artifact.botId,'deliver_artifact',{artifact_id:artifact.id,channel});
 return c.json({destination:prepared.destination});
});
deliverablesApi.post('/deliveries/:deliveryId/retry-preview',async c=>{
 const userId=c.get('user').id,d=getDelivery(userId,c.req.param('deliveryId')),a=getArtifact(userId,d.artifactId);
 const prepared=await prepareDeliveryAction(userId,a.botId,'retry_delivery',{delivery_id:d.id});
 return c.json({destination:prepared.destination});
});
deliverablesApi.post('/artifacts/:artifactId/deliveries', async c => {
 const body=z.object({channel:channelSchema,destination:deliveryDestinationSchema.optional()}).strict().parse(await c.req.json());
 const userId=c.get('user').id,artifactId=c.req.param('artifactId'),key=requestKey(c.req.header('Idempotency-Key'),body.channel!=='library'||!!body.destination);
 const binding=fingerprint('deliver',artifactId,body);
 if(key){const prior=deliveryCommand(userId,key,binding);if(prior)return c.json({delivery:prior});}
 const a=getArtifact(userId,artifactId);
 // A prior accepted request wins over changed current connection metadata after response loss.
 const prior=key?deliveryByKey(userId,key):null;
 if(prior){
   if(prior.artifactId!==artifactId||prior.channel!==body.channel||body.destination&&targetIdentity(body.destination.target)!==targetIdentity(getDeliveryTarget(userId,prior.id)))throw new DeliverableError('Idempotency key already belongs to another delivery.',409);
   recordDeliveryCommand(userId,key!,binding,prior.id);return c.json({delivery:prior});
 }
 if(body.channel!=='library'&&!body.destination)throw new DeliverableError('Preview and confirm the report destination before sending.',409);
 const prepared=await prepareDeliveryAction(userId,a.botId,'deliver_artifact',{artifact_id:artifactId,...body});
 const delivery=await requestDelivery({userId,artifactId,channel:body.channel,idempotencyKey:key,approvedTarget:deliveryDestinationSchema.parse(prepared.destination).target});
 if(key)db.transaction(()=>{if(!deliveryCommand(userId,key,binding))recordDeliveryCommand(userId,key,binding,delivery.id);})();
 return c.json({delivery:await sendDelivery(userId,delivery.id)});
});
deliverablesApi.post('/deliveries/:deliveryId/retry', async c => {
 const body=z.object({destination:deliveryDestinationSchema,expectedAttemptId:z.string().min(1)}).strict().parse(await c.req.json());
 const key=requestKey(c.req.header('Idempotency-Key'))!,userId=c.get('user').id,id=c.req.param('deliveryId'),binding=fingerprint('retry',id,body);
 const prior=deliveryCommand(userId,key,binding);if(prior)return c.json({delivery:prior});
 const d=getDelivery(userId,id),a=getArtifact(userId,d.artifactId);
 await prepareDeliveryAction(userId,a.botId,'retry_delivery',{delivery_id:id,destination:body.destination});
 db.transaction(()=>{
  if(deliveryCommand(userId,key,binding))return;
  if(getDelivery(userId,id).attempts.at(-1)?.id!==body.expectedAttemptId)throw new DeliverableError('Latest delivery attempt changed.',409);
  retryDelivery(userId,id);recordDeliveryCommand(userId,key,binding,id);
 })();
 return c.json({delivery:await sendDelivery(userId,id)});
});
deliverablesApi.post('/deliveries/:deliveryId/reconcile', async c=>{
 const body=z.object({outcome:z.enum(['delivered','not_sent']),evidence:z.string().trim().min(1).max(4000),expectedAttemptId:z.string().min(1)}).strict().parse(await c.req.json());
 const key=requestKey(c.req.header('Idempotency-Key'))!,userId=c.get('user').id,id=c.req.param('deliveryId'),binding=fingerprint('reconcile',id,body);
 const delivery=db.transaction(()=>{
  const prior=deliveryCommand(userId,key,binding);if(prior)return prior;
  const result=reconcileDelivery(userId,id,body);recordDeliveryCommand(userId,key,binding,id);return result;
 })();
 return c.json({delivery});
});

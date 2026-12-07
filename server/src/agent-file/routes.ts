import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { requireUser, userFromCookieHeader, type AuthVars } from '../lib/auth.js';
import { AgentFileError, MAX_UPLOAD, parseAgentUpload } from './archive.js';
import { downloadExport, reviewExport } from './export-review.js';
import { ZodError } from 'zod';
import { importAgent, previewAgent } from './service.js';

export const agentFileApi = new Hono<AuthVars>();
for (const path of ['/bots/import', '/bots/:id/export', '/bots/:id/export/review']) agentFileApi.use(path, requireUser);
agentFileApi.onError((error, c) => {
  if (error instanceof AgentFileError) return c.json({ error: error.message }, error.status);
  if (error instanceof ZodError) return c.json({ error: 'The file does not match Swarm Agent File v1.' }, 400);
  return c.json({ error: 'Agent file operation failed.' }, 500);
});
/** Pre-export review: what the archive will contain and which fields were redacted. Never the redacted values. */
agentFileApi.get('/bots/:id/export/review', c => {
  const review = reviewExport(c.get('user').id, c.req.param('id'));
  c.header('Cache-Control', 'private, no-store');
  return c.json(review);
});
agentFileApi.get('/bots/:id/export', c => {
  const result = downloadExport(c.get('user').id, c.req.param('id'), c.req.query('review'));
  c.header('X-Swarm-Redactions', String(result.redacted));
  c.header('Content-Type', 'application/zip'); c.header('Cache-Control', 'private, no-store');
  c.header('Content-Disposition', `attachment; filename="${result.filename}"`);
  return c.body(new Uint8Array(result.bytes));
});
agentFileApi.post('/bots/import', bodyLimit({ maxSize: MAX_UPLOAD, onError: c => c.json({ error: 'Agent files must be 2 MB or smaller.' }, 413) }), async (c, next) => {
  const type = c.req.header('content-type') ?? '';
  if (!/^(?:application\/(?:json|zip|x-yaml)|text\/yaml|multipart\/form-data)(?:;|$)/i.test(type)) return c.json({ error: 'Upload a ZIP, JSON or YAML agent file.' }, 415);
  // Keep the existing setup-manifest API for older clients. Only that envelope falls through.
  if (type.includes('application/json')) {
    const json = await c.req.json().catch(() => null);
    if (!json || typeof json !== 'object' || Array.isArray(json)) return c.json({ error: 'Invalid JSON body' }, 400);
    if (Object.hasOwn(json, 'manifest') && !Object.hasOwn(json, 'format')) return next();
  }
  let bytes: Uint8Array;
  const expected = c.req.header('x-swarm-import-account');
  if (expected !== undefined && expected !== c.get('user').id) throw new AgentFileError('Your account changed. Select the agent file again.', 409);
  if (type.includes('multipart/form-data')) {
    let form: FormData;
    try { form = await c.req.raw.formData(); } catch { throw new AgentFileError('Invalid file upload.'); }
    const files = form.getAll('file');
    if (files.length !== 1 || !(files[0] instanceof File) || [...form.keys()].some(key => key !== 'file')) throw new AgentFileError('Upload one agent file.');
    bytes = new Uint8Array(await files[0].arrayBuffer());
  } else bytes = new Uint8Array(await c.req.arrayBuffer());
  const agent = parseAgentUpload(bytes), userId = c.get('user').id;
  if (userFromCookieHeader(c.req.header('cookie'))?.id !== userId) return c.json({ error: 'Your session changed. Select the file again.' }, 401);
  c.header('Cache-Control', 'private, no-store');
  if (c.req.query('preview') === '1') return c.json(previewAgent(userId, agent));
  return c.json(importAgent(userId, agent), 201);
});

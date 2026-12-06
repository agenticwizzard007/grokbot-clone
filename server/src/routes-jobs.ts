import { Hono } from 'hono';
import type { AuthVars } from './lib/auth.js';
import { jobNotifyOffEverywhere, receiveJobNote, TOKEN_REFUSED, verifyJobToken } from './computers/job-notify.js';

/**
 * S15 (MPR-07.2, flag job_notify): POST /api/jobs/notify { text, tell, seq } from swarm-notify inside a background job.
 * Authenticated by the job's own bearer token (SWARM_JOB_TOKEN), not a session, so it is mounted before the session
 * middleware. Answers 202 (accepted, or a seq already accepted), 401 (no live token), 413 (over 4,000 characters) or
 * 429 (60 notes this hour, body.error is copy B10.3), and 400 for a malformed body. With the flag off everywhere a
 * request without a live token falls through to the session middleware, exactly as before this route existed.
 */
export const jobsNotifyApi = new Hono<AuthVars>();

const MAX_BODY_BYTES = 64 * 1024;
const bearer = (header: string | undefined) => /^Bearer\s+(\S+)$/i.exec(header ?? '')?.[1];

jobsNotifyApi.post('/notify', async (c, next) => {
  const token = bearer(c.req.header('authorization'));
  if (jobNotifyOffEverywhere() && !verifyJobToken(token).ok) return next();
  c.header('Cache-Control', 'no-store');
  if (Number(c.req.header('content-length') ?? 0) > MAX_BODY_BYTES) return c.json({ error: 'A note can be at most 4,000 characters.' }, 413);
  if (!verifyJobToken(token).ok) return c.json({ error: TOKEN_REFUSED }, 401);
  const raw = await c.req.text();
  if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return c.json({ error: 'A note can be at most 4,000 characters.' }, 413);
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return c.json({ error: 'Send JSON: { "text": "...", "seq": 1 }.' }, 400); }
  const result = await receiveJobNote(token, body);
  return c.json(result.body, result.status);
});

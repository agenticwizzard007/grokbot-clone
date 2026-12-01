import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { AuthVars } from '../lib/auth.js';
import {
  DASHBOARD_GUIDE_LIMITS, dashboardGuideTurnSchema,
  type DashboardGuideStreamEvent,
} from '../ui-config/dashboard-guide.js';
import { createDashboardGuide, DashboardGuideError, guideErrorResponse, type DashboardGuide } from './dashboard-guide.js';

async function readJson(request: Request): Promise<unknown> {
  if (Number(request.headers.get('content-length')) > DASHBOARD_GUIDE_LIMITS.bodyBytes) {
    throw new DashboardGuideError('limit_exceeded', 'Dashboard turn requests must be 64 KB or smaller.', 413);
  }
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) {
    throw new DashboardGuideError('invalid_value', 'Send a JSON request.', 400);
  }
  const reader = request.body?.getReader(), chunks: Uint8Array[] = [];
  try {
    let bytes = 0;
    while (reader) {
      const item = await reader.read();
      if (item.done) break;
      bytes += item.value.byteLength;
      if (bytes > DASHBOARD_GUIDE_LIMITS.bodyBytes) {
        await reader.cancel();
        throw new DashboardGuideError('limit_exceeded', 'Dashboard turn requests must be 64 KB or smaller.', 413);
      }
      chunks.push(item.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    if (error instanceof DashboardGuideError) throw error;
    throw new DashboardGuideError('invalid_value', 'Send valid JSON.', 400);
  } finally {
    reader?.releaseLock();
  }
}

/** Mount behind the UI API's authentication, origin, and customization checks. */
export function createDashboardGuideApi(db: Database.Database, guide: Pick<DashboardGuide, 'turn'> = createDashboardGuide(db)) {
  const api = new Hono<AuthVars>();
  api.post('/turn', async c => {
    const requestId = randomUUID();
    c.header('X-Request-Id', requestId);
    c.header('Cache-Control', 'private, no-store');
    const failure = (error: unknown) => {
      const { body, status } = guideErrorResponse(error, requestId);
      if (status === 499) return Response.json(body, { status, headers: { 'X-Request-Id': requestId, 'Cache-Control': 'private, no-store' } });
      return c.json(body, status);
    };
    try {
      const userId = c.get('user')?.id;
      if (!userId) return c.json({ requestId, code: 'unauthenticated', message: 'Sign in to continue.', retryable: false }, 401);
      const request = c.req.raw;
      const parsed = dashboardGuideTurnSchema.safeParse(await readJson(request));
      if (!parsed.success) throw new DashboardGuideError('invalid_value', parsed.error.issues[0].message, 422);
      if (!request.headers.get('accept')?.split(',').some(value => value.trim().split(';')[0].toLowerCase() === 'text/event-stream')) {
        return c.json(await guide.turn(userId, parsed.data, request.signal, { requestId }));
      }
      c.header('X-Accel-Buffering', 'no');
      return streamSSE(c, async stream => {
        const controller = new AbortController();
        stream.onAbort(() => controller.abort());
        const signal = AbortSignal.any([request.signal, controller.signal]);
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        const refreshHeartbeat = () => {
          clearInterval(heartbeat);
          heartbeat = setInterval(() => {
            if (!signal.aborted && !stream.closed) void stream.write(': waiting\n\n');
          }, 10_000);
          heartbeat.unref();
        };
        const send = (event: DashboardGuideStreamEvent) => {
          if (!signal.aborted && !stream.closed) {
            refreshHeartbeat();
            return stream.writeSSE({ data: JSON.stringify(event) });
          }
        };
        try {
          const response = await guide.turn(userId, parsed.data, signal, {
            requestId, progress: message => { void send({ type: 'progress', requestId, message }); },
          });
          await send({ type: 'result', response });
        } catch (error) {
          await send({ type: 'error', ...guideErrorResponse(error, requestId).body });
        } finally {
          clearInterval(heartbeat);
        }
      });
    } catch (error) {
      return failure(error);
    }
  });
  return api;
}

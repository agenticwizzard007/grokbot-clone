import { installAPNsSender } from './push/apns.js';
import { codexModelList } from './cli/codex-models.js';
import { publicVersion } from './public-config.js';
import { macDownloadRoutes } from './downloads.js';
import { startTenantMeter } from './runtime/tenant-meter.js';
import { isTenant, tenantId } from './deployment.js';
import { startTenantTunnel } from './runtime/tunnel-client.js';
import { initRuntimeEvents } from './runtime/events.js';
import { createAccount } from './accounts.js';
import { db } from './db.js';
import { assertLegacyDatabaseFences } from './platform/legacy-database-fence.js';
import { token as newToken, sha256 } from './lib/ids.js';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { spaFallback } from './lib/spa-fallback.js';
import { Hono } from 'hono';
import fs from 'node:fs';
import path from 'node:path';
import type { Server } from 'node:http';
import { env } from './env.js';
import { cliApi } from './cli/routes.js';
import { attachCliSocket } from './cli/bridge.js';
import { api } from './routes.js';
import { knowledgeApi } from './routes-knowledge.js';
import { workflowApi } from './routes-workflows.js';
import { deliverablesApi } from './routes-deliverables.js';
import { uploadsApi } from './uploads/routes.js';
import { startUploadSweeper } from './uploads/store.js';
import { attachComputerSockets, computers } from './computers/index.js';
import { tenantDesktopReadiness } from './computers/tenant-readiness.js';
import { initRoutines } from './routines.js';
import { initTriggers } from './triggers.js';
import { initProactive } from './proactive.js';
import { initSubagents } from './agent/subagents.js';
import { initRooms } from './agent/rooms.js';
import { checkinsApi } from './routes-proactive.js';
import { roomsApi } from './routes-rooms.js';
import { preferencesApi } from './routes-preferences.js';
import { enqueue, initDurableJobs } from './agent/loop.js';
import { desSelfTest } from './lib/des.js';
import { configApi } from './routes-config.js';
import { usageApi } from './routes-usage.js';
import { modelsApi } from './routes-models.js';
import { withUsage } from './usage.js';
import { startVmMeter } from './usage-vm.js';
import { requireUser, userFromCookieHeader, type AuthVars } from './lib/auth.js';
import { apiErrorHandler } from './lib/json.js';
import { publicHealth, securityHeaders, serverTimingForUsers, withHeadSupport } from './security/request.js';
import { attentionApi } from './routes-attention.js';
import { loadSettings } from './settings.js';
import { defaultModel, openrouterModels } from './lib/llm.js';
import { mcpApi } from './mcp/routes.js';
import { resumeThisComputer } from './computers/this-computer.js';
import { startDeliveryRuntime } from './deliverables/index.js';
import { startLearningRuntime } from './agent/learning.js';
import { startCoordinationRuntime } from './coordination/index.js';
import { learningApi } from './routes-learning.js';
import { coordinationApi } from './routes-coordination.js';
import { apiBodyLimit, BODY_LIMITED_PATHS } from './security/body-limits.js';
import { initMessaging, inkboxWebhook, messagingApi, messagingPublic } from './messaging/index.js';

if (!desSelfTest()) throw new Error('DES self-test failed');
loadSettings();
const pushReadiness = installAPNsSender();
if (!pushReadiness.ready) console.warn('[push] remote delivery unavailable:', pushReadiness.blocker);
initSubagents();
initRooms();
assertLegacyDatabaseFences(db);
if (isTenant && !db.prepare('SELECT 1 FROM users WHERE id=?').get(tenantId)) {
  const profile = JSON.parse(fs.readFileSync('/run/swarm/profile.json', 'utf8'));
  if (profile.id !== tenantId) throw new Error('Tenant bootstrap mismatch.');
  createAccount({ preferId: tenantId, email: profile.verified_email || `${tenantId}@tenant.invalid`, name: profile.display_name });
}
const desktopToken = isTenant ? fs.readFileSync('/run/swarm/desktop-token', 'utf8').trim() : '';
if (isTenant) {
  db.prepare('INSERT OR IGNORE INTO companion_tokens(token_hash,user_id,created_at) VALUES(?,?,?)').run(sha256(desktopToken), tenantId, Date.now());
}

const app = new Hono<AuthVars>();
// Baseline security headers on every response, public routes included (MF-002).
app.use('*', securityHeaders);
// Invalid JSON and validation errors are 400s; other errors are a generic 500 without a stack trace (MF-014).
app.onError(apiErrorHandler);
if (isTenant) app.route('/internal/desktop-ready', tenantDesktopReadiness(desktopToken));
// R2F-019: Bot, group and card answer bodies are capped in bytes before routing, for every router mounted under them.
for (const path of BODY_LIMITED_PATHS) app.use(path, apiBodyLimit);
app.use('/api/*', serverTimingForUsers);
// Usage attribution: model calls made while handling a signed-in request are billed to that account.
app.use('/api/*', (c, next) => withUsage({ resolveUser: () => userFromCookieHeader(c.req.header('cookie'))?.id }, () => next()));
// Public health check: no provider, model, key presence or feature details (MF-001).
app.get('/api/health', publicHealth);
app.get('/api/health/details', requireUser, (c) => c.json({ ok: true, provider: env.llmProvider, model: defaultModel(), computers: computers.kind, desktop: env.localDesktop, apps: env.composioEnabled, features: { botCreation: true, botSetupVersion: 2, guidedSetup: true, messaging: true } }));
app.get('/api/version', publicVersion);
app.route('/download', macDownloadRoutes());
// The companion program for local computers (public: it holds no secrets; the pairing token does).
const companionScript = new URL('../../companion/swarm-companion.mjs', import.meta.url);
app.get('/api/companion/script', (c) => {
  if ((computers.kind !== 'local' && computers.kind !== 'cloudvm') || !fs.existsSync(companionScript)) return c.json({ error: 'not available' }, 404);
  return c.body(fs.readFileSync(companionScript, 'utf8'), 200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
});
const cliScript = new URL('../../companion/cli-bridge.mjs', import.meta.url);
app.get('/api/cli/script', (c) => {
  if (!fs.existsSync(cliScript)) return c.json({ error: 'CLI bridge script not installed.' }, 404);
  return c.body(fs.readFileSync(cliScript, 'utf8'), 200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
});
app.route('/api/cli', cliApi);
// Messaging (iMessage/SMS/WhatsApp via Inkbox). Public routes first: the Inkbox webhook (verified by signature), the invite
// join page and sign-in by text. They are registered before the session check.
app.route('/api/messaging/inkbox/webhook', inkboxWebhook);
app.route('/api', messagingPublic);
app.route('/api/messaging', messagingApi);
app.route('/api/checkins', checkinsApi);
app.route('/api/rooms', roomsApi);
app.route('/api', knowledgeApi);
app.route('/api/workflows', workflowApi);
app.route('/api/deliverables', deliverablesApi);
app.route('/api/uploads', uploadsApi);
app.route('/api/learning',learningApi);
app.route('/api/team',coordinationApi);
app.route('/api', attentionApi);
app.route('/api/account', preferencesApi);
app.route('/api', api);
app.route('/api', configApi);
app.route('/api/usage', usageApi);
app.route('/api', modelsApi);
app.route('/api', (await import('./routes-connect-prompt.js')).connectPromptApi);
app.route('/api/mcp/servers', mcpApi);

// Serve the built web app in production.
const webDist = path.resolve(new URL('.', import.meta.url).pathname, '../../web/dist');
if (fs.existsSync(webDist)) {
  app.use('/*', async (c, next) => {
    await next();
    if (c.res.headers.get('Content-Type')?.includes('text/html') || c.req.path === '/build.json') c.header('Cache-Control', 'no-cache');
  });
  app.use('/assets/*', async (c, next) => {
    await next();
    // Only Vite's fingerprinted bundles and fonts are immutable (not icons with stable names).
    const type = c.res.headers.get('Content-Type') ?? '';
    if (c.res.status === 200 && /javascript|text\/css|font\/woff2/.test(type) && /-[\w-]{8,}\.(js|css|woff2)$/.test(c.req.path)) c.header('Cache-Control', 'public, max-age=31536000, immutable');
  });
  app.use('/*', serveStatic({ root: path.relative(process.cwd(), webDist) }));
  app.get('*', spaFallback(() => fs.readFileSync(path.join(webDist, 'index.html'), 'utf8')));
}

// Warm bundled model discovery without delaying the HTTP listener.
void codexModelList().catch(() => {});
const server = serve({ fetch: withHeadSupport(app.fetch), port: env.port, ...(isTenant ? { hostname: '0.0.0.0' } : {}) }, (info) => console.log(`[swarm] server on http://localhost:${info.port} (models: ${env.llmProvider} ${defaultModel()}, computers: ${computers.kind})`));
attachComputerSockets(server as unknown as Server);
attachCliSocket(server as unknown as Server);
// Warm optional model metadata without delaying the HTTP listener.
if (env.llmProvider === 'openrouter') void openrouterModels().catch(() => {});
// SWARM_NO_SCHEDULER=1 for extra dev/test servers sharing a database copy, so routines and triggers don't fire twice.
if (process.env.SWARM_NO_SCHEDULER !== '1') {
  initDurableJobs();
  startLearningRuntime();
  startCoordinationRuntime();
  startDeliveryRuntime();
  startUploadSweeper();
  initRoutines(enqueue);
  void initTriggers(enqueue);
  initProactive(enqueue);
} else console.log('[swarm] scheduler disabled (SWARM_NO_SCHEDULER=1)');
// Extra servers sharing a database don't process the messaging inbox, so events aren't handled twice.
initMessaging({ process: process.env.SWARM_NO_SCHEDULER !== '1' });
computers.start?.();
startVmMeter();
if (computers.kind === 'local') resumeThisComputer();


if (isTenant) { await startTenantTunnel(env.port); initRuntimeEvents(); await startTenantMeter(); }

import { Hono } from 'hono';

/** Public, stable links. GitHub handles the attachment and its filename. */
export function macDownloadRoutes() {
  const repo = process.env.SWARM_MAC_RELEASE_REPO?.trim() || 'agenticwizzard007/grokbot-clone';
  const tag = process.env.SWARM_MAC_RELEASE_TAG?.trim() || 'mac-latest';
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(repo)) {
    throw new Error('SWARM_MAC_RELEASE_REPO must be a GitHub owner/repository.');
  }
  if (tag === '.' || tag === '..' || /[\x00-\x1f\x7f]/.test(tag)) {
    throw new Error('SWARM_MAC_RELEASE_TAG must be a release tag.');
  }
  const base = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}`;
  const app = new Hono();
  for (const [route, asset] of [['/mac', 'Swarm-macOS.dmg'], ['/mac/checksums', 'SHA256SUMS']]) {
    // Hono serves HEAD through GET and strips the body.
    app.get(route, c => {
      c.header('Cache-Control', 'no-store');
      c.header('Referrer-Policy', 'no-referrer');
      c.header('Content-Length', '0');
      return c.redirect(`${base}/${asset}`, 302);
    });
  }
  return app;
}

import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { db } from '../db.js';
import { requireUser, type AuthVars } from '../lib/auth.js';
import { outputGalleryRequestSchema } from '../ui-config/gallery.js';
import { uiEnabled } from './flags.js';
import { GalleryError, listOutputGallery, readOutputGalleryAsset } from './output-gallery.js';

export function createOutputGalleryApi() {
  const api = new Hono<AuthVars>();
  api.use('*', requireUser);
  api.use('*', async (c, next) => {
    if (!uiEnabled(db, c.get('user').id)) return c.json({ message: 'Dashboards are unavailable.' }, 404);
    c.header('Cache-Control', 'private, no-store');
    await next();
  });
  api.onError((error, c) => {
    if (error instanceof GalleryError) return c.json({ message: error.message }, error.status);
    console.warn('[gallery] image request failed', error.name);
    return c.json({ message: 'Could not load images.' }, 500);
  });
  api.post('/', bodyLimit({
    maxSize: 8192,
    onError: c => c.json({ message: 'Gallery filters are too large.' }, 413),
  }), async c => {
    if (!/^application\/json(?:;|$)/i.test(c.req.header('content-type') ?? ''))
      return c.json({ message: 'Send JSON gallery filters.' }, 415);
    const body = await c.req.json().catch(() => undefined);
    const parsed = outputGalleryRequestSchema.safeParse(body);
    if (!parsed.success) return c.json({ message: 'Check the gallery filters.' }, 400);
    return c.json(await listOutputGallery(c.get('user').id, parsed.data));
  });
  api.get('/assets/:id', async c => {
    const image = await readOutputGalleryAsset(c.get('user').id, c.req.param('id'));
    if (!image) return c.json({ message: 'Image not found.' }, 404);
    const download = c.req.query('download') === '1';
    const asciiName = image.filename.replace(/[^A-Za-z0-9._-]/g, '_');
    const utf8Name = encodeURIComponent(image.filename).replace(/['()*]/g, ch => `%${ch.charCodeAt(0).toString(16)}`);
    return c.body(image.content, 200, {
      'Content-Type': image.mime,
      'Content-Length': String(image.content.length),
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
    });
  });
  return api;
}

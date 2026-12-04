import type { Context } from 'hono';

/**
 * Static file requests that missed the built web app. Client routes never end in a file
 * extension, so these answer 404 instead of the SPA HTML (a missing script, icon or manifest
 * returning index.html with 200 hides the error and breaks content type checks).
 */
const STATIC_FILE = /\.(?:m?js|css|map|json|webmanifest|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|txt|xml|wasm|mp3|mp4|webm|wav)$/i;

export function isMissingStaticFile(pathname: string): boolean {
  return pathname.startsWith('/assets/') || pathname.startsWith('/fonts/') || STATIC_FILE.test(pathname);
}

/** The SPA fallback for every client route, or a plain 404 for a missing static file. */
export function spaFallback(readIndex: () => string) {
  return (c: Context) => isMissingStaticFile(c.req.path)
    ? c.text('Not found', 404, { 'Cache-Control': 'no-store' })
    : c.html(readIndex());
}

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

// Hash routes use the root document. These are the pathname routes handled by App.tsx
// and the existing /settings bookmark; query strings do not affect recognition.
export function isClientDocument(pathname: string): boolean {
  return /^(?:\/|\/(?:signin|settings|link)\/?)$/.test(pathname)
    || /^\/join\/[^/]+\/?$/.test(pathname)
    || /^\/artifacts\/[A-Za-z0-9_-]+\/?$/.test(pathname);
}

const NOT_FOUND = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Page not found | Swarm</title>
<style>:root{color-scheme:light dark;font:16px/1.6 system-ui}body{margin:0;min-height:100vh;display:grid;place-items:center}main{max-width:32rem;padding:24px}h1{font-size:2rem;line-height:1.2}a{display:inline-block;padding:12px 0;color:LinkText}</style></head>
<body><main><h1>Page not found</h1><p>This page does not exist. Check the address or return to Swarm.</p><a href="/">Return to Swarm</a></main></body></html>`;

/** Only recognized documents get the app shell; missing assets stay plain text. */
export function spaFallback(readIndex: () => string) {
  return (c: Context) => isMissingStaticFile(c.req.path)
    ? c.text('Not found', 404, { 'Cache-Control': 'no-store' })
    : isClientDocument(c.req.path) ? c.html(readIndex())
    : c.html(NOT_FOUND, 404, { 'Cache-Control': 'no-store' });
}

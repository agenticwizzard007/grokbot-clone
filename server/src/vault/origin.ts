import { isIP } from 'node:net';

/**
 * Fill origin checks. A login fills only on a page whose registrable domain (eTLD+1) matches the saved site, over
 * the same or a stronger scheme. There is no bundled public suffix list, so a built-in list of common multi-label
 * public suffixes and shared hosting suffixes is used; for those, the label below the suffix is the registrable
 * part (alice.github.io and bob.github.io never match). IP addresses and single-label hosts must match exactly.
 */
const MULTI_LABEL_SUFFIXES = new Set([
  // Country second-level registries.
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'net.uk', 'sch.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'id.au', 'co.nz', 'org.nz', 'net.nz', 'govt.nz', 'ac.nz',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp', 'co.kr', 'or.kr', 'ne.kr', 'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn',
  'com.hk', 'org.hk', 'net.hk', 'com.tw', 'org.tw', 'com.sg', 'org.sg', 'edu.sg', 'gov.sg', 'com.my', 'com.ph', 'co.th', 'co.id', 'or.id',
  'co.in', 'net.in', 'org.in', 'firm.in', 'gen.in', 'ind.in', 'ac.in', 'gov.in', 'com.br', 'net.br', 'org.br', 'gov.br',
  'com.ar', 'com.mx', 'org.mx', 'gob.mx', 'com.co', 'com.pe', 'com.ve', 'com.uy', 'com.ec', 'cl.cl',
  'co.za', 'org.za', 'gov.za', 'com.ng', 'co.ke', 'com.eg', 'co.il', 'org.il', 'ac.il', 'com.tr', 'gov.tr', 'com.sa', 'com.pk',
  'com.ua', 'co.ua', 'com.pl', 'net.pl', 'org.pl', 'com.ru', 'com.es', 'com.pt', 'com.gr', 'co.at', 'or.at', 'co.hu',
  // Shared hosting and platform suffixes where different customers get sibling subdomains.
  'github.io', 'githubusercontent.com', 'gitlab.io', 'vercel.app', 'now.sh', 'netlify.app', 'netlify.com', 'herokuapp.com',
  'pages.dev', 'workers.dev', 'fly.dev', 'appspot.com', 'web.app', 'firebaseapp.com', 'blogspot.com', 'wordpress.com',
  'cloudfront.net', 'azurewebsites.net', 'azurestaticapps.net', 'cloudapp.net', 'onrender.com', 'railway.app', 'glitch.me',
  'repl.co', 'replit.app', 'surge.sh', 'neocities.org', 'tumblr.com', 'myshopify.com', 'wixsite.com', 'squarespace.com',
  's3.amazonaws.com', 'amplifyapp.com', 'elasticbeanstalk.com', 'ngrok.io', 'ngrok-free.app', 'trycloudflare.com', 'deno.dev',
]);

/** Normalize user input ("example.com", "https://login.example.com/path") to an origin, or null. */
export function normalizeSite(input: string): string | null {
  const text = input.trim();
  if (!text || text.length > 300 || /\s/.test(text)) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  let url: URL;
  try { url = new URL(withScheme); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password || !url.hostname) return null;
  const host = url.hostname.toLowerCase();
  if (!isIP(host.replace(/^\[|\]$/g, '')) && !/^(?=.{1,253}$)([a-z0-9-]{1,63}\.)*[a-z0-9-]{1,63}$/.test(host)) return null;
  return url.origin;
}

/** The registrable domain (eTLD+1) of a host name, or the host itself for IPs and single labels. */
export function registrableDomain(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (isIP(host.replace(/^\[|\]$/g, '')) || !host.includes('.')) return host;
  const labels = host.split('.');
  for (let take = Math.min(labels.length - 1, 3); take >= 2; take--) {
    const suffix = labels.slice(-take).join('.');
    if (MULTI_LABEL_SUFFIXES.has(suffix)) return labels.slice(-(take + 1)).join('.');
  }
  return labels.slice(-2).join('.');
}

/**
 * True when `pageOrigin` may receive a login saved for `savedOrigin`: same registrable domain and no scheme
 * downgrade (a site saved as https never fills over http). Ports must match when the saved site names one.
 */
export function originMatches(savedOrigin: string | null, pageOrigin: string | null): boolean {
  if (!savedOrigin || !pageOrigin) return false;
  let saved: URL, page: URL;
  try { saved = new URL(savedOrigin); page = new URL(pageOrigin); } catch { return false; }
  if (page.protocol !== 'https:' && page.protocol !== 'http:') return false;
  if (saved.protocol === 'https:' && page.protocol !== 'https:') return false;
  if (saved.port && saved.port !== page.port) return false;
  return registrableDomain(saved.hostname) === registrableDomain(page.hostname);
}

/** A readable host for approval cards and audit rows. */
export function displayOrigin(origin: string | null): string {
  if (!origin) return 'an unknown page';
  try { return new URL(origin).host; } catch { return 'an unknown page'; }
}

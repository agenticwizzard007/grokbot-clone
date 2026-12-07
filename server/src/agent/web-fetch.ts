import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

/**
 * Server-side fetch of public web resources for Bots without a computer
 * (reading a public page, downloading a logo). SSRF protections:
 * - http and https only, no credentials in the URL;
 * - every address the host resolves to must be public: loopback, private,
 *   link-local (including cloud metadata), CGNAT, multicast, reserved and
 *   unique-local addresses are refused, for IPv4, IPv6 and IPv4-mapped IPv6;
 * - the socket connects to the checked address (no DNS rebinding window);
 * - redirects are followed manually (at most 4) and each hop is checked again;
 * - bounded time (total deadline) and bounded size (the body stream is cut).
 */
export class FetchRefused extends Error {}

const MAX_REDIRECTS = 4;
export const FETCH_LIMITS = { timeoutMs: 15_000, pageBytes: 2_000_000, fileBytes: 8_000_000 };

function ipv4Blocked(ip: string): boolean {
  const [a, b, c] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127) // CGNAT
    || (a === 169 && b === 254) // link-local, cloud metadata
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 198 && (b === 18 || b === 19)) // benchmarking
    || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}

/** True when an address must never be fetched from the server. */
export function blockedAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return ipv4Blocked(address);
  if (family !== 6) return true;
  const ip = address.toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/) ?? ip.match(/^::(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return ipv4Blocked(mapped[1]);
  const hex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) { const n = (parseInt(hex[1], 16) << 16) | parseInt(hex[2], 16); return ipv4Blocked([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')); }
  return ip === '::' || ip === '::1' || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || /^ff/.test(ip)
    || ip.startsWith('64:ff9b:') || ip.startsWith('2001:db8') || ip.startsWith('100:');
}

/** Resolves and checks every address; the socket uses the checked one. */
/** Tests only (NODE_ENV=test): `host=ip,host2=ip` maps fixture hosts to local servers. Ignored elsewhere. */
function testHost(hostname: string): string | undefined {
  if (process.env.NODE_ENV !== 'test') return undefined;
  for (const pair of (process.env.SWARM_FETCH_TEST_HOSTS ?? '').split(',')) {
    const [host, ip] = pair.split('=');
    if (host && ip && host.trim().toLowerCase() === hostname.toLowerCase()) return ip.trim();
  }
  return undefined;
}

function safeLookup(hostname: string, options: dns.LookupOptions, callback: (error: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void) {
  const fixture = testHost(hostname);
  if (fixture) return options.all ? callback(null, [{ address: fixture, family: net.isIP(fixture) }]) : callback(null, fixture, net.isIP(fixture));
  dns.lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
    if (error) return callback(error, '');
    const list = addresses as dns.LookupAddress[];
    if (!list.length || list.some(entry => blockedAddress(entry.address))) return callback(Object.assign(new FetchRefused('That address is private or not reachable from the server.'), { code: 'EBLOCKED' }), '');
    if (options.all) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  });
}

export function checkUrl(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new FetchRefused('That is not a valid web address.'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new FetchRefused('Only http and https addresses can be fetched.');
  if (url.username || url.password) throw new FetchRefused('Addresses with credentials are not fetched.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && blockedAddress(host)) throw new FetchRefused('That address is private or not reachable from the server.');
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal|metadata\.google\.internal)$/i.test(host)) throw new FetchRefused('That address is private or not reachable from the server.');
  return url;
}

export interface FetchedResource { url: string; status: number; contentType: string; body: Buffer; truncated: boolean }
export interface SafeFetchOptions {
  maxBytes: number; timeoutMs?: number; signal?: AbortSignal;
  method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: string;
  /** Provider requests with credentials must refuse redirects. */
  redirect?: 'follow' | 'error';
}

function once(url: URL, options: SafeFetchOptions, deadline: number): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer; truncated: boolean }> {
  const { maxBytes, signal } = options;
  return new Promise((resolve, reject) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new FetchRefused('The page took too long to respond.'));
    const client = url.protocol === 'https:' ? https : http;
    const request = client.request(url, {
      method: options.method ?? 'GET', lookup: safeLookup as never, timeout: remaining, signal,
      headers: { 'user-agent': 'SwarmFetch/1.0 (+server-side public fetch)', accept: '*/*', ...options.headers, 'accept-encoding': 'identity' },
    }, response => {
      const chunks: Buffer[] = []; let size = 0, truncated = false;
      const declared = Number(response.headers['content-length'] ?? 0);
      if (declared > maxBytes * 4) { response.destroy(); return reject(new FetchRefused(`The file is too large (${Math.round(declared / 1_000_000)} MB).`)); }
      response.on('data', (chunk: Buffer) => {
        if (truncated) return;
        size += chunk.length;
        if (size > maxBytes) { truncated = true; chunks.push(chunk.subarray(0, chunk.length - (size - maxBytes))); response.destroy(); finish(); return; }
        chunks.push(chunk);
      });
      let done = false;
      const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks), truncated }); };
      response.on('end', finish);
      response.on('error', error => { clearTimeout(timer); if (!truncated) reject(error); });
    });
    const timer = setTimeout(() => request.destroy(new FetchRefused('The page took too long to respond.')), remaining);
    request.on('timeout', () => request.destroy(new FetchRefused('The page took too long to respond.')));
    request.on('error', error => { clearTimeout(timer); reject((error as NodeJS.ErrnoException).code === 'EBLOCKED' ? new FetchRefused(error.message) : error); });
    request.end(options.body);
  });
}

/** Fetches a public URL with SSRF protections, a total deadline and a size cap. */
export async function safeFetch(raw: string, options: SafeFetchOptions): Promise<FetchedResource> {
  const deadline = Date.now() + (options.timeoutMs ?? FETCH_LIMITS.timeoutMs);
  let url = checkUrl(raw);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    options.signal?.throwIfAborted();
    const response = await once(url, options, deadline);
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.location) {
      if (options.redirect === 'error') throw new FetchRefused('The provider returned an unexpected redirect.');
      const next = checkUrl(new URL(String(response.headers.location), url).toString());
      // Never send API credentials or a request body to a different origin.
      if (next.origin !== url.origin) options = { ...options, headers: undefined, body: undefined, method: 'GET' };
      else if ([301, 302, 303].includes(response.status)) options = { ...options, body: undefined, method: 'GET' };
      url = next;
      continue;
    }
    return { url: url.toString(), status: response.status, contentType: String(response.headers['content-type'] ?? 'application/octet-stream').split(';')[0].trim().toLowerCase(), body: response.body, truncated: response.truncated };
  }
  throw new FetchRefused('Too many redirects.');
}

const decode = (text: string) => text.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");

/** Readable text, title and image candidates (logos first) from an HTML page. */
export function readHtml(html: string, base: string) {
  const title = decode(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? '');
  const images = new Set<string>();
  const add = (src?: string) => { if (!src) return; try { images.add(new URL(decode(src), base).toString()); } catch { /* ignore */ } };
  for (const m of html.matchAll(/<link\b[^>]*rel=["'][^"']*(?:icon|logo|mask-icon)[^"']*["'][^>]*>/gi)) add(m[0].match(/href=["']([^"']+)["']/i)?.[1]);
  for (const m of html.matchAll(/<meta\b[^>]*(?:property|name)=["'](?:og:image|twitter:image)["'][^>]*>/gi)) add(m[0].match(/content=["']([^"']+)["']/i)?.[1]);
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) { const src = m[0].match(/\ssrc=["']([^"']+)["']/i)?.[1]; if (src && /logo/i.test(m[0])) add(src); }
  const text = decode(html.replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  return { title, text, images: [...images].slice(0, 20) };
}

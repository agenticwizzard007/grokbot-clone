// Regenerate exact CLI/CDP responses: node --import tsx tests/fixtures/browser-navigation/capture.mts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { startBrowserMcp } from '../browser-mcp.mts';

const output = fs.mkdtempSync(path.resolve('.context/browser-navigation-capture-'));
let redirects = 0;
const site = http.createServer((_req, res) => {
  redirects++;
  res.writeHead(302, { Location: 'http://retry-dns.invalid/' }); res.end();
}).listen(0, '127.0.0.1');
await once(site, 'listening');
const closed = http.createServer().listen(0, '127.0.0.1'); await once(closed, 'listening');
const port = (closed.address() as { port: number }).port;
await new Promise<void>(resolve => closed.close(() => resolve()));
const cases = [
  { name: 'dns', url: 'http://retry-dns.invalid/', safe: true },
  { name: 'refused', url: `http://127.0.0.1:${port}/`, safe: true },
  { name: 'notaurl', url: 'notaurl', safe: true },
  { name: 'loopback-without-scheme', url: `127.0.0.1:${port}`, safe: true },
  { name: 'invalid-url', url: 'http://[', safe: true },
  { name: 'redirect', url: `http://127.0.0.1:${(site.address() as { port: number }).port}/redirect`, safe: false },
];
const captured: any[] = [];
try {
  for (const entry of cases) {
    const browser = await startBrowserMcp(path.join(output, entry.name));
    try {
      assert.equal(browser.version, '0.0.85');
      const result = await browser.run('browser_navigate', { url: entry.url });
      const network = await browser.run('browser_network_requests', { static: true });
      assert.equal(result.isError, true);
      const diagnostic = result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
      assert.match(diagnostic, /^### Error\nError: browserBackend\.callTool:/);
      captured.push({ ...entry, result, network });
      console.log(entry.name, diagnostic);
    } finally { await browser.close(); }
  }
  assert.equal(redirects, 1);
  fs.writeFileSync(new URL('./playwright-0.0.85.json', import.meta.url), JSON.stringify({
    package: '@playwright/mcp', version: '0.0.85', transport: 'CLI stdio, attached to Chrome over CDP',
    note: 'Exact tools/call results, including the actual ephemeral localhost ports; no text substitutions.', cases: captured,
  }, null, 2) + '\n');
} finally {
  site.closeAllConnections(); await new Promise<void>(resolve => site.close(() => resolve()));
  fs.rmSync(output, { recursive: true, force: true });
}

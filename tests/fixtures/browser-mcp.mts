import http from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { BrowserResult } from '../../server/src/computers/types.js';

/** Use the same CLI/CDP backend as the VM companion, not the in-process page.goto adapter. */
export async function startBrowserMcp(outputDir: string) {
  const reservation = http.createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', headless: true,
    args: ['--no-sandbox', '--no-proxy-server', `--remote-debugging-port=${port}`,
      '--host-resolver-rules=MAP retry-dns.invalid ~NOTFOUND, MAP notaurl ~NOTFOUND'] });
  const require = createRequire(import.meta.url);
  const cli = path.join(path.dirname(require.resolve('@playwright/mcp/package.json')), 'cli.js');
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [cli, '--cdp-endpoint', `http://127.0.0.1:${port}`, '--output-dir', outputDir,
      '--timeout-action', '250', '--timeout-navigation', '500', '--timeout-settle', '150', '--idle-timeout', '0', '--no-webmcp'],
    stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', chunk => { stderr += String(chunk); });
  const client = new Client({ name: 'retry-browser-fixture', version: '1.0' });
  try { await client.connect(transport); }
  catch (error) { await transport.close(); await browser.close(); throw new Error(`${error}\n${stderr}`); }
  return {
    version: require('@playwright/mcp/package.json').version as string,
    browserVersion: browser.version(),
    run: async (name: string, args: any) => await client.callTool({ name, arguments: args }) as unknown as BrowserResult,
    close: async () => { try { await client.close(); } finally { await browser.close(); } },
  };
}

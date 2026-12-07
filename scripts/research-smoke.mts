// Manual live-network smoke only. Never included in the unit-test or CI suites.
// Forces the free provider path even when optional paid keys are configured.
import fs from 'node:fs';
import path from 'node:path';
process.env.SESSION_SECRET ??= 'research-smoke-process-only';
const { createResearchClient, parseBingHtml, parseDdgHtml } = await import('../server/src/agent/research-tools.js');
const { safeFetch } = await import('../server/src/agent/web-fetch.js');
const outputDir = path.resolve('.context/research-smoke');
fs.mkdirSync(outputDir, { recursive: true });
const requests: unknown[] = [];
const fetch: typeof safeFetch = async (url, options) => {
  const started = performance.now(), host = new URL(url).hostname;
  try {
    const result = await safeFetch(url, options);
    const search = host === 'www.bing.com' || host === 'html.duckduckgo.com';
    if (search) fs.writeFileSync(path.join(outputDir, `${host}.html`), result.body);
    requests.push({ host, status: result.status, seconds: Number(((performance.now() - started) / 1000).toFixed(3)),
      ...(search ? { parsed_results: (host === 'www.bing.com' ? parseBingHtml : parseDdgHtml)(result.body.toString('utf8')).length } : {}) });
    return result;
  } catch (error) {
    requests.push({ host, seconds: Number(((performance.now() - started) / 1000).toFixed(3)), error: error instanceof Error ? error.name : 'Error' });
    throw error;
  }
};
const client = createResearchClient({ config: () => ({}), fetch });
async function measure(name: string, work: () => Promise<unknown>) {
  const start = performance.now();
  try {
    const result = await work();
    fs.writeFileSync(path.join(outputDir, `${name}.json`), JSON.stringify(result, null, 2));
    const data = result as any;
    return { tool: name, seconds: Number(((performance.now() - start) / 1000).toFixed(3)), provider: data.provider,
      sources: data.sources?.length, readable_sources: data.sources?.filter((s: any) => s.key_passages).length,
      places: data.places?.length, results: data.results?.length, error: data.error ?? null };
  } catch (error) {
    return { tool: name, seconds: Number(((performance.now() - start) / 1000).toFixed(3)), error: error instanceof Error ? error.message : 'Request failed' };
  }
}
const report = [];
report.push(await measure('research_web', () => client.researchWeb({ question: 'best sushi restaurants in Prague' })));
report.push(await measure('find_places', () => client.findPlaces({ query: 'sushi', near: 'Prague' })));
// Explicitly measure DDG as requested even when Bing answers without a fallback.
const ddg = createResearchClient({ config: () => ({ searchProvider: 'duckduckgo' }), fetch });
report.push(await measure('duckduckgo', () => ddg.searchWeb({ query: 'best sushi restaurants in Prague' })));
const summary = { measured_at: new Date().toISOString(), report, requests };
fs.writeFileSync(path.join(outputDir, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));

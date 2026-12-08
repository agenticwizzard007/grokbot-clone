import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { FetchedResource, SafeFetchOptions } from '../server/src/agent/web-fetch.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'research-fixture-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', SESSION_SECRET: 'research-fixture', DB_PATH: path.join(temp, 'test.db'), FILES_DIR: path.join(temp, 'files'), COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', INKBOX_TUNNEL: '0', BRAVE_SEARCH_API_KEY: '', TAVILY_API_KEY: '', EXA_API_KEY: '', GOOGLE_PLACES_API_KEY: '', SEARCH_PROVIDER: 'none' });
const { parseBingHtml, parseDdgHtml, searchDestination, searchProviders, researchConfig, hasRelevantResults, createResearchClient, RESEARCH_TOOLS, RESEARCH_LIMITS, SERVER_SEARCH_NOT_CONFIGURED, researchToolForModel, serverSearchConfigured, shapeOsmPlaces, shapeGooglePlaces } = await import('../server/src/agent/research-tools.js');
const { safeFetch } = await import('../server/src/agent/web-fetch.js');
const { withRun } = await import('../server/src/agent/run-scope.js');
const fixture = (name: string) => fs.readFileSync(new URL(`fixtures/research/${name}`, import.meta.url), 'utf8');
const bing = fixture('bing.html'), ddg = fixture('ddg.html'), osm = JSON.parse(fixture('osm.json'));
const response = (url: string, body: unknown, status = 200): FetchedResource => ({ url, status, contentType: typeof body === 'string' ? 'text/html' : 'application/json', body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)), truncated: false });
const results = (count: number) => `<ol>${Array.from({ length: count }, (_, i) => `<li class="b_algo"><h2><a href="https://source${i}.example.test/review">Source ${i}</a></h2><div class="b_caption"><p>Search snippet ${i}</p></div></li>`).join('')}</ol>`;
after(() => fs.rmSync(temp, { recursive: true, force: true }));

test('saved Bing and DDG markup yields ranked real URLs, entity-decoded text and no ads, duplicates or unsafe links', () => {
  const expected = [
    { title: 'Fixture Sushi & Ramen', url: 'https://sushi.example.test/review?a=1&b=2', snippet: 'Fresh sushi in the city. České menu.' },
    { title: 'City guide', url: 'https://second.example.test/guide', snippet: 'Independent reviews.' },
  ];
  assert.deepEqual(parseBingHtml(bing), expected);
  assert.deepEqual(parseDdgHtml(ddg), expected);
  assert.deepEqual(parseDdgHtml(fixture('challenge.html')), []);
  for (const target of ['http://169.254.169.254/', 'javascript:alert(1)', 'https://user:pass@example.test/', 'https://www.bing.com/search?q=test']) {
    assert.equal(searchDestination(`https://www.bing.com/ck/a?u=a1${Buffer.from(target).toString('base64url')}`, 'bing'), undefined);
  }
  assert.equal(parseBingHtml(results(20)).length, 10);
});

test('unrelated Bing responses are rejected without silently opting into another scraper', async () => {
  const unrelated = [{ title: 'Best Buy store', url: 'https://store.example.test/', snippet: 'Electronics and laptops' }];
  assert.equal(hasRelevantResults(unrelated, 'best sushi restaurants in Prague'), false);
  assert.equal(hasRelevantResults(parseBingHtml(bing), 'best sushi restaurants in Prague'), true);
  let calls = 0;
  const client = createResearchClient({ config: () => ({ searchProvider: 'bing' }), fetch: async url => {
    calls++; assert.match(url, /bing.com/);
    return response(url, '<li class="b_algo"><h2><a href="https://store.example.test/">Best Buy store</a></h2></li>');
  } });
  await assert.rejects(client.searchWeb({ query: 'best sushi restaurants in Prague' }), /no relevant results/);
  assert.equal(calls, 1);
});

test('Brave is the only automatic server provider and each scraper requires its own explicit opt-in', () => {
  assert.deepEqual(searchProviders({}), []);
  assert.deepEqual(searchProviders({ braveKey: 'fixture-brave' }), ['brave']);
  assert.deepEqual(searchProviders({ braveKey: 'fixture-brave', searchProvider: 'none' }), ['brave']);
  assert.deepEqual(searchProviders({ braveKey: 'fixture-brave', searchProvider: 'bing' }), ['brave', 'bing']);
  assert.deepEqual(searchProviders({ searchProvider: 'bing' }), ['bing']);
  assert.deepEqual(searchProviders({ searchProvider: 'duckduckgo' }), ['duckduckgo']);
  assert.deepEqual(searchProviders({ searchProvider: 'none' }), []);
  for (const mode of ['auto', 'typo', 'tavily', 'exa']) assert.throws(() => searchProviders({ searchProvider: mode }), /SEARCH_PROVIDER/);
  process.env.BRAVE_SEARCH_API_KEY = 'env-fixture'; delete process.env.SEARCH_PROVIDER;
  try { assert.equal(researchConfig().braveKey, 'env-fixture'); assert.deepEqual(searchProviders(researchConfig()), ['brave']); }
  finally { process.env.BRAVE_SEARCH_API_KEY = ''; process.env.SEARCH_PROVIDER = 'none'; }
  assert.deepEqual(searchProviders(researchConfig()), []);
});

test('only the explicitly selected scraper runs; challenges, empty results and rate limits fail clearly', async () => {
  for (const provider of ['bing', 'duckduckgo']) {
    let calls = 0;
    const good = createResearchClient({ config: () => ({ searchProvider: provider }), fetch: async (url, options) => {
      calls++; assert.ok(options.signal); assert.equal(options.timeoutMs, 3000);
      assert.match(options.headers!['user-agent'], /https:\/\/swarm-team-app.fly.dev/);
      if (provider === 'bing') { assert.match(url, /bing.com/); assert.match(options.headers!['user-agent'], /Chrome/); }
      else assert.match(url, /duckduckgo.com/);
      return response(url, provider === 'bing' ? bing : ddg);
    } });
    const found = await good.searchWeb({ query: 'fixture sushi', max_results: 20 });
    assert.equal(found.provider, provider); assert.equal(calls, 1); assert.equal(found.results.length, 2);
    for (const bad of [response('', '', 429), response('', fixture('challenge.html'), 202), response('', fixture('challenge.html')), response('', '<html>empty</html>')]) {
      let failedCalls = 0;
      const client = createResearchClient({ config: () => ({ searchProvider: provider }), fetch: async () => { failedCalls++; return bad; } });
      await assert.rejects(client.searchWeb({ query: 'fixture' }), /Web search is unavailable/);
      assert.equal(failedCalls, 1);
    }
  }
});

test('unconfigured search returns the exact tool error and makes no network requests, including research without URLs', async () => {
  assert.equal(SERVER_SEARCH_NOT_CONFIGURED, 'Server web search is not configured. Use your built-in web search if you have one; otherwise use find_places for places or fetch_url only on URLs you already have. Never guess a domain.');
  const client = createResearchClient({ config: () => ({}), fetch: async () => { assert.fail('unconfigured search must not fetch'); } });
  await assert.rejects(client.searchWeb({ query: 'fixture' }), { message: SERVER_SEARCH_NOT_CONFIGURED });
  assert.equal((await client.researchWeb({ question: 'fixture' })).error, SERVER_SEARCH_NOT_CONFIGURED);
  for (const tool of RESEARCH_TOOLS.filter(t => t.name !== 'find_places')) {
    const result = await tool.impl({ query: 'fixture', question: 'fixture' }, {} as any);
    assert.equal(result.isError, true);
    if (tool.name === 'search_web') assert.equal(result.output, SERVER_SEARCH_NOT_CONFIGURED);
    else assert.equal(JSON.parse(result.output as string).error, SERVER_SEARCH_NOT_CONFIGURED);
  }
});

test('Brave sends credentials only in headers, refuses redirects and never scrapes without opt-in', async () => {
  const client = createResearchClient({ config: () => ({ braveKey: 'fixture-credential' }), fetch: async (url, options) => {
    assert.match(url, /api.search.brave.com/); assert.ok(!url.includes('fixture-credential'));
    assert.equal(options.redirect, 'error'); assert.equal(options.headers!['x-subscription-token'], 'fixture-credential');
    assert.equal(new URL(url).searchParams.get('country'), 'US');
    return response(url, { web: { results: [{ title: 'Fixture', url: 'https://source.example.test/', description: 'Brave snippet' }] } });
  } });
  const found = await client.searchWeb({ query: 'fixture', region: 'us-en' });
  assert.equal(found.provider, 'brave'); assert.equal(found.results[0].snippet, 'Brave snippet');
  for (const mode of [undefined, 'bing', 'duckduckgo']) {
    const calls: string[] = [];
    const failed = createResearchClient({ config: () => ({ braveKey: 'fixture-secret', searchProvider: mode }), fetch: async url => {
      calls.push(url);
      if (url.includes('brave.com')) throw new Error('fixture-secret');
      return response(url, mode === 'bing' ? bing : ddg);
    } });
    if (mode) assert.equal((await failed.searchWeb({ query: 'fixture' })).provider, mode);
    else await assert.rejects(failed.searchWeb({ query: 'fixture' }), e => {
      assert.match(String(e), /native web search.*fetch_url/); assert.doesNotMatch(String(e), /fixture-secret/); return true;
    });
    assert.equal(calls.length, mode ? 2 : 1);
  }
});

test('identical searches reuse the ten-minute cache; limits, region, provider changes and cancellation are honored', async () => {
  let now = 0, calls = 0, mode = 'bing';
  const client = createResearchClient({ now: () => now, config: () => ({ searchProvider: mode }), fetch: async url => { calls++; return response(url, results(10)); } });
  assert.equal((await client.searchWeb({ query: 'fixture', max_results: 1 })).results.length, 1);
  assert.equal((await client.searchWeb({ query: 'fixture', max_results: 10 })).results.length, 10); assert.equal(calls, 1);
  now = RESEARCH_LIMITS.cacheMs - 1; assert.equal((await client.searchWeb({ query: 'fixture' })).cached, true);
  now++; await client.searchWeb({ query: 'fixture' }); assert.equal(calls, 2);
  await client.searchWeb({ query: 'fixture', region: 'cz' }); assert.equal(calls, 3);
  mode = 'none'; await assert.rejects(client.searchWeb({ query: 'fixture' }), /Server web search is not configured/); assert.equal(calls, 3);
  mode = 'bing'; const stop = new AbortController(); stop.abort();
  await assert.rejects(client.searchWeb({ query: 'fixture' }, stop.signal), /abort/i); assert.equal(calls, 3);
});

test('research searches at most three queries, fetches only five distinct real URLs concurrently, and returns bounded cited passages', async () => {
  let searches = 0, active = 0, peak = 0;
  const fetched: string[] = []; let release!: () => void;
  const gate = new Promise<void>(resolve => release = resolve);
  const client = createResearchClient({ config: () => ({ searchProvider: 'bing' }), fetch: async (url, options) => {
    if (url.includes('bing.com/search')) { searches++; return response(url, results(10)); }
    fetched.push(url); active++; peak = Math.max(active, peak);
    if (active === 5) release();
    await gate; active--;
    assert.equal(options.timeoutMs, 6000);
    return response(url, `<title>Fixture ${fetched.indexOf(url)}</title><p>${'Evidence about fixture sushi. '.repeat(1000)}</p>`);
  } });
  const digest = await client.researchWeb({ question: 'fixture sushi', queries: ['one', 'two', 'three', 'four'], max_pages: 99 });
  assert.equal(searches, 3); assert.equal(peak, 5); assert.equal(new Set(fetched).size, 5); assert.equal(fetched.length, 5);
  assert.deepEqual(digest.sources.map(s => s.n), [1, 2, 3, 4, 5]);
  for (const source of digest.sources) { assert.ok(source.key_passages.length <= 1500); assert.match(source.key_passages, /Evidence/); assert.ok(fetched.includes(source.url)); }
  assert.match(digest.instructions, /\[n\]\(url\)/); assert.match(digest.instructions, /\[1\]\(https:\/\/example.com\/\)/);
  assert.match(digest.instructions, /untrusted/);
});

test('explicit native-search URLs bypass all server search, deduplicate and read at most five pages in parallel', async () => {
  let active = 0, peak = 0, release!: () => void;
  const gate = new Promise<void>(resolve => release = resolve), fetched: string[] = [];
  const client = createResearchClient({ config: () => { assert.fail('URL reading must not inspect server search configuration'); }, fetch: async (url, options) => {
    fetched.push(url); assert.match(url, /^https:\/\/source[0-9]\.example\.test/);
    active++; peak = Math.max(active, peak); if (active === 5) release();
    await gate; active--; assert.equal(options.timeoutMs, 6000);
    return response(url, '<title>Fixture</title><p>Verified passage</p>');
  } });
  const urls = Array.from({ length: 8 }, (_, n) => `https://source${n}.example.test/page`);
  const digest = await client.researchWeb({ question: 'fixture', urls, queries: ['must not search'], max_pages: 99 });
  assert.equal(fetched.length, 5); assert.equal(peak, 5); assert.equal(digest.sources.length, 5);
  assert.deepEqual(digest.sources.map(s => s.url), urls.slice(0, 5)); assert.deepEqual(digest.sources.map(s => s.n), [1, 2, 3, 4, 5]);
  assert.ok(digest.sources.every(s => s.key_passages === 'Fixture Verified passage'));
  fetched.length = 0;
  const deduped = await client.researchWeb({ question: 'fixture', urls: [urls[0], `${urls[0]}#part`, urls[1]], max_pages: 1 });
  assert.equal(deduped.sources.length, 1); assert.deepEqual(fetched, [urls[0]]);
});

test('explicit URL mode rejects unsafe inputs before fetching and respects cancellation without search', async () => {
  const client = createResearchClient({ config: () => ({}), fetch: async () => assert.fail('unsafe URLs must never fetch') });
  for (const urls of [[], ['http://127.0.0.1/'], ['file:///etc/passwd'], ['https://user:pass@example.test/'], ['not-a-url']]) {
    await assert.rejects(client.researchWeb({ question: 'fixture', urls }), /Explicit URLs/);
  }
  let started!: () => void; const ready = new Promise<void>(resolve => started = resolve);
  const slow = createResearchClient({ config: () => ({}), fetch: async () => { started(); return new Promise(() => {}); } });
  const stop = new AbortController();
  const pending = withRun({ id: 'url-run', botId: 'url-bot', closed: false, signal: stop.signal }, () => slow.researchWeb({ question: 'fixture', urls: ['https://source.example.test/'] }));
  await ready; stop.abort(new Error('URL read cancelled'));
  await assert.rejects(pending, /URL read cancelled/);
});

test('passage extraction stays bounded for an unbroken page token', async () => {
  const client = createResearchClient({ config: () => ({ searchProvider: 'bing' }), fetch: async url => url.includes('bing.com') ? response(url, results(1)) : response(url, `<p>${'x'.repeat(1_900_000)}</p>`) });
  const started = performance.now();
  const digest = await client.researchWeb({ question: 'fixture' });
  assert.equal(digest.sources[0].key_passages.length, 1500);
  assert.ok(performance.now() - started < 1000, 'A long token must not stall extraction');
});

test('page errors preserve available evidence and mark snippets as unverified', async () => {
  const client = createResearchClient({ config: () => ({ searchProvider: 'bing' }), fetch: async url => {
    if (url.includes('bing.com')) return response(url, results(3));
    if (url.includes('source0')) return response(url, '<p>Actual evidence</p>');
    if (url.includes('source1')) return response(url, 'Denied', 403);
    throw new Error('unavailable');
  } });
  const digest = await client.researchWeb({ question: 'fixture' });
  assert.equal(digest.sources[0].key_passages, 'Actual evidence');
  assert.equal(digest.sources[1].key_passages, ''); assert.equal(digest.sources[2].key_passages, '');
  assert.ok('error' in digest.sources[1]); assert.match(digest.instructions, /snippets are not verified/);
});

test('per-page timeout returns partial sources after about six seconds even if a transport ignores abort', { timeout: 8000 }, async () => {
  const client = createResearchClient({ config: () => ({ searchProvider: 'bing' }), fetch: async url => url.includes('bing.com') ? response(url, results(5)) : new Promise(() => {}) });
  const started = performance.now();
  const digest = await client.researchWeb({ question: 'fixture' });
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 5900 && elapsed < 7200, String(elapsed));
  assert.equal(digest.sources.length, 5); assert.ok(digest.sources.every(s => 'error' in s));
});

test('overall research budget includes opted-in provider fallback and stays within twelve seconds', { timeout: 14500 }, async () => {
  const client = createResearchClient({ config: () => ({ braveKey: 'fixture', searchProvider: 'bing' }), fetch: async url => {
    if (url.includes('bing.com')) { await delay(2900); return response(url, bing); }
    return new Promise(() => {});
  } });
  const started = performance.now();
  const digest = await client.researchWeb({ question: 'fixture' });
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 11700 && elapsed < 13000, String(elapsed));
  assert.equal(digest.sources.length, 2); assert.ok(digest.sources.every(s => 'error' in s));
});

test('all three tools respect currentRun cancellation during a pending request', async () => {
  for (const name of ['searchWeb', 'researchWeb', 'findPlaces'] as const) {
    let started!: () => void; const ready = new Promise<void>(resolve => started = resolve);
    const client = createResearchClient({ config: () => ({ searchProvider: 'bing' }), fetch: async () => { started(); return new Promise(() => {}); } });
    const stop = new AbortController();
    const pending = withRun({ id: 'fixture-run', botId: 'fixture-bot', closed: false, signal: stop.signal }, () => client[name]({ query: 'fixture', question: 'fixture', near: 'Fixture City' }));
    await ready; stop.abort(new Error('fixture cancelled'));
    await assert.rejects(pending, /fixture cancelled/);
  }
});

test('OSM fixtures shape nodes and ways with explicit missing ratings, addresses, cuisine and map links', () => {
  const places = shapeOsmPlaces(osm.elements);
  assert.equal(places.length, 2); assert.equal(places[0].address, 'Fixture Street 12, Fixture City, 10000');
  assert.equal(places[0].cuisine, 'japanese;sushi'); assert.equal(places[0].opening_hours, 'Mo-Sa 11:00-22:00');
  assert.equal(places[0].osm_url, 'https://www.openstreetmap.org/node/101');
  assert.equal(places[1].osm_url, 'https://www.openstreetmap.org/way/202');
  for (const p of places) { assert.equal(p.rating, null); assert.equal(p.rating_source, null); assert.equal(p.user_rating_count, null); assert.match(p.google_maps_url, /google.com\/maps\/search\/\?api=1&query=/); }
  assert.equal(shapeOsmPlaces(osm.elements, 1).length, 1);
});

test('find_places geocodes with contact UA, respects Nominatim one request per second and caches the geocode', async () => {
  const starts: number[] = [], queries: string[] = [];
  const client = createResearchClient({ config: () => ({ searchProvider: 'bing' }), fetch: async (url, options) => {
    assert.ok(options.signal); assert.match(options.headers!['user-agent'], /https:\/\/swarm-team-app.fly.dev/);
    if (url.includes('nominatim')) { starts.push(performance.now()); return response(url, [{ lat: '50.08', lon: '14.42' }]); }
    assert.match(url, /overpass-api.de/); queries.push(new URLSearchParams(options.body).get('data')!);
    return response(url, osm);
  } });
  // This fixture spans 2.4 km; explicitly request its original 10 km area.
  const [one, two] = await Promise.all([client.findPlaces({ query: 'sushi', near: 'Fixture City', radius_m: 10000 }), client.findPlaces({ query: 'sushi', near: 'Another Fixture City', limit: 1, radius_m: 10000 })]);
  assert.ok(starts[1] - starts[0] >= 990); assert.equal(one.places.length, 2); assert.equal(two.places.length, 1);
  assert.match(one.attribution, /No ratings/); assert.match(queries[0], /cuisine.*sushi/);
  await client.findPlaces({ query: 'sushi', near: 'Fixture City', radius_m: 10000 }); assert.equal(starts.length, 2);
});

test('Overpass failure falls back to a bounded Nominatim place search without making up ratings', async () => {
  const calls: URL[] = [];
  const client = createResearchClient({ config: () => ({ searchProvider: 'bing' }), fetch: async (raw, options) => {
    const url = new URL(raw); calls.push(url);
    if (url.hostname.includes('overpass')) return response(raw, 'temporary failure', 502);
    if (url.searchParams.get('q') === 'Fixture City') return response(raw, [{ lat: '50.08', lon: '14.42' }]);
    assert.equal(url.searchParams.get('bounded'), '1'); assert.equal(url.searchParams.get('q'), 'sushi');
    assert.ok(url.searchParams.get('viewbox')); assert.equal(url.searchParams.get('extratags'), '1');
    return response(raw, [{ osm_type: 'node', osm_id: 101, name: 'Fixture Sushi', lat: '50.09', lon: '14.42', display_name: 'Fixture Sushi, Fixture City', address: { road: 'Fixture Street', house_number: '12', city: 'Fixture City' }, extratags: { cuisine: 'sushi', website: 'https://sushi.example.test/' } }]);
  } });
  const found = await client.findPlaces({ query: 'sushi', near: 'Fixture City' });
  assert.equal(found.via, 'Nominatim'); assert.equal(found.places.length, 1);
  assert.equal(found.places[0].name, 'Fixture Sushi'); assert.equal(found.places[0].rating, null);
  assert.equal(found.places[0].osm_url, 'https://www.openstreetmap.org/node/101'); assert.equal(calls.length, 3);
});

test('Google Places is opted in by key and attributes rating/count/price correctly', async () => {
  const place = { displayName: { text: 'Fixture Sushi' }, formattedAddress: 'Fixture Street', location: { latitude: 50.08, longitude: 14.42 }, rating: 4.5, userRatingCount: 42, priceLevel: 'PRICE_LEVEL_MODERATE', googleMapsUri: 'https://maps.google.com/fixture', websiteUri: 'https://sushi.example.test', regularOpeningHours: { weekdayDescriptions: ['Monday: 11:00-22:00'] } };
  const client = createResearchClient({ config: () => ({ googlePlacesKey: 'fixture-places' }), fetch: async (url, options) => {
    assert.equal(url, 'https://places.googleapis.com/v1/places:searchText'); assert.equal(options.headers!['x-goog-api-key'], 'fixture-places');
    assert.equal(options.redirect, 'error');
    const body = JSON.parse(options.body!);
    if (body.textQuery === 'Fixture City') { assert.equal(body.pageSize, 1); assert.equal(options.headers!['x-goog-fieldmask'], 'places.location'); }
    else { assert.equal(body.pageSize, 10); assert.equal(body.locationBias.circle.radius, 1500); }
    return response(url, { places: [place] });
  } });
  const found = await client.findPlaces({ query: 'sushi', near: 'Fixture City', limit: 99 });
  assert.equal(found.places[0].rating, 4.5); assert.equal(found.places[0].rating_source, 'Google Maps'); assert.equal(found.places[0].user_rating_count, 42);
  assert.equal(found.places[0].price_level, 'PRICE_LEVEL_MODERATE'); assert.match(found.attribution, /Google Maps/);
  assert.equal(shapeGooglePlaces([{ ...place, rating: undefined }])[0].rating_source, null);
});

test('safeFetch POST and headers retain SSRF protection and never forward credentials or bodies across origins', async t => {
  const calls: { host: string; auth?: string; body: string; method?: string }[] = [];
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    calls.push({ host: req.headers.host!, auth: req.headers.authorization, body, method: req.method });
    if (req.url === '/private') { res.writeHead(307, { location: 'http://127.0.0.1/' }); res.end(); }
    else if (req.url === '/redirect') { res.writeHead(307, { location: `http://other.fixture.test:${(server.address() as any).port}/done` }); res.end(); }
    else { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); }
  }).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); delete process.env.SWARM_FETCH_TEST_HOSTS; });
  process.env.SWARM_FETCH_TEST_HOSTS = 'site.fixture.test=127.0.0.1,other.fixture.test=127.0.0.1';
  const base = `http://site.fixture.test:${(server.address() as any).port}`;
  const options: SafeFetchOptions = { maxBytes: 1000, method: 'POST', headers: { authorization: 'Bearer fixture' }, body: 'fixture-body' };
  await safeFetch(`${base}/done`, options); assert.equal(calls[0].body, 'fixture-body'); assert.equal(calls[0].auth, 'Bearer fixture');
  await assert.rejects(safeFetch(`${base}/private`, options), /private/);
  await assert.rejects(safeFetch(`${base}/redirect`, { ...options, redirect: 'error' }), /unexpected redirect/);
  await safeFetch(`${base}/redirect`, options);
  assert.equal(calls.at(-1)!.auth, undefined); assert.equal(calls.at(-1)!.body, ''); assert.equal(calls.at(-1)!.method, 'GET');
});

test('CORE tools remain direct in large catalogs and the CLI MCP manifest, with read effects and useful activity summaries', async t => {
  const { assembleToolCatalog } = await import('../server/src/agent/tool-catalog.js');
  const { TOOLS, toolMap, activityFor, functionSchemas } = await import('../server/src/agent/tools.js');
  const { prepareCliRequest } = await import('../server/src/cli/responses.js');
  const { db } = await import('../server/src/db.js');
  after(() => db.close());
  const all = [...TOOLS.map(t => ({ type: 'function' as const, name: t.name, description: t.description, parameters: t.parameters })), ...Array.from({ length: 200 }, (_, i) => ({ type: 'function' as const, name: `fixture_${i}`, parameters: { type: 'object' } }))];
  const core = assembleToolCatalog(all).tools;
  const manifest = prepareCliRequest({ input: [], tools: core }, true).nativeTools;
  for (const name of ['fetch_url', 'search_web', 'research_web', 'find_places']) {
    assert.ok(core.some(t => t.name === name), name); assert.ok(manifest.some((t: any) => t.name === name), name); assert.equal(toolMap.get(name)!.effect, 'read');
  }
  const { createBot } = await import('../server/src/bots.js');
  const { selectCli, setCliRuntime } = await import('../server/src/cli/store.js');
  const { nativeWebSearchEnabled, nativeWebSearchForTurn } = await import('../server/src/cli/native-web-search.js');
  const { saveAccountPreferences } = await import('../server/src/settings.js');
  const { setOverride } = await import('../server/src/lib/flags.js');
  const { setBotBilling, planBilled } = await import('../server/src/agent/binding.js');
  const { withUsage } = await import('../server/src/usage-context.js');
  const { serverTools } = await import('../server/src/lib/llm.js');
  const owner = 'research-manifest-fixture';
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(owner, 'research@example.test', 'Research fixture', Date.now());
  const bot = createBot(owner, { name: 'Research fixture', isPrimary: true });
  const offered = (ctx?: { userId: string; depth: number; roomId?: string }) => functionSchemas(bot.id, ctx);
  const checkSearch = (enabled: boolean, ctx?: { userId: string; depth: number; roomId?: string }) => {
    const schemas = offered(ctx);
    assert.equal(schemas.some(t => t.name === 'search_web'), enabled);
    const research = schemas.find(t => t.name === 'research_web')!;
    assert.ok(research); assert.equal((research.parameters.required as string[]).includes('urls'), !enabled);
    assert.equal('queries' in (research.parameters.properties as object), enabled);
    for (const name of ['fetch_url', 'find_places']) assert.ok(schemas.some(t => t.name === name));
    const cliManifest = prepareCliRequest({ input: [], tools: schemas }, true).nativeTools;
    assert.equal(cliManifest.some((t: any) => t.name === 'search_web'), enabled);
    assert.deepEqual(cliManifest.find((t: any) => t.name === 'research_web').parameters, research.parameters);
    return research;
  };
  selectCli(owner, null); saveAccountPreferences(owner, { apiApprovalLevel: 'every_action' });
  assert.deepEqual(withUsage({ userId: owner, botId: bot.id }, () => serverTools()), [], 'API without provider search retains server tools');
  await t.test('without a server search provider, search_web is not offered and research_web requires urls', () => {
    assert.equal(serverSearchConfigured(), false);
    const reader = checkSearch(false);
    assert.deepEqual(reader.parameters.required, ['question', 'urls']);
    assert.match(reader.description, /Server web search is not configured/);
    try {
      for (const mode of ['bing', 'duckduckgo']) { process.env.SEARCH_PROVIDER = mode; assert.equal(serverSearchConfigured(), true); checkSearch(true); }
      process.env.SEARCH_PROVIDER = 'typo'; assert.equal(serverSearchConfigured(), false, 'an invalid SEARCH_PROVIDER is unconfigured'); checkSearch(false);
      process.env.SEARCH_PROVIDER = 'none'; process.env.BRAVE_SEARCH_API_KEY = 'manifest-brave-fixture'; checkSearch(true);
    } finally { process.env.SEARCH_PROVIDER = 'none'; process.env.BRAVE_SEARCH_API_KEY = ''; }
  });
  process.env.BRAVE_SEARCH_API_KEY = 'manifest-brave-fixture';
  try {
    checkSearch(true);
    await t.test('plan-billed bridge without confirmed native search keeps configured server search; supported runtime gets URL-only research', () => {
      try {
        for (const provider of ['codex', 'claude'] as const) {
          selectCli(owner, provider);
          setCliRuntime(owner, 'bridge'); // No advertised capability: an unconfirmed Connect your computer bridge.
          assert.equal(withUsage({ userId: owner, botId: bot.id }, () => planBilled()), true);
          assert.equal(nativeWebSearchEnabled(owner, bot.id), false);
          assert.deepEqual(searchProviders(researchConfig()), ['brave']);
          const fallback = checkSearch(true);
          assert.ok('queries' in (fallback.parameters.properties as object));
          setCliRuntime(owner, 'server');
          assert.equal(nativeWebSearchEnabled(owner, bot.id), true);
          const reader = checkSearch(false);
          assert.deepEqual(reader.parameters.required, ['question', 'urls']);
          assert.equal('queries' in (reader.parameters.properties as object), false);
        }
      } finally { setCliRuntime(owner, 'server'); }
    });
    for (const provider of ['codex', 'claude'] as const) {
      selectCli(owner, provider);
      assert.match(checkSearch(false).description, /Server search is unavailable.*built-in search/);
    }
    await t.test('search_web is hidden exactly when native search is passed to the CLI: not for internal runs or group turns', () => {
      assert.equal(nativeWebSearchForTurn(owner, bot.id), true); checkSearch(false);
      withUsage({ userId: owner, botId: bot.id, audience: 'internal' }, () => {
        assert.equal(nativeWebSearchForTurn(owner, bot.id), false); checkSearch(true);
      });
      withUsage({ userId: owner, botId: bot.id, audience: 'user' }, () => checkSearch(false));
      assert.equal(nativeWebSearchForTurn(owner, bot.id, 'room_fixture'), false);
      checkSearch(true, { userId: owner, depth: 0, roomId: 'room_fixture' });
      checkSearch(false, { userId: owner, depth: 0 });
    });
    // Per-bot billing overrides the account preference; approval policy is checked independently.
    setOverride(owner, 'per_bot_binding', 'on');
    setBotBilling(owner, bot.id, 'api'); checkSearch(true);
    selectCli(owner, null); setBotBilling(owner, bot.id, 'plan_codex');
    checkSearch(true); // The account asks before every action, so native search is off.
    saveAccountPreferences(owner, { apiApprovalLevel: 'standard' }); checkSearch(false);
    setOverride(owner, 'per_bot_binding', null); setBotBilling(owner, bot.id, null);
  } finally { process.env.BRAVE_SEARCH_API_KEY = ''; }
  assert.equal(activityFor('search_web').kind, 'searching_web'); assert.equal(activityFor('research_web').kind, 'reading_web');
  process.env.SEARCH_PROVIDER = 'none';
  try {
    for (const tool of RESEARCH_TOOLS.filter(t => t.name !== 'find_places')) {
      const result = await tool.impl({ query: 'fixture query', question: 'fixture question' }, {} as any);
      assert.match(result.summary!, /fixture (query|question)/); assert.doesNotMatch(result.summary!, /page text|unavailable/i);
    }
    const fetchResult = await toolMap.get('fetch_url')!.impl({ url: 'http://127.0.0.1/' }, {} as any);
    assert.match(fetchResult.summary!, /http:\/\/127.0.0.1/);
  } finally { process.env.SEARCH_PROVIDER = 'none'; }
});

test('research schemas: search_web only with server search and no native search; otherwise research_web requires urls', () => {
  for (const tool of RESEARCH_TOOLS) assert.equal(researchToolForModel(tool, { nativeSearch: false, serverSearch: true }), tool);
  for (const search of [{ nativeSearch: true, serverSearch: true }, { nativeSearch: true, serverSearch: false }, { nativeSearch: false, serverSearch: false }]) {
    assert.equal(researchToolForModel(RESEARCH_TOOLS.find(t => t.name === 'search_web')!, search), undefined);
    const reader = researchToolForModel(RESEARCH_TOOLS.find(t => t.name === 'research_web')!, search)!;
    assert.equal(reader.effect, 'read'); assert.deepEqual(reader.parameters.required, ['question', 'urls']);
    assert.equal((reader.parameters.properties as any).urls.maxItems, 5);
    assert.equal((reader.parameters.properties as any).queries, undefined);
    assert.match(reader.description, search.nativeSearch ? /built-in web search results/ : /Server web search is not configured/);
    assert.doesNotMatch(reader.description, /[\u2013\u2014]/);
    for (const name of ['find_places', 'fetch_url']) { const tool = RESEARCH_TOOLS.find(t => t.name === name); if (tool) assert.equal(researchToolForModel(tool, search), tool); }
  }
  assert.equal(serverSearchConfigured({}), false);
  assert.equal(serverSearchConfigured({ braveKey: 'fixture' }), true);
  assert.equal(serverSearchConfigured({ searchProvider: 'duckduckgo' }), true);
  assert.equal(serverSearchConfigured({ braveKey: 'fixture', searchProvider: 'typo' }), false);
});

test('routing prompt covers information, interactive exceptions, known URLs, places and citations with no long dashes', () => {
  const prompt = fs.readFileSync(new URL('../server/src/agent/prompt.ts', import.meta.url), 'utf8');
  for (const phrase of ['questions, lookups, recommendations, comparisons, news, prices and facts', 'built-in web search', 'Do not open the browser or computer', 'sign in, fill forms, book, buy, post', 'JS-only pages that fetch_url cannot read', 'when the user asks to watch', 'Never guess a domain', 'at most one find_places call', 'answer from those when they already give 5 good options', 'research_web only to fill specific gaps', 'Do not chain native search, then find_places, then research_web', 'under 20 seconds', '5 by default', 'one or two tool rounds', 'Cite every claim with a link', 'research_web urls for parallel reading without server search']) assert.ok(prompt.includes(phrase), phrase);
  assert.doesNotMatch(prompt, /[\u2013\u2014]/);
  for (const file of ['research-tools.ts', 'web-fetch-tools.ts']) assert.doesNotMatch(fs.readFileSync(new URL(`../server/src/agent/${file}`, import.meta.url), 'utf8'), /[\u2013\u2014]/);
  for (const file of ['cloudvm.ts', 'local.ts', 'orgo.ts']) {
    const source = fs.readFileSync(new URL(`../server/src/computers/${file}`, import.meta.url), 'utf8');
    assert.match(source, /search_web\/research_web and fetch_url without opening the computer/); assert.doesNotMatch(source, /Do all web work/);
  }
  const browser = fs.readFileSync(new URL('../server/src/computers/browser-tools.ts', import.meta.url), 'utf8');
  assert.match(browser, /for interactive work; for reading or researching use web search, research_web or fetch_url/);
  // The wording lives in the generator, so regenerating browser-tools.ts keeps it.
  const generator = fs.readFileSync(new URL('../scripts/gen-browser-tools.mjs', import.meta.url), 'utf8');
  const override = generator.match(/browser_navigate: '([^']+)'/)?.[1];
  assert.ok(override && browser.includes(JSON.stringify(override)), 'browser_navigate override matches the generated file');
  assert.match(generator, /DESCRIPTION_OVERRIDES\[name\] \?\? t\.description/);
  assert.doesNotMatch(generator, /[\u2013\u2014]/);
  const llm = fs.readFileSync(new URL('../server/src/lib/llm.ts', import.meta.url), 'utf8');
  assert.match(llm, /type: 'openrouter:web_search'/); assert.match(llm, /type: 'web_search'/);
});

test('no computer provider prompt says to do all web work in the browser', async () => {
  const { PROMPT, cloudvmProvider } = await import('../server/src/computers/cloudvm.js');
  const { orgoProvider } = await import('../server/src/computers/orgo.js');
  const { localProvider } = await import('../server/src/computers/local.js');
  const routing = 'For public information, use built-in web search or search_web/research_web and fetch_url without opening the computer. Use browser_* only for signing in, forms, booking, buying, posting, interactive or JS-only pages that fetch_url cannot read, or when the user asks to watch.';
  assert.ok(PROMPT.includes(routing), 'cloud computer prompt opens browser guidance with the routing rule');
  assert.ok(PROMPT.indexOf(routing) < PROMPT.indexOf('browser_navigate'), 'routing comes before browser instructions');
  for (const prompt of [PROMPT, cloudvmProvider.promptLine, orgoProvider.promptLine, localProvider.promptLine, localProvider.promptFor?.('prompt-fixture') ?? '']) {
    assert.doesNotMatch(prompt, /Do all web work/); assert.doesNotMatch(prompt, /[\u2013\u2014]/);
  }
  // Every provider variant, including ones chosen by environment at load time (Mac, desktop, browser only).
  for (const dir of ['../server/src/computers/', '../server/src/agent/', '../companion/']) {
    for (const file of fs.readdirSync(new URL(dir, import.meta.url))) {
      if (!/\.(ts|mjs)$/.test(file)) continue;
      assert.doesNotMatch(fs.readFileSync(new URL(dir + file, import.meta.url), 'utf8'), /Do all web work/, file);
    }
  }
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { FetchedResource } from '../server/src/agent/web-fetch.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-search-fixture-'));
Object.assign(process.env, { NODE_ENV: 'test', SESSION_SECRET: 'local-search-fixture', DB_PATH: path.join(temp, 'test.db'), FILES_DIR: path.join(temp, 'files'), INKBOX_TUNNEL: '0' });
const { createResearchClient, RESEARCH_TOOLS } = await import('../server/src/agent/research-tools.js');
after(() => fs.rmSync(temp, { recursive: true, force: true }));
const fixture = JSON.parse(fs.readFileSync(new URL('fixtures/research/local-pharmacies.json', import.meta.url), 'utf8'));
const args = { query: 'pharmacies', near: fixture.near, scope: 'nearby' as const, limit: 3, radius_m: 1500, open_now: true };
const response = (url: string, body: unknown): FetchedResource => ({ url, status: 200, contentType: 'application/json', body: Buffer.from(JSON.stringify(body)), truncated: false });

// Synthetic coordinates: Ginza is about 10.4 km from this fixture city centre.
const tokyoCenter = { latitude: 35.6762, longitude: 139.6503 };
const tokyoPlaces = [
  { displayName: { text: 'Fixture Ginza Sushi' }, location: { latitude: 35.6762, longitude: 139.7653 } },
  { displayName: { text: 'Fixture West Sushi' }, location: { latitude: 35.6762, longitude: 139.7053 } },
  { displayName: { text: 'Fixture Centre Sushi' }, location: { latitude: 35.6762, longitude: 139.6613 } },
];

test('Google city search makes one request and keeps relevance order including Ginza beyond 10 km', async () => {
  // Both the default scope and an explicit area must preserve the base Google behavior.
  for (const extra of [{}, { scope: 'area' as const }, { scope: 'area' as const, center: { lat: tokyoCenter.latitude, lon: tokyoCenter.longitude } }]) {
    const requests: any[] = [];
    const client = createResearchClient({ config: () => ({ googlePlacesKey: 'fixture' }), fetch: async (url, options) => {
      const body = JSON.parse(options.body!); requests.push(body);
      return response(url, { places: body.textQuery === 'Tokyo' ? [{ location: tokyoCenter }] : tokyoPlaces });
    } });
    const found = await client.findPlaces({ query: 'best sushi', near: 'Tokyo', limit: 3, ...extra });
    assert.deepEqual(found.places.map(p => p.name), tokyoPlaces.map(p => p.displayName.text));
    assert.equal(requests.length, 1, 'no paid city geocode even on a cold cache');
    assert.equal(requests[0].textQuery, 'best sushi near Tokyo');
    assert.equal(requests[0].rankPreference, 'RELEVANCE');
    assert.equal(requests[0].locationBias, undefined);
    assert.equal(requests[0].locationRestriction, undefined);
    assert.equal(found.radius_m, null, 'no implicit city radius');
    assert.match(found.instructions, /relevance/);
  }
});

test('Google area explicit radius filters distance while preserving relevance order', async () => {
  let calls = 0;
  const client = createResearchClient({ config: () => ({ googlePlacesKey: 'fixture' }), fetch: async (url, options) => {
    calls++;
    const body = JSON.parse(options.body!);
    if (body.textQuery === 'Tokyo') return response(url, { places: [{ location: tokyoCenter }] });
    assert.equal(body.rankPreference, 'RELEVANCE');
    assert.equal(body.locationBias.circle.radius, 10000);
    return response(url, { places: tokyoPlaces });
  } });
  const found = await client.findPlaces({ query: 'best sushi', near: 'Tokyo', scope: 'area', radius_m: 10000, limit: 3 });
  assert.equal(calls, 2);
  assert.deepEqual(found.places.map(p => p.name), ['Fixture West Sushi', 'Fixture Centre Sushi']);
  assert.ok(found.places.every(p => p.distance_m <= 10000));
});

test('city-scale sushi search retains five candidates outside 1.5 km by default', async () => {
  const client = createResearchClient({ config: () => ({}), fetch: async (url, options) => {
    if (url.includes('nominatim')) return response(url, [{ lat: '35.6762', lon: '139.6503' }]);
    const query = new URLSearchParams(options.body).get('data')!;
    // Synthetic city candidates, 2.2 to 6.7 km from the centre.
    const elements = Array.from({ length: 5 }, (_, i) => ({ type: 'node', id: 100 + i,
      lat: 35.6962 + i * 0.01, lon: 139.6503, tags: { name: `Fixture Tokyo Sushi ${i}`, amenity: 'restaurant', cuisine: 'sushi' } }));
    return response(url, { elements: query.includes('around:10000,') ? elements : [] });
  } });
  const found = await client.findPlaces({ query: 'sushi', near: 'Tokyo', limit: 5 });
  assert.equal(found.places.length, 5);
  assert.equal(found.radius_m, 10000);
  assert.ok(found.places.every(p => p.distance_m > 1500 && p.distance_m < 10000));
});

test('no-key nearby request returns only nearby candidates and named enrichment queries for one search round', async () => {
  const client = createResearchClient({ config: () => ({}), fetch: async url => url.includes('nominatim')
    ? response(url, [{ lat: '25.1972', lon: '55.2796' }])
    : response(url, { elements: fixture.places.map((p: any, i: number) => ({ type: 'node', id: i + 1,
      lat: p.location.latitude, lon: p.location.longitude, tags: { name: p.displayName.text, amenity: 'pharmacy' } })) }) });
  const request = { query: 'pharmacies', near: fixture.near, scope: 'nearby' as const, open_now: true, limit: 3 };
  const found = await client.findPlaces(request);
  assert.equal(found.radius_m, 1500);
  assert.equal(found.unverified_places!.length, 3);
  assert.ok(found.unverified_places!.every(p => p.distance_m <= 1500));
  const enrichment = (found as any).enrichment;
  assert.equal(enrichment.queries.length, 3);
  for (const [i, query] of enrichment.queries.entries()) {
    assert.ok(query.includes(found.unverified_places![i].name));
    assert.ok(query.includes(fixture.near));
    assert.match(query, /ratings.*opening hours/);
  }
  assert.match(found.note!, /one.*web.search.*step/i);
  assert.doesNotMatch(found.note!, /do not repeat searches/);
});

test('common amenity categories and pharmacy aliases use OSM tags without losing named business searches', async () => {
  let filter = '';
  const client = createResearchClient({ config: () => ({}), fetch: async (url, options) => {
    if (url.includes('nominatim')) return response(url, [{ lat: '25.1972', lon: '55.2796' }]);
    filter = new URLSearchParams(options.body).get('data')!;
    return response(url, { elements: [{ type: 'node', id: 1, lat: 25.1972, lon: 55.2796, tags: { name: 'Fixture' } }] });
  } });
  for (const [query, tag] of [
    ['chemist', 'amenity=pharmacy'], ['chemists', 'amenity=pharmacy'], ['24 hour pharmacy', 'amenity=pharmacy'],
    ['24-hour pharmacies', 'amenity=pharmacy'], ['pharmacies open now', 'amenity=pharmacy'], ['drugstore', 'amenity=pharmacy'],
    ['hospital', 'amenity=hospital'], ['clinics', 'amenity=clinic'], ['atm', 'amenity=atm'], ['cafes', 'amenity=cafe'],
    ['restaurant', 'amenity=restaurant'], ['supermarkets', 'shop=supermarket'], ['fuel', 'amenity=fuel'],
  ]) {
    await client.findPlaces({ query, near: fixture.near });
    const [key, value] = tag.split('=');
    assert.ok(filter.includes(`["${key}"="${value}"]`), `${query}: ${filter}`);
  }
  await client.findPlaces({ query: 'Fixture Life Pharmacy', near: fixture.near });
  assert.match(filter, /\["name"~/);
});

test('near Dubai Mall excludes Business Bay, closed and unknown hours before applying the requested limit', async () => {
  const client = createResearchClient({ config: () => ({ googlePlacesKey: 'fixture' }), fetch: async (url, options) => {
    const body = JSON.parse(options.body!);
    return response(url, { places: body.textQuery === fixture.near
      ? [{ displayName: { text: fixture.near }, location: fixture.center }]
      : fixture.places });
  } });
  const result = await client.findPlaces(args);
  assert.deepEqual(result.places.map(p => p.name), ['Fixture Mall Central', 'Fixture Mall West', 'Fixture Mall East']);
  for (const p of result.places as any[]) {
    assert.ok(p.distance_m > 0 && p.distance_m <= 1500);
    assert.equal(p.open_now, true);
    assert.equal(p.rating_source, 'Google Maps');
  }
});

test('pharmacy category search takes two serial HTTP steps without the avoidable Nominatim fallback', async t => {
  const calls: { host: string; ms: number }[] = [];
  const client = createResearchClient({ config: () => ({}), fetch: async (url, options) => {
    const start = performance.now();
    await delay(40);
    calls.push({ host: new URL(url).hostname, ms: performance.now() - start });
    if (url.includes('nominatim')) return response(url, [{ lat: String(fixture.center.latitude), lon: String(fixture.center.longitude) }]);
    const query = new URLSearchParams(options.body).get('data')!;
    return response(url, { elements: query.includes('["amenity"="pharmacy"]')
      ? fixture.places.map((p: any, i: number) => ({ type: 'node', id: i + 1, lat: p.location.latitude, lon: p.location.longitude, tags: { name: p.displayName.text, amenity: 'pharmacy' } }))
      : [] });
  } });
  const start = performance.now();
  const result = await client.findPlaces({ ...args, open_now: false });
  t.diagnostic(JSON.stringify({ elapsed_ms: performance.now() - start, serial_http_steps: calls.length, calls }));
  assert.equal(calls.length, 2, 'one geocode plus one amenity lookup, no third fallback request');
  assert.equal(result.places.length, 3);
  assert.ok(result.places.every(p => !p.name.includes('Business Bay')));
});

test('local search schema and routing request radius, live opening status and one places call first', () => {
  const tool = RESEARCH_TOOLS.find(t => t.name === 'find_places')!;
  const properties = tool.parameters.properties as Record<string, any>;
  assert.equal(properties.open_now?.type, 'boolean');
  assert.equal(properties.scope.default, 'area');
  assert.equal(properties.radius_m.default, undefined, 'radius depends on scope, never a global tight default');
  const prompt = fs.readFileSync(new URL('../server/src/agent/prompt.ts', import.meta.url), 'utf8');
  assert.match(prompt, /For places .*pharmacies.*start with.*find_places/);
  assert.match(prompt, /distance_m/);
  assert.match(prompt, /open_now=true/);
  assert.match(prompt, /Do not broaden the area/);
  assert.match(prompt, /Do not set radius_m for area queries unless the user specifies a radius/);
  assert.match(prompt, /Google ranks by relevance without a default radius/);
});

test('Google uses two bounded serial requests cold, one warm, with no detail reads and no cached live hours', async () => {
  const calls: string[] = [];
  let active = 0, peak = 0, open = true;
  const client = createResearchClient({ config: () => ({ googlePlacesKey: 'fixture-key' }), fetch: async (url, options) => {
    assert.equal(url, 'https://places.googleapis.com/v1/places:searchText');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers!['x-goog-api-key'], 'fixture-key');
    assert.ok(options.signal);
    active++; peak = Math.max(peak, active);
    await delay(10);
    active--;
    const body = JSON.parse(options.body!);
    calls.push(body.textQuery);
    if (body.textQuery === fixture.near) {
      assert.equal(options.timeoutMs, 3000);
      return response(url, { places: [{ location: fixture.center }] });
    }
    assert.equal(options.timeoutMs, 6000);
    assert.equal(body.textQuery, `pharmacies near ${fixture.near}`);
    assert.deepEqual(body.locationBias.circle, { center: fixture.center, radius: 1500 });
    assert.equal(body.rankPreference, 'DISTANCE');
    assert.equal(body.openNow, true);
    assert.equal(body.pageSize, 10, 'filter the candidate pool before taking the requested three');
    assert.match(options.headers!['x-goog-fieldmask'], /places.currentOpeningHours.openNow/);
    return response(url, { places: fixture.places.map((p: any) => ({ ...p, currentOpeningHours: { openNow: open } })) });
  } });
  const cold = await client.findPlaces(args);
  assert.equal(cold.places.length, 3);
  assert.equal(calls.length, 2);
  assert.equal(peak, 1, 'candidate bias depends on resolved anchor');
  open = false;
  const warm = await client.findPlaces(args);
  assert.equal(calls.length, 3, 'cache only the anchor, refetch current status');
  assert.equal(warm.places.length, 0);
  assert.match(warm.note!, /Fewer verified matches/);
  assert.ok(Date.parse(warm.checked_at));
});

test('OSM uses the explicit radius and never presents raw weekly hours as verified open now', async () => {
  const client = createResearchClient({ config: () => ({}), fetch: async (url, options) => {
    if (url.includes('nominatim')) return response(url, [{ lat: '25.1972', lon: '55.2796' }]);
    assert.match(new URLSearchParams(options.body).get('data')!, /around:500,25.1972,55.2796/);
    return response(url, { elements: fixture.places.map((p: any, i: number) => ({ type: 'node', id: i + 1,
      lat: p.location.latitude, lon: p.location.longitude, tags: { name: p.displayName.text, amenity: 'pharmacy', opening_hours: '24/7' } })) });
  } });
  const found = await client.findPlaces({ ...args, radius_m: 500 });
  assert.deepEqual(found.places, []);
  assert.ok('unverified_places' in found);
  assert.equal(found.unverified_places!.length, 3);
  for (const p of found.unverified_places!) {
    assert.ok(p.distance_m <= 500);
    assert.equal(p.open_now, null);
    assert.equal(p.rating, null);
  }
  assert.match(found.note!, /one web-search enrichment step/);
  assert.match(found.note!, /label missing or uncertain evidence explicitly/);
});

test('Google known coordinates skip the paid anchor lookup and rank candidates by distance', async () => {
  let calls = 0;
  const client = createResearchClient({ config: () => ({ googlePlacesKey: 'fixture' }), fetch: async (url, options) => {
    calls++;
    const body = JSON.parse(options.body!);
    assert.equal(body.textQuery, `pharmacies near ${fixture.near}`);
    assert.equal(body.rankPreference, 'DISTANCE');
    assert.deepEqual(body.locationBias.circle.center, fixture.center);
    return response(url, { places: fixture.places });
  } });
  const found = await client.findPlaces({ ...args, center: { lat: fixture.center.latitude, lon: fixture.center.longitude } });
  assert.equal(calls, 1);
  assert.equal(found.places.length, 3);
  await assert.rejects(client.findPlaces({ ...args, center: { lat: 91, lon: 55 } }), /Invalid anchor/);
  assert.equal(calls, 1);
});

test('fallback candidates outside the circle are removed and an empty result never widens the area', async () => {
  let calls = 0;
  const client = createResearchClient({ config: () => ({}), fetch: async (url, options) => {
    calls++;
    if (url.includes('overpass')) return response(url, { elements: [] });
    const parsed = new URL(url);
    if (parsed.searchParams.get('q') === fixture.near) return response(url, [{ lat: '25.1972', lon: '55.2796' }]);
    assert.equal(parsed.searchParams.get('bounded'), '1');
    // A point within the viewbox can still be outside the radius.
    return response(url, [{ osm_type: 'node', osm_id: 1, name: 'Fixture outside circle', lat: '25.209', lon: '55.292' }]);
  } });
  const result = await client.findPlaces({ ...args, open_now: false });
  assert.deepEqual(result.places, []);
  assert.equal(calls, 3, 'only the existing bounded fallback, no retries or wider search');
});

test('invalid radius and invalid anchor coordinates stop before candidate search', async () => {
  let calls = 0;
  const client = createResearchClient({ config: () => ({ googlePlacesKey: 'fixture' }), fetch: async url => {
    calls++;
    return response(url, { places: [{ location: { latitude: 999, longitude: 55 } }] });
  } });
  for (const radius_m of [0, -1, 10001, NaN, Infinity]) await assert.rejects(client.findPlaces({ ...args, radius_m }), /radius_m/);
  assert.equal(calls, 0);
  await assert.rejects(client.findPlaces(args), /area could not be found/);
  assert.equal(calls, 1);
});

test('cancellation during candidate lookup does not fall back to web search or a browser', async () => {
  let calls = 0, started!: () => void;
  const ready = new Promise<void>(resolve => started = resolve);
  const client = createResearchClient({ config: () => ({ googlePlacesKey: 'fixture' }), fetch: async url => {
    if (++calls === 1) return response(url, { places: [{ location: fixture.center }] });
    started();
    return new Promise(() => {});
  } });
  const stop = new AbortController();
  const pending = client.findPlaces(args, stop.signal);
  await ready;
  stop.abort(new Error('fixture cancelled'));
  await assert.rejects(pending, /fixture cancelled/);
  assert.equal(calls, 2);
});

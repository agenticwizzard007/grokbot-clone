# Fast public research

Information questions prefer the subscription CLI's native search (FR-A) or
provider-native API search. `fetch_url`, `find_places` and the available
`research_web` capability stay in the core catalog, so reading does not start a
computer or require tool discovery. Browser routing is reserved for interaction,
sign-in, unreadable JS-only pages and requests to watch.

Server search is unconfigured by default. `BRAVE_SEARCH_API_KEY` opts into the
paid Brave Search API. Bing HTML and DuckDuckGo HTML run only with an explicit
`SEARCH_PROVIDER=bing` or `SEARCH_PROVIDER=duckduckgo`, respectively. With a Brave
key and an explicit scraper, Brave runs first and that scraper is the fallback.
Unset, empty and `none` disable scraping. `auto` is not accepted. There are no
Tavily or Exa provider paths. API keys are read through `env.ts` and never logged.

Without a Brave key or an explicit scraper (an invalid `SEARCH_PROVIDER` counts
as unconfigured), `search_web` is not offered at all and `research_web` becomes a
URL reader whose schema requires `urls` and omits `queries`. A direct call that
still reaches `search_web` returns a tool error without making a network request:

> Server web search is not configured. Use your built-in web search if you have one; otherwise use find_places for places or fetch_url only on URLs you already have. Never guess a domain.

When FR-A confirms native search support for the selected plan and approval
policy, `search_web` is omitted from the offered catalog and CLI MCP manifest.
`research_web` is marked as a URL reader with server search unavailable: its schema requires `urls` and omits
`queries`. It complements native search without offering a second search tool.
API models with a configured server search provider retain the server search
schemas. Free `find_places` and `fetch_url` stay available in every mode.

FR-A integration: tool selection calls the shared
`nativeWebSearchForTurn(userId, botId, roomId)` helper from
`server/src/cli/native-web-search.ts`, the same value `loop.ts` sends to the CLI
as `webSearch`. It respects the pinned run's billing, approval policy and
advertised CLI capability, and is false for group turns and internal runs, so
those keep `search_web` when server search is configured. Older or unconfirmed remote
bridges and tenant workers without confirmed support retain `search_web` and
the `research_web` search schema, so configured server search remains usable.

This branch is stacked on FR-A PR #447 (branch `fr-native-search`). PR #448 keeps `main` as its base;
merge #447 first, then #448. No local approximation of the helper remains.

Search requests have a three-second provider timeout and a twelve-second
shared budget. Parsed results are capped at ten, with a bounded ten-minute
in-memory cache. HTML parsing uses parse5; redirects are unwrapped to real
URLs and challenge, empty and wholly unrelated result batches are rejected.
Failures return native-search or known-URL guidance, never browser escalation.
HTML scraping availability and quality vary by network and provider.

`research_web({ question, urls })` accepts exact public URLs from native search
results, other tools or the user. Supplying `urls` always skips server search,
even when `queries` or a search provider are configured. It deduplicates URLs,
reads up to five pages concurrently, and returns at most 1,500 passage characters
per source plus numbered citation instructions. No search key is needed.

For local places, both the routing prompt and CLI wrapper ask for one
`find_places` call first, with the requested count, landmark/address or city and
`open_now: true` when requested. `scope: nearby` is for near a landmark/address
and defaults to 1,500 straight-line meters. `scope: area` (the default) keeps
the provider's city/area behavior: OSM uses its original 10,000-meter search;
Google uses a single text search ranked by relevance with no default radius.
For city/area queries, omit `radius_m` unless the user explicitly requests a
radius. Optional `center: {lat, lon}` from the user or a previous tool skips
geocoding when an anchor is needed; coordinates must not be guessed. Replies
must check `distance_m` when a radius applies and never expand it to fill the count.
When ratings or hours are requested, enrich the returned named candidates and
exact branches with one web-search step: batch queries in parallel where the
provider supports it, or use one combined query. Swarm MCP callbacks are
serialized, so individual MCP searches are not a parallel enrichment step.
Then answer with the requested count of nearby results, sourced ratings/hours
and explicit uncertainty for missing or unverified evidence. Never label
weekly hours or snippets alone as verified open now. The intended flow is at
most three model rounds: places, enrichment, answer. The 20-second live target
remains a post-deploy check, not a measured end-to-end guarantee.

The `browser_navigate` description is a Swarm override applied by
`scripts/gen-browser-tools.mjs` (`DESCRIPTION_OVERRIDES`), so regenerating
`server/src/computers/browser-tools.ts` keeps it.

When `urls` is omitted, the full API schema can search one to three queries
concurrently if server search is configured; otherwise it returns the same
configuration error. Page reads get at most six seconds and share the
twelve-second deadline with searches. Partial results preserve page failures
separately from unverified search snippets. This bounds tool time; it does not
establish end-to-end model response p50 latency.

Without a Google key, `find_places` geocodes with Nominatim and queries nearby
OSM amenities with Overpass. A small category table covers pharmacy (including
chemist and 24-hour pharmacy), hospital, clinic, ATM, cafe, restaurant,
supermarket and fuel. Brand/name queries retain literal name matching.
Overpass failure or empty results falls back to bounded Nominatim
search. Nominatim requests use a contact User-Agent, a process-wide queue with
at least one second between starts, and cached geocodes. OSM results include
available address, cuisine, website, hours, coordinates and map links, sorted
by proximity after enforcing the radius. Missing data and ratings remain null.
OSM weekly hours do not verify current status; an open-now request returns these
candidates separately as `unverified_places`, with no confirmed `places`.
The response includes named `enrichment.queries` for the next web-search step.
No Google key is needed or added for this flow. An existing
`GOOGLE_PLACES_API_KEY` opts into Places API (New) Text Search.
Google area queries preserve provider relevance order and make one text-search
request even on a cold cache, with no geocode, location bias or distance cutoff.
Their `center`, `radius_m` and `distance_m` are null. If an area query explicitly
specifies `radius_m`, the tool resolves an anchor and filters by distance while
preserving relevance order. For `scope: nearby`, Google resolves the anchor,
uses a location bias and DISTANCE ranking, then enforces the radius and sorts
by distance locally. Both modes include live opening status, ratings and review
counts in the search response. Only the anchor is cached, never current hours.
A nearby or explicit-radius query takes two dependent HTTP steps on a cold
cache, or one when coordinates are supplied or cached.
No per-place detail reads or automatic browser retries are added. The existing
twelve-second overall deadline still applies.

Every request uses `safeFetch`, with DNS/IP SSRF checks, bounded response sizes
and run cancellation. Keyed API calls refuse redirects and put credentials in
headers. Other cross-origin redirects strip custom headers and request bodies.
Activity summaries contain queries or URLs, never fetched page text.

Run the fixture checks with:

```sh
node --import tsx --test --test-concurrency=1 tests/local-search.test.mts tests/local-search-turn.test.mts tests/research-tools.test.mts tests/native-search.test.mts tests/cli-tool-manifest.test.mts
npm run typecheck
npm run build
```

`local-search-turn.test.mts` runs the actual API turn loop and Codex CLI adapter
with a scripted model, an isolated fixture account, and no Google key. It counts
model decisions separately from CLI generations, asserts one places call plus
one combined enrichment search, and checks three nearby results with explicit
uncertainty. The comparison script uses the routing paragraph saved from
`de5cfd2f`: broad search, places, then individual enrichment. Its six model
decisions versus three for the guided script illustrate the flow; they are not
a reconstruction of the reported live turn or a prediction of model behavior.

The manual live smoke is separate from CI, ignores paid keys and leaves scraping
off unless explicitly selected:

```sh
node --import tsx scripts/research-smoke.mts
# Explicit scraper diagnostics only:
SEARCH_PROVIDER=bing node --import tsx scripts/research-smoke.mts
SEARCH_PROVIDER=duckduckgo node --import tsx scripts/research-smoke.mts
```

It saves timings, provider responses and the digest under
`.context/research-smoke/`. The single workspace run before Addendum 2 on
2026-12-07 measured research at 6.218 s, places at 0.564 s (Overpass HTTP 502),
and DDG at 0.052 s (HTTP 202, zero results). Bing returned HTTP 200 with ten
parseable results in 0.168 s, but those results were unrelated to the sushi
question. These findings led to the relevance rejection and Nominatim fallback
covered by subsequent fixture tests. The new default, URL-only mode and routing changes have been verified with
fixtures rather than another live run; this smoke does not certify useful answers or the
under-20-second response target.

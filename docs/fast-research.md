# Fast public research

Information questions use provider-native search when available, otherwise
`search_web` or `research_web`, then `fetch_url` for known source URLs. These
four tools, including `find_places`, are always in the core catalog and native
CLI MCP manifest. They run on the server without starting a computer. Browser
routing is reserved for interaction, sign-in, unreadable JS-only pages and
requests to watch.

`search_web` tries configured Brave, Tavily and Exa providers in that order,
then Bing HTML and DuckDuckGo HTML. Optional keys are read through `env.ts`:
`BRAVE_SEARCH_API_KEY`, `TAVILY_API_KEY`, `EXA_API_KEY`. No paid provider is
called without its key. `SEARCH_PROVIDER=auto` is the default; `bing` and
`duckduckgo` restrict the scraper fallback, and `none` disables scraping while
preserving explicitly keyed providers. Invalid overrides fail clearly.

Search requests have a three-second provider timeout and a twelve-second
shared budget. Parsed results are capped at ten, with a bounded ten-minute
in-memory cache. HTML parsing uses parse5; redirects are unwrapped to real
URLs and challenge, empty and wholly unrelated result batches are rejected.
Failures return native-search or known-URL guidance, never browser escalation.
HTML scraping availability and quality vary by network and provider.

`research_web` searches one to three queries concurrently, reads up to five
distinct result URLs concurrently, and returns at most 1,500 passage characters
per source plus numbered citation instructions. Page reads get at most six
seconds and share the twelve-second deadline with searches. Partial results
preserve page failures separately from unverified search snippets. This bounds
tool time; it does not establish end-to-end model response p50 latency.

`find_places` geocodes with Nominatim and queries nearby OSM amenities with
Overpass. Overpass failure or empty results falls back to bounded Nominatim
search. Nominatim requests use a contact User-Agent, a process-wide queue with
at least one second between starts, and cached geocodes. OSM results include
available address, cuisine, website, hours, coordinates and map links, sorted
by proximity. Missing data and ratings remain null. `GOOGLE_PLACES_API_KEY`
explicitly opts into paid Places API (New) Text Search, with ratings and review
counts attributed to Google Maps.

Every request uses `safeFetch`, with DNS/IP SSRF checks, bounded response sizes
and run cancellation. Keyed API calls refuse redirects and put credentials in
headers. Other cross-origin redirects strip custom headers and request bodies.
Activity summaries contain queries or URLs, never fetched page text.

Run the fixture checks with:

```sh
node --import tsx --test --test-concurrency=1 tests/research-tools.test.mts tests/native-tool-discovery.test.mts tests/cli-tool-manifest.test.mts tests/live-activity.test.mts tests/readiness-kk.test.mts tests/openrouter.test.mts
npm run typecheck
npm run build
```

The manual live smoke is separate from CI and always uses free providers:

```sh
node --import tsx scripts/research-smoke.mts
```

It saves timings, provider responses and the digest under
`.context/research-smoke/`. The explicitly requested single workspace run on
2026-12-07 measured research at 6.218 s, places at 0.564 s (Overpass HTTP 502),
and DDG at 0.052 s (HTTP 202, zero results). Bing returned HTTP 200 with ten
parseable results in 0.168 s, but those results were unrelated to the sushi
question. These findings led to the relevance rejection and Nominatim fallback
covered by subsequent fixture tests. Those corrections have not been rerun
against the live network; this smoke does not certify useful answers or the
under-20-second response target.

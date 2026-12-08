# Bot page validation, fix round 1

Source and test tree: `c07137aa0ed271720fd0492c3c4e8618073f7860`. Base: `bb9c81fcac7f0462928066fa4cf3bbe435ee0faa`. The following evidence commit changes only this validation record. All runs use local disposable fixtures, DEV_LOGIN and local Playwright. No live account, sign-in or deployment was used.

| Command | Head | Base |
| --- | --- | --- |
| `npm run test:bot-page-layout` | 616/616 | 0/616 |
| Base original `layout-alignment-ui.mjs` against head | 330/416, same 86 failures | 330/416 |
| Head `node tests/layout-alignment-ui.mjs` | 330/416, same 86 failures | 330/416 |
| `node --import tsx tests/navigation-every-route-ui.mjs` | 960/960 cases, 981 PASS records | 100 passed, then 10 size/theme aborts |
| `node tests/bot-details-ui.mjs` | 0, abort | 0, same abort |
| `node tests/bot-identity-overflow-ui.mjs` | 0, abort | 0, same abort |
| `node tests/bot-settings-deep-link-ui.mjs` | 0/5 | 0/5 |
| `node tests/paper-bots-ui.mjs` | 4 passed, then abort | 4 passed, same abort |
| `node tests/paper-bots-actions-ui.mjs` | 0, abort | 0, same abort |
| `node tests/mobile-layout.mjs` | 0, abort | 0, same abort |
| `npm run test:layout-shift` | 4/4 unit tests; 68/73 browser checks | 4/4 unit tests; 65/73 browser checks |
| `npm run test:client-defaults-ui` | Pin bootstrap 204/208 | Pin bootstrap 204/208 |
| Selected bot default snapshots | 60/60 reviewed, tokens unchanged | 60/60 pin captures |
| Long role check | 14/14 | Not run |
| `npm run typecheck` | PASS | PASS |
| `npm run build` | PASS | PASS |

## Reproduction and proof

Full head/base command logs and compact case records are under [validation/](validation/). [counts.json](validation/counts.json) records commands, exit codes, counts, exact base revision and the alignment script SHA256. A zero PASS-record count on an aborted legacy suite is not a successful run.

- The new matrix uses widths 320, 390, 768, 900, 979, 1024 and 1280, both themes, and primary, setup and room bots. The sidebar stays open above 760. `BOT_PAGE_ROOT=/dev/shm/bpl-r1-base npm run test:bot-page-layout` runs the same audit against untouched base. Set `BOT_PAGE_REPORT` to choose its JSON output. All 616 base cases fail; absent required geometry fails explicitly.
- The original base alignment script ran against head using `LAYOUT_ROOT=/home/vercel-sandbox/grokbot-clone node /dev/shm/bpl-r1-base/tests/layout-alignment-ui.mjs`. Head's checked-in script is byte-identical to that script. Both head runs have exactly the same 86 failing route views as base, with no new failing views. The added bot-navigation and viewport exemptions are removed. The existing Tasks-page rule from base is unchanged.
- Navigation ran with `TMPDIR=/dev/shm NAV_WORKERS=6 node --import tsx tests/navigation-every-route-ui.mjs`. Default concurrency is two contexts. It completes all 960 cases plus roster recovery and other ancillary checks, for 981 PASS records. Base aborts after 100 successful route cases because its runs fixture returns `{}`. The repaired fixture supplies runs/events arrays, a model-default ID, and classifies HEAD as a read. The mutation assertion is unchanged.
- Run `node docs/design/bot-page/validation/role-overflow.mjs` for the 14 long-role cases. It uses an unbroken 40-character role and asserts every painted text line stays inside the identity lane.
- Snapshot verification selected only the 15 bot routes listed in the PR and reviewed-views.json, at 390/1280 and both themes. A temporary `CLIENT_BASELINE_SPEC` sets `routeViews` to 60 for that selected run; the committed 208-view spec, pinned commit, tokens and tolerances remain unchanged. `CLIENT_ROUTES` selects those routes. The exact 60 reviewed keys are in [reviewed-views.json](validation/reviewed-views.json). Pin capture and reviewed comparison both pass 60/60.

## Pre-existing failures

Each item below has matching head/base logs in `validation/head/` and `validation/base/`.

- Alignment: the existing Tasks waiting-banner checks and sidebar usage-card geometry fail on 86 of 416 route views. The default suite then fails while loading its dashboard fixture with `Cannot access 'uiConfigService' before initialization`. The cross-checkout original-script run ends at the 86 enforced route failures. The failed route sets are identical across all three runs.
- Bot details: the legacy routine-switch selector times out. Bot identity: the legacy `.bot-detail-identity p` selector times out. Both selectors already fail on untouched base. The new bot matrix and long-role audit exercise the replacement header.
- Bot settings deep links: all five widths wait for the bot heading inside the settings body, although the shared shell owns it. The full navigation suite and new matrix exercise the actual routes and header.
- Paper Bots: four checks complete before the old tab-label expectation fails. Paper Bots actions: the existing Learning label intercepts checkbox clicks. Mobile layout: its initial visible-sidebar expectation fails on the phone layout.
- Layout shift: head passes 60/64 CLS cases; base passes 57/64. Both pass seven of eight typing checks and the static check, plus all four unit tests. All four remaining CLS failures are app Settings at 1280 in both themes, cold and navigation, at 0.0266. Both also flag two scrollbar `data-scrolling` mutations while typing phone bot instructions, with zero shifts. The scroll owner changes from the old settings body to the shared shell. There are no new failed cases on head.
- Full client defaults: both commands stop during the unchanged pinned baseline bootstrap at 204/208. The four `chat-error` views time out, so the full actual comparison is not reached. The 60 intended bot views are separately captured and verified successfully.

## Evidence retention

The original before captures came from `008febd53e3d42917037d5f07a745e6a0a1f1814`. The 19 retained `compare/` PNGs contain before, design where available, and after. Artifacts retains 390, 1024 and 1280; every other route retains 1024. Standalone before/after duplicates are removed. There are 22 compressed PNG frames with corresponding self-contained HTML artboards. All design files and proof logs together remain below 4,000,000 bytes.

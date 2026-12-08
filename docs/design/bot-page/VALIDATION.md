# Bot page validation

Round 2 uses disposable local fixtures and local Playwright. Base is `9d4b2ad6f357bd6f6e9312c3b14b2fd433f2cc48`. The branch was rebased onto this main commit before the final rerun. The merge changes server citation handling; its frontend tree and these UI test scripts are identical to the prior base. No live account is used.

## Results

The final counts are recorded in [counts.json](validation/counts.json). Full command logs and case records are gzip compressed in [validation/head](validation/head) and [validation/base](validation/base). The source fingerprint covers the changed application and test files listed in [source-files.json](validation/source-files.json).

| Command | Head | Base |
| --- | --- | --- |
| `npm run test:bot-page-layout` | 1066/1066 | 0/1066 |
| Base original `tests/layout-alignment-ui.mjs` | 330/416 | 330/416 |
| `node --import tsx tests/navigation-every-route-ui.mjs` | 960/960 | 100 completed, 10 contexts fail |
| `node tests/paper-bots-ui.mjs` | 6 passed before Saved reports assertion | 4 passed before obsolete tab assertion |
| Base paper test with only its obsolete tab inventory corrected | Same failure comparison | 6 completed: 5 passed, 1 existing split label; then Saved reports assertion |
| `node tests/paper-bots-actions-ui.mjs` | 0 completed, Learning checkbox intercepted | 0 completed, Learning checkbox intercepted |
| `npm run test:layout-shift` | Units 4/4, browser 68/73 | Units 4/4, browser 67/73 |
| `npm run test:client-defaults-ui`, selected bot views | 60/60 | 28/60 against the original pin and reviews |
| `npm run typecheck` | Pass | Pass |
| `npm run build` | Pass | Pass |

## Contracts

The bot matrix covers primary, setup and room bots plus Working and Needs you live states, at 320, 390, 768, 900, 979, 1024 and 1280 in both themes. Geometry is required, with explicit failures for absent elements. It checks the shared grid, intrinsic tab widths, the first icon edge, one row, exact overflow inventory, active visibility, every visible label and menu item, keyboard movement and focus return, control sizes, single h1, cards, resize and sidebar toggles. It opens Settings disclosures and selects the library collection and view controls. At 390 and 1024 it compares computed normal and selected styles across all secondary navigation families.

The alignment script is byte identical to main. Its original Outside viewport and equal segmented width assertions remain unchanged. PriorityNav owns a row wrapper, an anchored menu and a clipped zero-scale measuring row. The original viewport assertions pass for all actual tab controls; the dedicated matrix checks that the inner controls have intrinsic widths. The 86 failing views match base exactly, with no added or removed failures. See [alignment-failed-views.json](validation/alignment-failed-views.json).

## Existing failures

- Alignment: the same 86 route views fail on base and head. These include sidebar usage-card geometry and existing Tasks waiting-banner checks. No exemptions were added.
- Base navigation reaches 100 cases before the ten width/theme contexts stop on bot details. The fixture returns an invalid runs payload, causing `Cannot read properties of undefined (reading 'length')`. The PR supplies valid fixture arrays and guards the runs response. The head suite exercises all details and settings routes.
- Paper bots: the original base test expects obsolete tab labels. The head test checks the visible row plus all More items. To compare the next assertion, a temporary base test changes only the old tab inventory to the existing base labels. Both then reach the obsolete `Saved reports` expectation, while the app already labels this entry `Artifact library` on main. The compatible base run also records a split `Received` label on Activity; head fixes that label.
- Paper actions: the existing Learning label intercepts the checkbox action. The head and base logs identify the same control.
- Layout shift: head passes 60/64 CLS screens, base passes 58/64. Both fail the four global Settings cases at 1280 with CLS 0.0266. Base also fails both phone Setup cold loads at 0.011; head resolves those. Typing is 7/8 on head and 8/8 in the full base run; static checks pass on both. A focused rerun on the same base reproduces the phone instructions typing failure at 7/8: two `data-scrolling` attribute changes, without a layout shift or moved control. Head records those mutations on `.shell-content`, base on `.pb-bot-settings__body`, consistent with the page scroll container change. The failure is timing dependent. See `validation/base/layout-shift-focused.log.gz`.
- Base bot snapshots: 32 of the 60 selected views differ from its older pinned commit. The PR reviews exactly 60 bot views, with 56 added entries and four replacements. All other baseline bytes, tokens, tolerances and the pinned commit remain unchanged. [reviewed-views.json](validation/reviewed-views.json) lists the exact keys.

## Reproduction

Use `TMPDIR=/dev/shm` for scratch. The base matrix runs the same test with `BOT_PAGE_ROOT=/dev/shm/bpl-r2-base`; `BOT_PAGE_WORKERS=3` only changes scheduling. The head uses the default two workers. The original alignment command is:

```sh
LAYOUT_ROOT=/home/vercel-sandbox/grokbot-clone node /dev/shm/bpl-r2-base/tests/layout-alignment-ui.mjs
```

`LAYOUT_ROOT` selects the app checkout and bypasses the separate dashboard fixture bootstrap, whose pre-existing initialization error was already recorded in Round 1. This still runs all 416 route views. Navigation uses `NAV_WORKERS=6` on head; base retains its original scheduling.

Snapshot validation uses a temporary `CLIENT_BASELINE_SPEC` with `routeViews: 60`, `CLIENT_OUTPUT=.context/bpl/r2-snapshots` and `CLIENT_ROUTES` selecting the 15 bot routes. It preserves the committed 208-view specification and the `629f0abd7c354dff241234635f911e1bfed62384` pin. The base comparison uses its original review specification and `CLIENT_ROOT=/dev/shm/bpl-r2-base`.

The focused base timing check uses `LS_VIEWS=390-light LS_SCREENS=settings node tests/layout-shift-ui.mjs`; it still runs all eight typing cases. Its results supplement, rather than replace, the full base counts. The compatible Paper script patch is retained in `validation/base/paper-bots-compatible.patch.gz`.

The copy audit follows 70 rendered component modules and finds no requested typographic punctuation in UI string nodes. Its file inventory is in [copy-audit.json](validation/copy-audit.json).

## Evidence

There are 26 self contained HTML artboards and matching compressed PNG frames, including open More menus at 768 and 390 in both themes. The 19 retained comparisons contain before, design where available, and after: Artifacts at 390/1024/1280 and every other route at 1024. All 51 standalone after captures remain in ignored `.context/bpl/evidence/after`; original before captures remain in `.context/bpl/evidence/before`. The committed folder contains no duplicate before/after PNGs and stays below 4,000,000 bytes.

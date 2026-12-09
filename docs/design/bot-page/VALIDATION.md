# Bot page validation

Round 3 uses only disposable local fixtures, DEV_LOGIN and local Playwright. Base is `9d4b2ad6f357bd6f6e9312c3b14b2fd433f2cc48`. The branch includes latest main `5a324ef00fe74c0a6798a5f0c5884183dd90bdf1`. Its frontend and original UI test sources are unchanged from the comparison base. Application/test source is `aecdd58969728629890c8a5928227f833a43caab`; the final commit adds validation documentation only. No live account is used.

## Round 4

Head `3de574280` (full SHA in [round4/counts.json](validation/round4/counts.json)) still contains main `5a324ef00fe74c0a6798a5f0c5884183dd90bdf1`. Every check below ran again on that commit; the commit after it adds only this documentation. Logs are compressed in [validation/round4](validation/round4).

| Command | Head | Base |
| --- | --- | --- |
| `npm run test:bot-page-layout` | 1066/1066 | 0/1066 (Round 3) |
| `npm run test:bot-page-accessibility` | 190/190: axe 160/160, Setup keys 10/10, Settings keys 10/10, Tasks filter keys 10/10 | Setup keys 10/10, Settings keys 0/10, Tasks filter keys 0/10 (stops at Home; arrows and one Tab stop pass) |
| `npm run test:bot-page-geometry` | 1/1 | 0/1 (Round 3) |
| `node tests/bot-page-heading-ui.mjs` | 16/16 | 12/16 (Round 3) |
| Base original `tests/layout-alignment-ui.mjs` | 330/416 | 330/416; same 86 failed views |
| `node --import tsx tests/navigation-every-route-ui.mjs` | 960/960 | 100 completed (Round 3) |
| `npm run test:client-defaults-ui`, bot views | 60/60 | 28/60 (Round 3) |
| `node tests/voice-status-composer-ui.mjs` | 4/4 | 4/4 |
| `node tests/hermes-experience-ui.mjs` | 7 steps, then approval-enabled review timeout | 7 steps, same timeout |
| `node tests/paper-bots-ui.mjs`, 5 runs | 6 passed each run, then Saved reports assertion; no inventory failure | Obsolete tab inventory (Round 3) |
| `node tests/artifact-svg-preview-d-ui.mjs` | Pass | |
| `npm run typecheck`, `npm run build` | Pass | Pass |

Round 4 changes:

- Copy: every ellipsis matches main exactly. The curly quote strings that tests reference (Tasks errors, synopsis, workflow empty state, team work records) match main again. The artifact preview button is named exactly `Preview <file>` as on main; its decorative type labels are drawn with generated CSS text, so axe finds no visible text outside the name.
- Tasks filter: a radiogroup with radios, aria-checked, one Tab stop and arrow selection, inside the shared secondary style. Home and End also select.
- PriorityNav overflow keeps a contiguous prefix plus the active item for every use, so Files never replaces Harness at 320.
- Bot Tasks workflow panel uses the shared card (12 px radius, 16 px padding at every width), scoped to bot pages. The four bot Tasks snapshots were re-reviewed for this padding only; see [round4/counts.json](validation/round4/counts.json).
- Room member remove buttons are 44 x 44 bordered icon buttons. Flow lanes in one row align their first content. The Needs you header status uses the attention pill.
- The paper bots inventory check waits for the tab row and More to settle before reading.

## Round 3 results

| Command | Head | Base |
| --- | --- | --- |
| `npm run test:bot-page-layout` | 1066/1066 | 0/1066 |
| `npm run test:bot-page-geometry` | 1/1 | 0/1; nine geometry failures |
| `npm run test:bot-page-accessibility, axe` | 160/160 | 150/160 |
| `Setup keyboard cases` | 10/10 | 10/10 |
| `Settings keyboard cases` | 10/10 | 0/10 |
| `node tests/bot-page-heading-ui.mjs` | 16/16 | 12/16 |
| `Base original tests/layout-alignment-ui.mjs` | 330/416 | 330/416; same 86 failed views |
| `node --import tsx tests/navigation-every-route-ui.mjs` | 960/960 | 100 completed; 10 context failures |
| `node tests/paper-bots-ui.mjs` | 6 passed, then Saved reports assertion | 4 passed, then obsolete tab inventory |
| `npm run test:layout-shift` | Units 4/4; browser 68/73 | Units 4/4; browser 66/73 |
| `npm run test:client-defaults-ui, bot views` | 60/60 | 28/60 |
| `npm run typecheck` | Pass | Pass |
| `npm run build` | Pass | Pass |

Full command logs and case records are compressed in `validation/head/` and `validation/base/`. [counts.json](validation/counts.json) records exact counts and source fingerprints. The complete accessibility command has 180 cases: 160 axe views and 20 keyboard cases, across 320, 390, 768, 1024 and 1280 in both themes. Axe scans the bot header and details/settings surfaces, closed and open overflow menus. The layout matrix retains all 1066 cases across five real status profiles and seven widths.

## Comparisons and existing failures

- Alignment: the original script is byte identical to main. Its 86 failed route views match base exactly. No assertions or exemptions changed. The semantic tablist has no independent layout box; the outer visual row owns the controls and spacing. The dedicated matrix measures every actual tab control. Chrome's accessibility tree independently confirms the tablist and its tab children.
- Base geometry: the common selectors measure header identity left 425.95, tabs left 272 and cards left 328 at 1024 with the sidebar. Content spans 640 px while the identity/actions span 566.05 px, and all seven tabs stretch beyond their intrinsic widths. Head shares left 304 and width 688, with intrinsic tabs. No redesigned-header selector is used in this check.
- Base axe: ten artifact-library views have an accessible name that omits the preview's visible type labels. Round 4 keeps main's exact name and draws those labels as generated CSS text. Head has zero critical or serious violations, including open More menus.
- Keyboard: Setup passes 10/10 on both versions. Main's Settings route navigation has six Tab stops and no arrow activation. Head keeps its navigation/button semantics and supplies the requested single selected Tab stop and automatic arrow activation. Main navigation retains its existing semantics.
- Heading scope: 16/16 focused cases verify bot Tasks uses h2/h3, global Tasks retains h3/h4, and Setup keeps its 404/500 fallback without inactive tabs. Base passes 12/16 and fails the four bot Tasks h2 cases.
- Base navigation: the invalid runs fixture crashes on details with an undefined length. The branch's existing fixture/response guards let all 960 cases complete.
- Paper bots: base's inventory still expects old tab names. A temporary base copy changes only that expected inventory and reaches the same obsolete Saved reports assertion as head. The compatible script, patch and logs are retained. Head additionally checks visible row order and the remaining menu order.
- Layout shift: head CLS is 60/64, base 58/64. The four global Settings cases at 1280 remain at 0.0266; base also fails the two phone Setup cold loads. Typing is 7/8 on head and 7/8 on base. The phone instructions check observes two scrolling-attribute mutations with zero layout shifts when it fails. This timing-dependent behavior is also reproduced in the retained focused base log on the same main commit.
- Base snapshots: 32 of 60 selected bot views differ from its older pin. The branch reviews exactly 60 bot views, with 56 additions and four replacements relative to main. This round refreshes 24 existing Tasks/Setup reviews. Other baseline values and formatting are preserved.

## Reproduction

Use `TMPDIR=/dev/shm` for scratch. `BOT_PAGE_ROOT=/dev/shm/bpl-r3-base` runs the same layout, geometry and accessibility tests on base. `BOT_PAGE_WORKERS=3` only changes matrix scheduling; head uses two workers. `A11Y_MODE=keyboard` or `A11Y_MODE=axe` selects those checks separately. Both modes run by default.

The original alignment command is `LAYOUT_ROOT=/home/vercel-sandbox/grokbot-clone node /dev/shm/bpl-r3-base/tests/layout-alignment-ui.mjs`. LAYOUT_ROOT selects the app checkout and bypasses the pre-existing dashboard fixture bootstrap error recorded in Round 1; all 416 route views still run. Navigation uses `NAV_WORKERS=4` on head; base keeps its original scheduling.

Snapshot validation uses a temporary CLIENT_BASELINE_SPEC selecting 60 route views and CLIENT_ROUTES selecting the 15 bot routes listed in the PR. The committed 208-view spec and `629f0abd7c354dff241234635f911e1bfed62384` pin remain unchanged. [round3-reviewed-views.json](validation/round3-reviewed-views.json) records the 24 refreshed reviews.

## Scope and evidence

Round 4 restores every ellipsis to main and the curly quote strings that tests reference. The Round 3 copy audit below is retained for history. See [copy-audit.json](validation/copy-audit.json).

Only Setup frames and comparisons changed this round: four HTML/PNG frames and five comparisons. There are 26 artboards/frames and 19 comparisons overall. The design folder stays below 4,000,000 bytes. Full after captures live in `.context/bpl/evidence/after/`; original before captures remain in `.context/bpl/evidence/before/`.

Round 1 and Round 2 count summaries remain compressed alongside the current proof. The previously documented Paper actions checkbox interception logs are retained; that check was not requested again in Round 3.

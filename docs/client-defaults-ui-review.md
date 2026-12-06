# Client defaults UI baseline review (GAP2)

The `3dce7eb10f29d8155bb533406e556757616e770b` pin predated several deliberate UI changes. The exhaustive comparison found **166 unexpected failures, 24 matching reviewed overrides and 18 exact matches**, across 52 routes × 2 widths × 2 themes. The old assertion stopped at the first failure, `390-light-chat`, hiding the rest.

The current pin is **`424ec86978a697c723c3526b52ed0be73674ccdc`**, the owner-reviewed #403 revision fixing chat overlap and phone sign-in spacing. It supersedes the initial `772c1026a14354d6d8fada7dbe379091fb87a2d9` candidate. There are no skipped views, tolerance increases or reviewed-difference exceptions. This PR changes no product UI files; the fixes are inherited from main through the rebase. The historical audit below compared `3dce7eb1` against main `119681f1d752627b984bc6e659f6c374da5740bf`.

The table partitions the 166 formerly failing views: each appears once. Counts include both themes. Shared header changes also appear within other groups; “header only” means every measured content node is unchanged. The intentional redesign history is retained below; the earlier acceptance of overlay behavior and empty sign-in spacing is superseded by the three #403 fixes documented afterward.

| Group | Views | Cause commit(s) | Decision / property changes |
| --- | ---: | --- | --- |
| Shared desktop header only | 8 | 398d851f (#313) | Rebaseline: Header horizontal padding 24→32px and gap 12→16px; content snapshots unchanged. |
| Phone chat/room presentation | 14 | 83322c71 (#326); cb26993d (#309); 0b248ff9 (#327) | Rebaseline: 56px header, Instrument Sans empty heading, bordered suggestions, room members in header, redesigned loading/approval/voice states and setup cards. |
| Connection notices | 4 | 83322c71 (#326); f2acb9b6 (#353) | Retain the connection-card redesign. The zero-height notice layer caused message overlap; #403 now reserves its height. Includes the two stale desktop node overrides in the historical count. |
| Desktop Bots, Tasks, Files and Setup | 14 | 83322c71 (#326); 0b248ff9 (#327); a73643c5 (#330); 398d851f (#313) | Rebaseline: Compact roster cards, workflow maps, Files entry card/upload section, Setup segmented tabs; shared desktop header spacing. |
| Setup history spacing | 4 | 398d851f (#313); 83322c71 (#326) | Rebaseline: Shared card padding, 44px summary controls and normalized history gaps; desktop Setup tabs add 8px. |
| Activity route | 4 | 38ceb636 (#331); 83322c71 (#326); 4feb7ee2 (#332) | Rebaseline: Explicit Activity URLs now show Activity instead of being redirected to Flow. Activity has stats, feed rows and handoffs. |
| Bot settings forms/footer | 24 | 398d851f (#313); 83322c71 (#326) | Rebaseline: Page-aligned Save footer, 640px desktop form, removed redundant headings, redesigned Skills/Memories/Routines and Learning sections. |
| Full-screen Settings and content | 48 | 398d851f (#313); 2ba9da7e (#311); a593bb57 (#319); 220bd5c7 (#320); 404b57a0 (#321); aba60d6e (#322); ef38b88b (#325); 83322c71 (#326) | Rebaseline: Own navigation and neutral palette, shared section/row geometry; Vault navigation, usage report, mobile pruning, connection/approval guidance and Account sign-out. Details below. |
| Tasks, Team, Goals, Reports | 32 | 398d851f (#313); 83322c71 (#326); 0b248ff9 (#327); aba60d6e (#322) | Rebaseline: Shared gutters and action groups, no reserved scrollbar gutter, cards/rows normalized, phone duplicate headings hidden, workflow maps above task boards, 44px controls. |
| Create Bot | 4 | cb26993d (#309); 398d851f (#313); 83322c71 (#326); 300864f7 (#333) | Rebaseline: Goal-first creation form and redesigned modal/phone sheet; shared Page gutter and reserved name-hint line. |
| Desktop search | 2 | 83322c71 (#326) | Rebaseline: Content-sized search panel and 8px Page gutter; 48px search header and compact results. |
| Sign-in | 4 | 404b57a0 (#321); aba60d6e (#322) | Retain readable 14px helper/disclosure copy and provider alternatives; removed duplicate divider heading shifts the centered Page. #403 removes the hidden error row that left excessive space. |
| Phone catalog/artifact controls | 4 | aba60d6e (#322) | Rebaseline: 44px search fields (+2px catalog Page) and 44px artifact controls (+4px reports Page). |


The cause assignments use `git log -S`, `git blame` and the introducing diffs, not merely the fact that a change was already on main. Historical source locations (line numbers at `119681f1`, before #403):

- Header: `web/src/styles/shell.css:110` is the exact #313 padding/gap rule. Phone chat: `web/src/styles/chat.css:393` explicitly specifies the 56px bar; `:321` and `:324` specify the new heading and suggestion cards. #326 also changes `ChatSkeleton.tsx:7`, `MembersCard.tsx`, approval-card radius and `styles/voice.css`.
- Notices: `web/src/components/ChatView.tsx:122` and `web/src/styles/load-feedback.css:14` come from `f2acb9b6` (#353). The original change deliberately overlaid the transcript to avoid displacement, but that caused the overlap corrected by #403; this behavior is not accepted by the current pin. This explains the old desktop chat-error override's transcript y=148→64 and height=698.52→728, with its contents moving accordingly.
- Bots/details: `web/src/styles/bot-details.css:11` (compact roster identity), `:108` (Setup tab track), `:173` (task controls) and `:204` (640px settings form) trace to #326; `:57` (Page-aligned footer) traces to #313. `web/src/flow/AgentWorkflowPanel.tsx` and `WorkflowPlans.tsx` were added by `0b248ff9` (#327), accounting for the taller Tasks pages. `a73643c5` (#330) adds the Bot Files upload controls in `config/LibraryTab.tsx:71`. `web/src/components/config/agent-history.css:5` normalizes history card padding and control height in #313.
- Activity: `web/src/components/DetailsPanel.tsx:68` uses the explicit routed tab; `:76` limits the automatic Flow landing to links without a tab. `git log -S 'routeFlow'` identifies `38ceb636` (#331). The old snapshot's Flow nodes disappear because an explicit Activity URL now renders the correct Activity page. Its feed/stat styles are from #326, and `4feb7ee2` (#332) adds the Tool activity section in `config/BotActivity.tsx`; these are not missing content.
- Work areas: `web/src/styles/tasks.css:3` removes the reserved scrollbar gutter; `:10` uses a shared action group; `web/src/components/config/workArea.css` normalizes row/grid spacing (#313). #326 uses a screen-reader heading when the phone shell already has the title and stacks the search/filter controls. The tiny 1px heading rectangle is intentional screen-reader-only content, not a clipped visible title. #327 adds the workflow map; #333/#349 make its first paint stable.
- Creation: `web/src/components/modals/CreateBotModal.tsx` and `create-bot.css` were introduced by `cb26993d` (#309); #313 aligns the Page, #326 redesigns the modal/phone sheet and #333 reserves the name-hint line. These are form changes, not unexplained lost controls.
- Search: `web/src/styles/search.css:1` and `:31` make the desktop panel fit its content with an 8px Page gutter (#326). Phone search still matches the old measured snapshot.
- Phone controls: `web/src/styles/mobile-readiness.css:40` sets `.pill-input` to 44px; `:124` and `:125` set artifact controls to 44px (#322). These explain the catalog Page's +2px and artifact reports Page's +4px.
- Sign-in: `web/src/styles/signin-brand.css:51` and `:96` raise helper text to 14px (#321). The changed alternative-sign-in structure and readable copy change the centered Page height. The phone field sizing/borders also follow #322. Code-entry and Join still match the old measured snapshots.

Settings deserves a separate breakdown because the shared geometry accounts for all 48 views while individual sections also changed:

| Change | Introducing commit | Source/effect |
| --- | --- | --- |
| Full-screen navigation, neutral light/dark colors, section titles, rows/cards, padding | `398d851f` (#313) | `styles/settings-reference.css:2`, `:125`, `:236`; `config/SettingsFrame.tsx:128`; desktop app sidebar/header removed, 288px Settings navigation, 736px content column, 16px card radius, 40/64px desktop and 24/40px phone vertical padding. Root token maps remain equal: these are scoped styles. |
| Vault navigation row | `220bd5c7` (#320) | `config/settingsNavigation.tsx:21`; grows Workspace navigation by one row. Native-only Mac/Phone rows from #358 are filtered out in this browser fixture. |
| Detailed usage report and Active model | `2ba9da7e` (merged by #311) | `config/UsageSection.tsx:413`, `:499`; replaces old totals rows with report/active-model sections. |
| Phone General pruning, input/disclosure sizing | `aba60d6e` (#322) | `config/AppSettings.tsx:203`; phone-only hidden keyboard/details preferences and 44px controls. |
| Account Sign out | `ef38b88b` (#325) | `config/AppSettings.tsx:901`; adds a complete sign-out section and button. |
| Messaging rows | `398d851f` (#313), `a593bb57` (#319) | `config/MessagingSettings.tsx`; shared connection rows and unified phone/account linking. |
| Connection/permission/plan/learning empty-state guidance | `404b57a0` (#321), `83322c71` (#326) | `config/AppSettings.tsx:536`, `ApprovalLevelSettings.tsx:36`, `SubscriptionSettings.tsx:328`, `LearningSettings.tsx`; explicit disconnected/unsupported states, Learning “No changes to save”, and compact empty Plan usage. |
| Bot settings Learning wrappers/footer | `398d851f` (#313), `83322c71` (#326) | `config/LearningSettings.tsx` adds Preferences/Review options sections; `BotSettingsModal.tsx` and `styles/bot-details.css` align Save with the form and remove redundant headings. Counted in the separate Bot settings group. |

## Owner review correction: three regressions fixed by #403

The previous review was too broad: intentional header/typography changes and exact selected-node geometry did not establish that overlapping controls or the sign-in gap were acceptable. The 59→56px header, Instrument Sans heading and bordered suggestions remain intentional, but the three defects below are real regressions. The current baseline includes their fixes in **`424ec86978a697c723c3526b52ed0be73674ccdc` (#403)**.

| Fixed issue | Cause | #403 fix and source |
| --- | --- | --- |
| “Connect a plan to start chatting” covered Jump to latest and transcript content | `87fc5384` (#366) put `.transcript__dock-space` inside the scroll viewport while the prompt overlaid its end. | `web/src/components/Transcript.tsx:821` moves the spacer after the viewport and jump control; `web/src/styles/model-access.css:29` keeps it non-shrinking. The transcript and jump control now end above the dock. |
| “Connection lost” overlapped the unsent bubble, especially visible in dark mode | `f2acb9b6` (#353) introduced a zero-height notice layer without reserving space for its visible content. | `web/src/components/LoadFeedback.tsx:42` measures notice height with a ResizeObserver and preserves scroll position; `web/src/styles/load-feedback.css:15` reserves that height in the transcript border. `web/src/components/ChatView.tsx:122` uses this measured notice container. |
| Roughly 50px of empty space on phone sign-in | `404b57a0` (#321) rendered an invisible validation message in `.phone-auth__error-slot` even without an error. | `web/src/components/PhoneAuth.tsx:86` renders validation feedback only when an error exists; #403 removes the reserved-slot styles from `web/src/styles/messaging.css`. |

The before screenshots use #403's immediate parent **`c88bd4029f9249d8f8d7b2f9c30356abff353bf7`**, and the after screenshots use the exact #403 revision. There are no `web/src` differences between the prior review's `119681f1` and that parent. This isolates the three fixes while retaining the actual connect prompt introduced after the original pre-program candidate.

The full 208-view re-review against the previous main capture finds **22 selected-node geometry changes and 186 exact matches**. All 22 changes follow the three fixes; root token maps remain unchanged. The complete property differences are `.context/gap2-update/review-diffs.json`. The following table lists the affected chat/sign-in routes; each width column covers **both light and dark**:

| Route | 390px | 1280px | Fix / interpretation |
| --- | --- | --- | --- |
| `chat` | Viewport/jump clearance changes; selected nodes unchanged | Page/heading geometry changes | Dock spacer moves outside scrolling content. |
| `chat-empty` | Viewport clearance changes; selected nodes unchanged | Page/heading geometry changes | Same dock fix. |
| `chat-loading` | Page height 688→554px | Page height 728→638px (−90px) | Same dock fix; injected loading state remains part of the check. |
| `chat-approval`, `chat-declined` | Viewport/jump clearance changes; selected nodes unchanged | Viewport/jump clearance changes; selected nodes unchanged | Long content determines the measured Page height; the scroll viewport and jump control are not selected nodes. |
| `chat-voice` | Viewport clearance changes; selected nodes unchanged | Page/heading geometry changes | Same dock fix. |
| `chat-error` | Transcript Page y=56→190px (+134px) | Transcript Page y=64→148px (+84px), with reduced available height | Measured notice clearance moves the unsent bubble below the notice; dock clearance also applies. Four changed geometry views. |
| `room` | Page height 688→554px and centered headings move up | Page/heading geometry changes | Rooms share the same transcript/dock implementation. |
| `sign-in` | Page height 705.13→649.13px (−56px), centered y increases 28px | Page height also decreases 56px, centered y increases 28px | Removes the hidden validation row; four changed geometry views. |

The 22 changed geometry views are: both themes of `390-{chat-loading,chat-error,room,sign-in}` (8), and both themes of `1280-{chat,chat-empty,chat-loading,chat-voice,chat-error,room,sign-in}` (14). The other 186 snapshots match the earlier capture exactly, including `sign-in-code` and `join`. Phone `chat` demonstrates why a selected-node match alone cannot certify overlap: its content-sized Page is unchanged, while its viewport and jump control now clear the dock. The screenshots below explicitly review that behavior.

Screenshot review: all 12 before/after pairs were captured and inspected at 390×844 and 1280×900, in light and dark themes. Chat captures scroll down and back to the top, then let the scroll handlers settle so Jump to latest is captured in a stable state. The screenshot-only helper and revision manifest are `.context/gap2-update/capture.mjs` and `.context/gap2-update/revisions.json`; the tracked verifier is unchanged by this update.

All paths below are relative to **`.context/gap2-update/screenshots/`**. The full paths are also recorded in `.context/gap2-update/screenshots.json`.

| View | Before | After | Side-by-side |
| --- | --- | --- | --- |
| `390-light-chat` | `before/390-light-chat.png` | `after/390-light-chat.png` | `390-light-chat-before-after.png` |
| `390-light-chat-error` | `before/390-light-chat-error.png` | `after/390-light-chat-error.png` | `390-light-chat-error-before-after.png` |
| `390-light-sign-in` | `before/390-light-sign-in.png` | `after/390-light-sign-in.png` | `390-light-sign-in-before-after.png` |
| `390-dark-chat` | `before/390-dark-chat.png` | `after/390-dark-chat.png` | `390-dark-chat-before-after.png` |
| `390-dark-chat-error` | `before/390-dark-chat-error.png` | `after/390-dark-chat-error.png` | `390-dark-chat-error-before-after.png` |
| `390-dark-sign-in` | `before/390-dark-sign-in.png` | `after/390-dark-sign-in.png` | `390-dark-sign-in-before-after.png` |
| `1280-light-chat` | `before/1280-light-chat.png` | `after/1280-light-chat.png` | `1280-light-chat-before-after.png` |
| `1280-light-chat-error` | `before/1280-light-chat-error.png` | `after/1280-light-chat-error.png` | `1280-light-chat-error-before-after.png` |
| `1280-light-sign-in` | `before/1280-light-sign-in.png` | `after/1280-light-sign-in.png` | `1280-light-sign-in-before-after.png` |
| `1280-dark-chat` | `before/1280-dark-chat.png` | `after/1280-dark-chat.png` | `1280-dark-chat-before-after.png` |
| `1280-dark-chat-error` | `before/1280-dark-chat-error.png` | `after/1280-dark-chat-error.png` | `1280-dark-chat-error-before-after.png` |
| `1280-dark-sign-in` | `before/1280-dark-sign-in.png` | `after/1280-dark-sign-in.png` | `1280-dark-sign-in-before-after.png` |

A capture race was found separately: the old fixed 400ms wait could record the eager Tasks skeleton on `390-light-scoped-goals`/`390-dark-scoped-goals`, the board skeleton on `390-dark-scoped-tasks`, and the route skeleton on `1280-dark-bot-settings-skills` at `772c102`. Those placeholders are **not** reviewed UI differences. The first main capture also caught the route skeleton on `1280-dark-goals`, and the artifact placeholder changed the Page height on `1280-dark-scoped-reports`. The verifier now waits for `.tasks-view__inner` and for route/board/Settings/artifact skeletons to disappear, while retaining the deliberately injected chat-loading state. A fresh full baseline is captured with these waits.

The historical pre-program capture reproduced the same 166 failing views, 24 reviewed overrides and 18 exact matches against the old pin. Main at `119681f1` matched those 208 selected-node snapshots, but the owner review exposed the three defects above. The historical counts and inventory remain evidence of the earlier comparison, not approval of those defects. The current full gate uses the fixed #403 pin.

The historical inventory below accounts for all 208 views at the earlier main revision. `F` means an old unexpected failure (reviewed in the group shown), `R` a matching old reviewed override, and `=` an exact match to the old pin. Light/dark results are listed independently.

| Route | 390 light | 390 dark | 1280 light | 1280 dark | Failure group |
| --- | --- | --- | --- | --- | --- |
| bot-activity | F | F | F | F | Activity route |
| bot-files-reports | F | F | F | F | Phone catalog/artifact controls; Shared desktop header only |
| bot-files | R | R | F | F | Desktop Bots, Tasks, Files and Setup |
| bot-settings-analytics | F | F | F | F | Bot settings forms/footer |
| bot-settings-general | F | F | F | F | Bot settings forms/footer |
| bot-settings-learning | F | F | F | F | Bot settings forms/footer |
| bot-settings-memories | F | F | F | F | Bot settings forms/footer |
| bot-settings-routines | F | F | F | F | Bot settings forms/footer |
| bot-settings-skills | F | F | F | F | Bot settings forms/footer |
| bot-setup-files | = | = | F | F | Desktop Bots, Tasks, Files and Setup |
| bot-setup-harness | = | = | F | F | Desktop Bots, Tasks, Files and Setup |
| bot-setup-history | F | F | F | F | Setup history spacing |
| bot-setup-responsibilities | R | R | F | F | Desktop Bots, Tasks, Files and Setup |
| bot-setup | R | R | F | F | Desktop Bots, Tasks, Files and Setup |
| bot-tasks | R | R | F | F | Desktop Bots, Tasks, Files and Setup |
| bots | R | R | F | F | Desktop Bots, Tasks, Files and Setup |
| chat-approval | F | F | R | R | Phone chat/room presentation |
| chat-declined | F | F | R | R | Phone chat/room presentation |
| chat-empty | F | F | R | R | Phone chat/room presentation |
| chat-error | F | F | F | F | Connection notices |
| chat-loading | F | F | R | R | Phone chat/room presentation |
| chat-voice | F | F | R | R | Phone chat/room presentation |
| chat | F | F | R | R | Phone chat/room presentation |
| connect-apps | F | F | F | F | Phone catalog/artifact controls; Shared desktop header only |
| create-bot-group | = | = | F | F | Shared desktop header only |
| create-bot | F | F | F | F | Create Bot |
| first-run | = | = | F | F | Shared desktop header only |
| goals | F | F | F | F | Tasks, Team, Goals, Reports |
| join | = | = | = | = | — |
| reports | F | F | F | F | Tasks, Team, Goals, Reports |
| room | F | F | R | R | Phone chat/room presentation |
| scoped-goals | F | F | F | F | Tasks, Team, Goals, Reports |
| scoped-reports | F | F | F | F | Tasks, Team, Goals, Reports |
| scoped-tasks | F | F | F | F | Tasks, Team, Goals, Reports |
| scoped-team | F | F | F | F | Tasks, Team, Goals, Reports |
| search | = | = | F | F | Desktop search |
| settings-account | F | F | F | F | Full-screen Settings and content |
| settings-apps | F | F | F | F | Full-screen Settings and content |
| settings-computer | F | F | F | F | Full-screen Settings and content |
| settings-general | F | F | F | F | Full-screen Settings and content |
| settings-keys | F | F | F | F | Full-screen Settings and content |
| settings-learning | F | F | F | F | Full-screen Settings and content |
| settings-mcp | F | F | F | F | Full-screen Settings and content |
| settings-messaging | F | F | F | F | Full-screen Settings and content |
| settings-permissions | F | F | F | F | Full-screen Settings and content |
| settings-subscriptions | F | F | F | F | Full-screen Settings and content |
| settings-usage | F | F | F | F | Full-screen Settings and content |
| settings | F | F | F | F | Full-screen Settings and content |
| sign-in-code | = | = | = | = | — |
| sign-in | F | F | F | F | Sign-in |
| tasks | F | F | F | F | Tasks, Team, Goals, Reports |
| team | F | F | F | F | Tasks, Team, Goals, Reports |


The check measures visible layout primitives, shell/sidebar, composer/input, phone tabs and h1/h2 nodes: bounding rectangles, fonts, backgrounds, padding, gap, radius and root CSS variables. It is not a pixel-by-pixel screenshot test, and unselected inner content is outside its coverage. The screenshots support the geometry review; they do not expand that coverage.

The runner now saves every actual snapshot, accumulates per-view assertion/navigation failures, prints every failed view with all changed properties, and exits nonzero if any view fails. It also rejects unknown route filters and an incomplete configured default matrix. `comparison.json` records `total`, `passed`, `failed`, `matched`, `reviewed`, `failures` and successful `views`. Failed views have screenshot paths; `CLIENT_SCREENSHOTS=1` also captures successful and baseline views. Screenshots are kept under `.context/`.

Reproduce the current gate with `npm run test:client-defaults-ui`. Use `CLIENT_OUTPUT` to keep independent reports, `CLIENT_ROOT` to compare a separate source checkout, and `CLIENT_BASELINE_SPEC` to audit an older reviewed spec without editing the tracked pin. To compare the current source to the original pin (the #403 fixes can change the historical counts):

```sh
mkdir -p .context/gap2
git show 119681f1:tests/ui-custom/unit/client-defaults-baseline.json > .context/gap2/old-baseline.json
CLIENT_BASELINE_SPEC=.context/gap2/old-baseline.json CLIENT_OUTPUT=.context/gap2/old-pin-audit npm run test:client-defaults-ui
```

Evidence paths in the GAP2 worktree:

| Artifact | Path |
| --- | --- |
| Original full mismatch report and all before/after snapshots | `.context/gap2/original-pin.log`, `.context/ui-custom/defaults/comparison.json`, `.context/ui-custom/defaults/{baseline,actual}/` |
| Pre-program capture and per-view audit inventory | `.context/gap2/pre-program/`, `.context/gap2/review-inventory.json` |
| Superseded pre-program baseline and report | `.context/gap2/rebased/baseline/`, `.context/gap2/rebased/actual/`, `.context/gap2/rebased/comparison.json`, `.context/gap2/client-defaults-ui-final.log` |
| Failure-continuation exercise | `.context/gap2/negative-check.mjs`, `.context/gap2/negative-check.log`, `.context/gap2/negative/comparison.json` |
| Historical local gates | `.context/gap2/{typecheck,build,readiness-kk,unit}.log` |
| Current #403 baseline and full report | `.context/gap2-update/defaults/{baseline,actual}/`, `.context/gap2-update/defaults/comparison.json`, `.context/gap2-update/client-defaults-ui.log` |
| Current local gates | `.context/gap2-update/{typecheck,build,readiness-kk,unit}.log`, `.context/gap2-update/gates.json` |

Current local validation after rebasing onto #403 (no CI dispatched or awaited, owner rule t243u):

| Gate | Result |
| --- | --- |
| `npm run typecheck` | PASS |
| `npm run build` | PASS |
| `npm run test:client-defaults-ui` | PASS: fresh baseline at `424ec86978a697c723c3526b52ed0be73674ccdc`; 208/208 exact branch matches, 0 reviewed overrides, 0 failures, exit 0 |
| `npm run test:readiness-kk` | PASS: 464 tests + 7 targeted tests, four browser width/theme combinations |
| Comparator/reporter tests | PASS: 41 tests |
| Before/after screenshot review | PASS: all 12 pairs (24 raw screenshots), 390 and 1280, light and dark |

The reference was regenerated from scratch under `.context/gap2-update/defaults/`. No old cache or reviewed-node override is used by the new full report. All six original PR files are retained, and this update changes only the baseline specification and review document.

Historical failure-reporting exercises (no CI dispatched or awaited, owner rule t243u):

| Gate | Result |
| --- | --- |
| Original-pin full report | Expected exit 1: all 208 checked, 166 failures with property differences, 24 reviewed, 18 matched |
| First/last-view failure injection | PASS: `390-light-chat` and `1280-dark-join` both reported with property differences, six intervening views passed, exit 1 |
| Unknown route filter | Expected exit 1 before capture |

Run the focused unit tests with:

```sh
node --import tsx --test tests/ui-custom/unit/client-defaults-compare.test.mts tests/ui-custom/unit/client-defaults-report.test.mts
```

The failure-continuation exercise uses an isolated copy of the baseline cache and changes one token in the first and last views of the eight-view `CLIENT_ROUTES=chat,join` matrix. It does not alter the reviewed baseline or the full comparison report.

# PB-P: Paper v3 redesign audit in the app code

Baseline: origin/main `ef38b88` (untouched, measured on the same VM in a detached worktree). Design source: `docs/design/paper/BUILD-SPEC.md` sections 0, 0b, 0c, 0d, 0e, 1, 2, 3 and the generator `docs/design/paper/gen/*.py`. Paper was not contacted; every reference is a local render of the generator.

## Method

- References: `python3.12 docs/design/paper/gen/render.py /tmp/paper-html`, then `node tests/pb-p-capture.mjs references docs/design/paper/build/pb-p-app/references` screenshots `#artboard` for 32 screen slugs at 390 and 1280, light and dark (the tokens sheet has no app screen). Files: `references/<slug>-<390|1280>-<theme>.png`.
- App: `node tests/pb-p-capture.mjs app <dir> [root]` starts the local seeded layout fixture (`tests/layout-fixture.mjs`, `tests/fixtures/layout.seed.mts`, placeholder data only, no live app, no real account) and captures every slug at 320, 390 and 1280, light and dark. Route and state per slug: `tests/pb-p-capture-screens.mjs`. `metrics.json` beside the images records page geometry, visible Back controls, tab bar and sidebar visibility, horizontal overflow, cut labels (rule 0.3) and dashes in visible copy (rule 0.5).
- Before: `before/<slug>-<width>-<theme>.png` (origin/main). After: `after/<slug>-<width>-<theme>.png` (this branch). Side by side: `compare/<slug>-<phone|desktop>-<theme>.png` (Paper | before | after; phone columns are 390).
- Seeded data differs from the artboards (Bots named Coordinator and Research, one room, empty transcript, nothing connected). Those differences, the phone status bar and the home indicator are not gaps.
- Images were compressed with pngquant (quality 70 to 95).

## Out of scope by owner decision

Owner steering during this run: Google sign in goes through Composio and works; no sign in or Composio code changes in this PR. The entry screens (landing, signin-code, first-run) and the Composio backed Connected apps list therefore stay exactly as on main. An entry pass was implemented on a side branch and then reverted to main in `df292e8`; the reverted files are `web/src/components/SignIn.tsx`, `web/src/components/PhoneAuth.tsx` (this keeps the Settings Messaging "Change number" flow), `web/src/components/AuthButton.tsx`, `web/src/components/FirstRun.tsx`, `web/src/styles/auth.css`, `web/src/styles/signin-brand.css`, `web/src/styles/access-apps.css` and the Connected apps section of `web/src/components/config/AppSettings.tsx`. The 25 gaps below marked OUT OF SCOPE are recorded, not changed.

## Rule checks (sections 0, 0b, 0c, 0d, 0e, 1)

| Rule | Result |
|---|---|
| 0.1 Composer height | PASS before and after: 52 desktop, 84 phone, plus 24 per line to 6 lines. |
| 0.2 Provider logo slot | PASS: 16 px slots inside their parents on every captured screen. |
| 0.3 No cut labels | Before: Tasks Bot filter select cut to "All B..." at 320 (C-tasks-1). After: 0 cut labels in `after/metrics.json` (screen reader only text excluded). FIXED. |
| 0.4 Sidebar and phone tab bar | PASS. Files is labelled Artifacts (later owner decision, #300 and #322). |
| 0.5 No dashes in copy | Before: an en dash in the Artifacts sort label (Name A to Z) and an em dash for empty dashboard cells. After: "Name A to Z" and "None"; 0 dashes in visible copy. FIXED (R-dash-1, R-dash-2). |
| 0b Copy diet | Gaps listed per screen below (D-settings-2, D-models-1, D-keys-1, D-usage-1, D-perm-1, C-bs-1). |
| 0c Back navigation | PASS: one Back per non top level phone screen. `tests/navigation-every-route-ui.mjs` looked for a Work sections "Files" tab that #322 renamed to Artifacts, so it stopped at its first step on main for every width (R-nav-1); the label is updated and the test now runs all 900 cases. |
| 0d Layout system | `tests/layout-alignment-ui.mjs`: no new issues; the remaining failures are the baseline ones (see Tests). |
| 0e Settings reference | PASS on all six Settings slugs: 288 px nav, 736 px centered column, 32 px gutters, 40 px top padding, 28/36 heading, 16 px radius groups, 64 px rows, 14/20 section labels. |
| 1 Tokens | PASS: every value in `web/src/styles/tokens.css` matches the table, light and dark. |
| 2 Secondary button | Before: tinted fill without border outside Settings. After: elevated surface with a 1 px ring outside Settings; Settings keeps the 0e neutral fill. FIXED (C-shared-6). |

## Gap list

Status: FIXED, INTENTIONAL (later owner decision, pinned test or binding rule; reason given), OUT OF SCOPE (owner decision t175u), NOT DONE.

### Shared chat chrome (chat-rest, chat-typing, chat-multiline, empty, loading, error)

| Id | Difference before | Status |
|---|---|---|
| S-1 | Phone 320 header wrapped to two rows (89 px) with the mic below. | FIXED: one 56 px row; at 360 and below the header mic hides (the composer mic starts the same call). |
| S-2 | Phone 390 header 63 px, title 16/22 500. | FIXED: 56 px, title 16/22 600, subtitle 12/16 text3. The 14 px dropdown chevron stays: INTENTIONAL, `tests/personal-assistant-header-ui.mjs` pins it. |
| S-3 | Header mic a 44 px bordered circle. | FIXED: plain icon, 44 px hit area. |
| S-4 | Desktop title 15/24 500, subtitle 13/20 text2, Details a borderless quiet button. | FIXED: 15/22 600, 12/16 text3, Details a bordered secondary button (radius 10). |
| S-5 | Phone placeholder "Message". | FIXED: "Message <Bot>" at every width, falls back to "Message" when the name does not fit. |
| B-picker-1 | Desktop picker overhung the composer by 80 px. | FIXED: right aligned directly above the composer. |
| B-picker-2 | Square focus outline in the picker search. | FIXED: rounded ring, still visible. |
| B-run-1 | Run log line 12/16 text3, no status icon. | FIXED: 14 px check, 13/18 500 text2. The label "Run log · N steps" is INTENTIONAL (`tests/paper-pbe-ui.mjs:58`). |
| B-run-2 | Steps with a 1 px rule and dots. | FIXED: 2 px soft rule and a 14 px icon per step. |
| B-run-3 | No "Needs approval" chip, title 14/20 500. | FIXED: warn chip while pending, title 15/22 600. The 44 px app logo is INTENTIONAL (`tests/approval-icons-ui.mjs:52`). |
| B-run-4 | No detail box for To and Subject. | FIXED: subtle box, radius 12, padding 12, 64 px label column. |
| B-run-5 | Dark approval card on the pane color. | FIXED: elevated background. |
| A-empty-1 | Suggestions were filled pills without icons. | FIXED: bordered cards with left aligned 18 px icons. Copy is INTENTIONAL (`tests/paper-pbe-ui.mjs:109`). |
| A-empty-2 | Title 24/600 at every width. | FIXED: 28/36 700 desktop, 24/32 700 phone. |
| A-load-1 | One centered card over three bars. | FIXED: three skeleton messages anchored to the bottom and a "Loading your chat" caption with an icon. |
| A-err-1 | Warning banner without icon or subline. | FIXED: danger banner, wifi off icon, "Connection lost", "Sends when you reconnect.", secondary Try again. |
| A-err-2 | Banner scrolled with the thread. | FIXED: pinned under the header, outside the thread. |
| A-err-3 | Subtitle stayed "Primary" offline. | FIXED: "Offline". |
| A-err-4 | Failed send shown as a pink notice. | FIXED: the user bubble gets a danger border and "Not sent. Tap to retry". |
| A-err-5 | Plan sign in again card never rendered in the error state. | FIXED: the fixture matcher in `tests/paper-pbe-states.mjs` missed the query string, the app code was correct; the extra "Sign in needed" pill is gone. |

### Voice, room, Create a Bot, navigation, search

| Id | Difference before | Status |
|---|---|---|
| B-voice-1 | Voice bar a 130 px radius 12 card. | FIXED: 52 px pill on the active fill, directly above the composer. |
| B-voice-2 | Avatar with halo, "00:00 · Listening". | FIXED: 8 px status dot, "Voice on. <Bot> is listening" plus "Replies also appear in this chat" (phone "Listening", "Replies show in this chat"); the timer stays (INTENTIONAL, `tests/stop-voice-ui.mjs:85`). |
| B-voice-3 | Mute a text button, End without icon, no level bars. | FIXED: mic off icon button, End danger pill with stop icon, level bars on desktop (still under reduced motion). |
| B-voice-4 | Composer voice button turns into a red PhoneOff during a call. | INTENTIONAL: pinned by `tests/visual-polish-ui.mjs:196` and `tests/voice-status-composer-ui.mjs:178`. |
| B-room-1 | Members and Add Bot as a strip in the page body. | FIXED: member avatars and Add Bot in the desktop header, a members icon button on phone. |
| B-room-2 | Subtitle "Group", no room tile. | FIXED: member list subtitle ("Coordinator, Research and you", phone "2 Bots, 1 person"), teal room tile on desktop. |
| B-room-3 | Typing line at the top. | FIXED: at the end of the thread with a Bot color dot. |
| B-room-4 | Placeholder "Message Project room" or "Message". | FIXED: "Message the room". |
| B-create-1 | No close button, 584 px radius 12 panel pinned to the top. | FIXED: Close button, 560 px radius 16 panel, centered. The scrim does not cover the shell header: INTENTIONAL, `tests/navigation-every-route-ui.mjs:318` and `:341` use the sidebar collapse and shell Back on `#new-bot`. |
| B-create-2 | Unequal desktop footer, filled Cancel, no icon on Start a room instead. | FIXED. |
| B-create-3 | Phone footer one row, no grabber, top radius 12. | FIXED: stacked Create Bot, Cancel, Start a room instead; grabber, Close, radius 20. |
| A-nav-1 | Account menu rows 32 px in a 220 px menu. | FIXED: 36 px rows, 248 px menu. |
| A-nav-2 | Bot subtitles as grey pills in the sidebar and drawer. | FIXED: plain 12/16 text3. |
| A-search-1 | Desktop panel fixed at 561 px. | FIXED: fits content up to a max height. |
| A-search-2 | 64 px field, 22 px text, boxed outline. | FIXED: 48 px row, 16 px text, divider, Esc hint. |
| A-search-3 | Bot rows on one line ("Project room · Group"). | FIXED: 24 px avatar, name 14/500, 12 px subtitle; no ellipsis. |
| A-search-4 | Phone title bar and boxed field with a round close button. | FIXED: borderless 48 px field row with a divider. The "Search" title bar and the close button are INTENTIONAL (shell header waited for by `tests/navigation-every-route-ui.mjs:66`, `tests/layout-alignment-ui.mjs:191`; close pinned by `tests/keyboard-chrome-ui.mjs:131`, `tests/navigation-history-ui.mjs:179`). |
| A-search-5 | Dark phone search surface elevated. | FIXED: pane. |

### Bots, Bot details, Bot settings, Tasks

| Id | Difference before | Status |
|---|---|---|
| C-shared-5 | Details and Bot settings headers lacked Paper text and the desktop Open chat button. | FIXED: desktop "Open chat" secondary button; Bot settings title "<Bot> settings" with the role. INTENTIONAL parts: Details subtitle shows the tab (`tests/ui-custom/demo-fix-1.mjs:55`); on phone the settings subtitle reads "Settings" to stay inside the 0b word budget (`tests/paper-bots-ui.mjs`). |
| C-shared-6 | Secondary buttons tinted without border. | FIXED (see rule 2). |
| C-shared-7 | Programmatic tab focus drew a clipped ring on load. | FIXED: ring only for keyboard opened pages and drawn inside the tab. |
| C-bots-1 | Phone header without "+". | FIXED: "+" (accessible name "New Bot", because tests pin a single "Create a Bot"). |
| C-bots-2 | Phone Create a Bot primary without icon. | FIXED: secondary with plus icon. |
| C-bots-4 | Desktop title "Bots". | FIXED: "All Bots". |
| C-bots-5 | Role on the bottom line. | FIXED: role under the name. |
| C-bots-6 | Room card without member count. | FIXED: "N members". |
| C-bots-7 | New room borderless. | FIXED by the secondary style. |
| C-act-1 | Runs stat card shorter than its neighbours. | FIXED: caption added, equal heights. |
| C-act-2 | Feed rows without icon or time. | FIXED: 18 px state icon and 12 px time. Title "Activity" kept: INTENTIONAL, the feed holds older items, not only today. |
| C-tasks-b1 | Open, Done, All filter content sized. | FIXED: full width on phone, 300 px on desktop, equal cells. |
| C-tasks-b2 | Extra "Tasks" header, borderless Add task. | FIXED: Add task with plus beside the filter (desktop) or full width at the end (phone). |
| C-tasks-b3 | Rows without status slot, neutral chip under the title. | FIXED: 20 px status icon slot (no completion API, so not a checkbox) and colored chip on the right. |
| C-files-1 | Artifacts entry card as a row with Open. | FIXED: 40 px icon tile, count and chevron. |
| C-files-2 | No Files header or Upload; primary Refresh. | Header added and Refresh secondary: FIXED. Upload: NOT DONE, the server has no upload endpoint (list and download only); adding one is backend work outside this pass. |
| C-files-3 | "Saved setup" disclosure not in the artboard. | INTENTIONAL: existing feature kept (no removal of later features). |
| C-setup-2 | Active and Computer pills above the sub tabs. | INTENTIONAL: `tests/active-setup-ui.mjs:80`, `tests/skip-setup-ui.mjs:124`, `tests/qa-r3-settings-ui.mjs:127`. |
| C-setup-3 | Active sub tab tinted, no track. | FIXED: desktop segmented track with raised cell, phone ink pills. |
| C-setup-4 | Empty 24 x 24 tinted box above Refine setup. | FIXED (bug). |
| C-setup-5 | Refine setup primary without icon. | FIXED: secondary with plus icon. The label is INTENTIONAL (`tests/setup-copy-ui.mjs:114`). |
| C-bs-1 | Section title repeating the tab name. | FIXED (0b rule 1). |
| C-bs-3 | Desktop form 78 px after the tab list. | FIXED: 32 px. |
| C-bs-G1 | Model field without effort and chevron. | FIXED. |
| C-bs-G3 | 320 Permissions button wrapped right aligned. | FIXED: full width on phone. |
| C-bs-K1 | Add skill primary below the list. | FIXED: secondary with plus in a Skills header. |
| C-bs-K2 | Suggested skills hidden in a disclosure. | FIXED: suggested skill card with Review skill and Not now. Rows keep Edit: INTENTIONAL, no enable or disable API. |
| C-bs-M1 | Desktop memory search 35 px without icon. | FIXED: 40 px with icon. |
| C-bs-M2 | "Add memory" without icon after More. | FIXED: "Add a memory" with plus, before More. |
| C-bs-M3 | Date only after expanding. | FIXED: source and date on every row. |
| C-bs-R1 | New routine secondary, content sized. | FIXED: primary with plus, top right desktop, full width at the end on phone. |
| C-tasks-1 | 320 Bot filter cut to "All B..." (rule 0.3). | FIXED: search and filter take full rows below 500 px. |
| C-tasks-2 | Desktop Back on the Tasks top level page. | INTENTIONAL: `tests/navigation-every-route-ui.mjs:331` and `:347` use it. |

### Settings (0e geometry passes; content and copy gaps)

| Id | Difference before | Status |
|---|---|---|
| D-settings-1 | Phone account card showed only the name. | FIXED: name and email (wraps, never cut). |
| D-settings-2 | Preferences card had two helper lines. | FIXED: one. |
| D-models-1 | Plan usage card repeated the Usage page sentence. | FIXED: "Not connected" pill text only. |
| D-models-2 | OpenRouter Connect neutral while plan Connect buttons are filled. | FIXED: primary. |
| D-models-3 | Copy over budget. | FIXED in part through D-models-1; the "Bots are set to use an API key" footer is INTENTIONAL (404b57a). |
| D-keys-1 | "Not available on this server" printed on every row. | FIXED: once, as the section footer. |
| D-keys-2 | Copy over budget. | FIXED through D-keys-1. |
| D-keys-3 | Dark API chip tinted blue inside Settings. | FIXED: the Settings scope defines a neutral subtle color. |
| D-usage-1 | Intro sentence repeating the title. | FIXED: removed; Refresh stays. The admins hint is INTENTIONAL (`tests/usage-readiness-ui.mjs:107`). |
| D-usage-2 | Phone read only Scope drawn as a bordered input. | FIXED. |
| D-usage-3 | Desktop token total as a card inside the report card. | FIXED: flat stat block (matches the phone fix in ef38b88). |
| D-perm-1 | "Ask before Bots use their computer, and device access." | FIXED: "Computer use and device access." |
| D-apps-1 to D-apps-4 | Search without icon, Sign in again hidden in Manage, Refresh status twice, Connect wrapping at 320. | OUT OF SCOPE (Composio code, owner decision). |

### Entry screens (OUT OF SCOPE by owner decision)

| Id | Difference |
|---|---|
| A-landing-1 to 8 | Missing mark and subtitle, centered wordmark, left pinned button icons, story rows without tiles, no "Works with", story padding 32, no footer links, title 28/600. |
| A-code-1 to 5 | Extra "Check your phone" label and Sent to box, error below Verify, icon on Verify, 4 px box gap and radius 8, resend line layout. |
| A-fr-1 to 8 | Order of progress and title, no radios, logo and title sizes, next card copy and icon, Continue button, progress radius and gap, desktop split layout, dark background. |

### Rule level

| Id | Difference before | Status |
|---|---|---|
| R-dash-1 | En dash in the Artifacts sort label (Name A to Z). | FIXED. |
| R-dash-2 | Em dash for empty dashboard integration cells. | FIXED: "None". |
| R-nav-1 | Navigation route test stale on the Artifacts tab, stopping at step one on main. | FIXED (test label). |

## Totals

Counted by row status in the tables above (ranges count each id): 111 gaps found. In scope 86: FIXED 81 (some with a pinned or rule bound part noted inline), INTENTIONAL in full 4 (B-voice-4, C-files-3, C-setup-2, C-tasks-2), NOT DONE 1 (C-files-2 Upload, no server upload endpoint; its header and Refresh part is fixed). OUT OF SCOPE by owner decision 25 (A-landing-1 to 8, A-code-1 to 5, A-fr-1 to 8, D-apps-1 to 4).

## client-defaults pin: ten reviewed phone views

`tests/ui-custom/unit/client-defaults-ui.mjs` compares the exact geometry of 208 route views with a pin of main from Nov 28 (3dce7eb) and stops at the first difference. A non stopping sweep (temporary copy, not committed) showed untouched main differing from the pin in 178 views and this branch in 188. The 10 extra views are the phone screens this PR redesigns. Each was reviewed against the Paper v3 reference and against main. None has a cut label, overflow, misalignment or wrong order. The only differences are the AUDIT items below.

| View | Change | Paper reference |
|---|---|---|
| 390-light-bots, 390-dark-bots | C-bots-2, C-bots-5, C-bots-6: role under the name, so cards go from 106 to 78 px; room member count; secondary Create a Bot with a plus icon. | `references/bots-390-<theme>.png` |
| 390-light-bot-tasks, 390-dark-bot-tasks | C-tasks-b1 to b3: duplicate Tasks title removed; full width Open, Done, All filter; status icon slot and colored chip; Add task full width at the end. | `references/bot-tasks-390-<theme>.png` |
| 390-light-bot-files, 390-dark-bot-files | C-files-1, C-files-2: Artifacts entry card with icon tile, count and chevron (106 to 78 px); Files section header with a secondary Refresh. | `references/bot-files-390-<theme>.png` |
| 390-light-bot-setup, 390-dark-bot-setup | C-setup-3 to 5: empty tinted box removed (page 29 px shorter); ink sub tab pills; secondary Refine setup with a plus icon. | `references/bot-setup-390-<theme>.png` |
| 390-light-bot-setup-responsibilities, 390-dark-bot-setup-responsibilities | Same as bot-setup (same page, Responsibilities sub tab). | `references/bot-setup-390-<theme>.png` |

The pin commit, the token maps and all other 198 views are unchanged; the 178 views that already differ on main are not refreshed. `client-defaults-baseline.json` gains a `reviewedDifferences` entry for each of the ten keys with its reason, Paper reference and exact node list. `client-defaults-compare.mjs` gains that `nodes` review kind: it replaces the pinned node list for that one view, still requires identical tokens and an exact match of every node (box, class, font, color, padding, gap, radius), and cannot be combined with other review kinds. `client-defaults-compare.test.mts` covers it.

## Tests

See the PR body for the full table with counts versus baseline.

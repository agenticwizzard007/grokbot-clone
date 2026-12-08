# Validation

Base: `008febd53e3d42917037d5f07a745e6a0a1f1814`, the fetched origin/main used to create this branch. Base checks ran from a detached checkout in `/dev/shm/bpl-base`, with its own Vite cache. All browser traffic used local fixtures. No live account, provider, deployment or merge was used.

The new matrix passes **180/180** on this branch and fails **180/180** on base. It covers 16 details/settings destinations plus Chat links and the Settings draft guard, at 320, 390, 768, 1024 and 1280 px in light and dark. The desktop sidebar is open. It checks shared edges, width and gutters, avatar size, intrinsic tabs, whole labels, equal sibling cards, 44 px controls, model parity with Chat, Back, and unsaved edits when leaving Settings.

## Commands and results

Counts below are completed cases where the test exposes cases. Legacy scripts that abort early are explicitly marked. Their complete stdout/stderr is in `validation/base/` and `validation/head/`.

| Command | Head | Base |
| --- | --- | --- |
| `npm run test:bot-page-layout` | 180/180 | 0/180, expected failure |
| `node tests/layout-alignment-ui.mjs` | 330/416 route views | 330/416 route views |
| `node tests/bot-details-ui.mjs` | 0 completed; old switch selector timeout | Same |
| `node tests/bot-identity-overflow-ui.mjs` | 0 completed; old identity selector timeout | Same |
| `node --import tsx tests/navigation-every-route-ui.mjs` | 100 PASS records; 10 width/theme failures | 100 PASS records; 10 width/theme failures |
| `node tests/bot-settings-deep-link-ui.mjs` | 0/5; old in-page heading selector timeout | Same |
| `node tests/paper-bots-ui.mjs` | 4 completed; stops at old tab names | Same |
| `node tests/paper-bots-actions-ui.mjs` | 0 completed; Learning label intercepts toggle click | Same |
| `node tests/mobile-layout.mjs` | 0 completed; expects visible sidebar on phone | Same |
| `npm run test:layout-shift` | 4/4 unit; 68/73 browser/static | 4/4 unit; 66/73 browser/static |
| `npm run test:client-defaults-ui` | Pin bootstrap 204/208; stops before actual comparison | Same |
| Selected client-defaults views, command below | 60/60 reviewed views | 60/60 pin captures, not a base comparison |
| `npm run typecheck` | PASS, server and web | PASS, server and web |
| `npm run build` | PASS, web, server and release manifest | PASS, web, server and release manifest |

The two UI_ORIGIN scripts used the local Vite server for the corresponding checkout. The new base matrix used the head test file unchanged:

```sh
TMPDIR=/dev/shm BOT_PAGE_ROOT=/dev/shm/bpl-base \
  BOT_PAGE_REPORT=.context/bpl/layout-base.json node tests/bot-page-layout-ui.mjs
```

The selected snapshot check was:

```sh
CLIENT_ROUTES=bot-activity,bot-tasks,bot-files,bot-files/reports,bot-setup,bot-setup/responsibilities,bot-setup/harness,bot-setup/files,bot-setup/history,bot-settings-general,bot-settings-skills,bot-settings-memories,bot-settings-routines,bot-settings-analytics,bot-settings-learning \
CLIENT_OUTPUT=.context/bpl/snapshots-reviewed TMPDIR=/dev/shm \
  node tests/ui-custom/unit/client-defaults-ui.mjs
```

## Pre-existing failures and proof

- **Alignment:** both revisions have the exact same 86 failed route views and identical failure messages. They concern the desktop Usage card geometry and the Tasks waiting banner. Both then stop in the dashboard fixture with `Cannot access 'uiConfigService' before initialization`. [Base log](validation/base/layout-alignment.log), [head log](validation/head/layout-alignment.log).
- **Navigation:** both reach 100 PASS records before ten concurrent width/theme checks fail around the default `#bot/coordinator/details` route. Failures include visible navigation/Back and subsequent timeouts. The header assertions were updated for the requested 40/48 px avatar and heading, while keeping the Back contract. [Base log](validation/base/navigation.log), [head log](validation/head/navigation.log).
- **Old details contracts:** the sidebar switch and `.bot-detail-identity p` no longer exist on base. The settings deep-link test expects the bot heading inside the settings body, while the shell owns it. Paper Bots still expects Files and no Flow tab. These fail at the same assertions on both revisions. See the corresponding named logs in both directories.
- **Actions and mobile:** the Learning label intercepts the toggle in both revisions. The mobile test expects the old visible phone sidebar. [Base actions](validation/base/paper-bots-actions.log), [head actions](validation/head/paper-bots-actions.log), [base mobile](validation/base/mobile-layout.log), [head mobile](validation/head/mobile-layout.log).
- **Layout shift:** the four app Settings CLS failures are unchanged at 0.0266. The instruction typing check sees two `data-scrolling` mutations with zero layout shifts on both revisions; the scrolling element is now the shared shell. The two phone Setup cold-load CLS failures on base are resolved. [Base log](validation/base/layout-shift.log), [head log](validation/head/layout-shift.log).
- **Full client-defaults:** both full commands fail while generating the unchanged pin `629f0abd7c354dff241234635f911e1bfed62384`: chat-error times out at 390 and 1280, in both themes. The current checkout comparison is therefore not reached. The separate affected-view comparison completes and passes all 60. [Base full log](validation/base/client-defaults.log), [head full log](validation/head/client-defaults.log), [reviewed comparison](validation/head/client-defaults-reviewed.log).

The existing failures above remain unresolved. This PR does not claim that the legacy suite is green. The new bot page contract is independently exercised on both revisions, including populated saved Setup subtabs.

## Intentional snapshots and screenshots

The pin and token expectations stay unchanged. Only the 15 bot details/settings route names in the selected command were updated at 390 and 1280 in both themes: 60 exact node snapshots, including four existing General reviews. [Exact view list](validation/reviewed-views.json). No unrelated view expectation changed.

- `before/`: 51 PNGs from untouched base.
- `after/`: 51 PNGs from the implementation.
- `compare/`: 51 PNGs, before | design | after for the nine matching light frames; before | after for the remaining views.
- `frames/`: 18 PNGs, with matching self contained HTML artboards in this directory.
- [Machine-readable counts](validation/counts.json), [head matrix](validation/head/bot-page-layout.json), [base matrix](validation/base/bot-page-layout.json).

Design source: [DESIGN.md](DESIGN.md). The first commit contains the original design and before captures. Later frame refinements add the existing phone Settings action, provider mark and embedded body font. Capture refinements wait for the real chat header so the Chat evidence is settled.

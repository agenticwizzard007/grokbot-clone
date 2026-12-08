# Bot page layout

The source artboards are the self contained HTML files in this directory. Each has an `#artboard` root, inline CSS, the real app tokens, embedded typeface and inline SVGs. With `fonttools`, `brotli` and `pngquant` installed, run `node docs/design/bot-page/generate.mjs` to regenerate the HTML and PNG frames.

## Grid and hierarchy

- One Page column across the header, navigation and every details and settings section. Content max width: 960 px, excluding gutters. This task's wider bot page replaces the older 640 px bot form width in BUILD-SPEC 0d.
- Equal horizontal gutters: 32 px above 760 px, 16 px at or below 760 px. The column centers within the pane beside the existing 272 px sidebar.
- Back sits above the identity row at the content left edge, with a 44 px hit area. Its phone accessible name is `Back`; desktop retains the route's existing Back name.
- Avatar: 48 px desktop, 40 px phone. The avatar, Back control, tabs and content start on the same grid line. The name starts in the adjacent identity lane, 16 px after the avatar, and remains a heading.
- Name: 24/32, weight 600, heading font. Real runtime status pill: 12/16, matching sidebar status precedence. Primary is a separate pill. The role stays visible beside or below the model and wraps. Model: the existing BotModelLabel used by chat, 13/20. No fabricated statuses or model fallback text.
- Open chat is the primary action. On phone, Open chat fills its own row. The global menu sits beside Back; the duplicate Settings gear is removed. Phone Back uses the primary color token in both frames and build; desktop Back uses secondary text.
- Main tabs: one left aligned row of intrinsic widths, 44 px tall, 14/20 text at weight 500, 18 px icons, 6 px icon gaps and horizontal padding, 4 px gaps between tabs, 2 px active underline. The first icon has zero left padding and starts exactly on the shared content edge. All seven fit at 1024 with the sidebar and at 1280.
- Priority overflow: ResizeObserver measures a separate invisible intrinsic row, independent of the displayed subset. Reserve the active tab and More, then add destinations in route order while they fit. Retain route order in the row and menu. More appears only if needed. No scrolling, clipped tabs or wrapped rows. The row keeps its 44 px height during measurement, resize and sidebar toggles.
- More is a labeled 44 px button with a chevron, aria-haspopup and aria-expanded. Its menu preserves all hidden icons and names. Main navigation keeps its existing button semantics. Setup uses a semantic tablist containing only tabs, with More and its menu as siblings outside that tablist. The tablist uses display:contents so the outer visual row alone owns spacing; its tablist and tab roles are verified in Chrome's accessibility tree. Setup and Settings section navigation use one selected Tab stop and automatic Left/Right/Home/End activation, including overflowed destinations. Menu keys move through items; Escape returns focus to More. Escape closes the menu and returns focus to More without leaving Settings. Selecting an item brings the new active tab into the row.
- Setup subtabs sit directly below the main tabs, before Agent flow, Apps this bot uses and status pills, at every width. Apps and workflow section headings use h2 without changing their visual sizes.
- Header to tabs and tabs to content: 24 px. Sections: 24 px. Cards: 16 px. Inside cards: 8 px. Four pixel steps are reserved for compact control details.
- Cards use shared Card: 12 px radius, 16 px padding, 1 px token border, elevated background. Section headers use shared Section: 13/18, weight 600, minimum 24 px height.
- Buttons and rows have a 44 px minimum height. Rows wrap naturally; action groups use equal widths where grouped. No label truncation or word splitting.
- Artifact library and Saved setup occupy equal columns on desktop, one column on phone. Files uses the full column below. All other tabs use the same outer grid. Setup, Settings, Tasks, Handoffs, artifact collections and view toggles share the same secondary navigation component: intrinsic controls, one 44 px row, 8 px gaps, 8 px corners, 1 px token borders and 13/18 weight 500 text. Normal uses subtle background and secondary text; selected uses active background and primary border/text. The same priority overflow handles long secondary groups. Icon-only view buttons are at least 44 x 44. A single summary card spans the entire row.
- Light and dark use the app's token values. No hardcoded alternate palette.

## Frames

- `frames/artifacts-{1280,1024,900,768,390}-{light,dark}.png`: full header, tabs, summary cards and file row, with desktop sidebar.
- `frames/{activity,setup,settings}-{1280,390}-{light,dark}.png`: header and tab variants.
- `frames/artifacts-{768,390}-{light,dark}-more.png`: open overflow menus.
- Matching HTML files live directly in this directory. Round 2 frames include intrinsic tabs, secondary navigation and the phone top bar.

## Evidence

The original before evidence was captured from untouched base `008febd53e3d42917037d5f07a745e6a0a1f1814`, using layoutServer, its isolated DEV_LOGIN session and local browser routes. The fixture is named by its role. `capture.mjs` covers Chat, Flow, Activity, Tasks, Artifacts, its library, Setup and all four subtabs, and all six Settings sections at 390, 1024 and 1280 px. The capture script writes new captures to ignored `.context/bpl/evidence/`. `compare/` retains Artifacts at 390, 1024 and 1280, plus one 1024 comparison for every other route. Each contains before, available design, and after. Standalone before/after duplicates are removed. PNGs use palette compression; HTML embeds ASCII subsets of the app fonts. The full design folder stays below 4 MB.

Chat is an existing destination link. Its chat layout remains covered by the existing chat suites; the new shared bot page frame applies to details and settings destinations. Back, Escape, deep links and unsaved Settings guards retain their existing behavior.

## Semantics and checks

A navigation component owns a single visual row, an anchored menu and an invisible measuring row. The Setup tablist owns only tabs; More and its menu are outside the tablist. The component creates one ResizeObserver per mount and remeasures changed labels and selection without recreating it. Intrinsic navigation controls are not equal-width segmented form choices. The original alignment audit is unchanged, including its viewport checks. The dedicated bot page audit checks the actual visible row, exact hidden menu inventory, all labels, the first icon edge, single-row geometry and computed normal/selected secondary styles. It covers Ready, Setup, Room, Working and Needs you through real onboarding and live-state fields. Settings disclosures are opened for hit-area checks. Setup file headings are offset by one level, leaving one visible page h1.

Round 3 refreshes only the four Setup artboards/frames and five Setup comparisons. Other approved frames remain unchanged. The library type selector reserves space for its full longest option; narrow layouts put it on its own row. Refresh uses the view controls' bordered style, and Settings/Learning disclosures use the existing rotating chevron.

Copy scope: VoiceSettings renders in Activity, ArtifactViewer opens from the bot library, SuggestedIntegrations renders after Setup activation, and the knowledge copy renders in Settings. Their bot-page copy changes remain. The Voice heading used only in noncompact views is restored to main's original copy.

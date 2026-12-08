# Bot page layout

The source artboards are the self contained HTML files in this directory. Each has an `#artboard` root, inline CSS, the real app tokens, embedded typeface and inline SVGs. With `fonttools`, `brotli` and `pngquant` installed, run `node docs/design/bot-page/generate.mjs` to regenerate the HTML and PNG frames.

## Grid and hierarchy

- One Page column across the header, navigation and every details and settings section. Content max width: 960 px, excluding gutters. This task's wider bot page replaces the older 640 px bot form width in BUILD-SPEC 0d.
- Equal horizontal gutters: 32 px above 760 px, 16 px at or below 760 px. The column centers within the pane beside the existing 272 px sidebar.
- Back sits above the identity row at the content left edge, with a 44 px hit area. Its phone accessible name is `Back`; desktop retains the route's existing Back name.
- Avatar: 48 px desktop, 40 px phone. The avatar, Back control, tabs and content start on the same grid line. The name starts in the adjacent identity lane, 16 px after the avatar, and remains a heading.
- Name: 24/32, weight 600, heading font. Real runtime status pill: 12/16, matching sidebar status precedence. Primary is a separate pill. The role stays visible beside or below the model and wraps. Model: the existing BotModelLabel used by chat, 13/20. No fabricated statuses or model fallback text.
- Open chat is the primary action. Existing navigation actions share its group. Phone actions take a second row so identity has room to wrap.
- Tabs: equal 112 px cells, 44 px minimum height, 14/20 text, 18 px icon, 8 px icon gap and padding, 2 px active underline. A left aligned grid wraps at every width. All destinations remain visible, with no scroll or clipped first tab. Equal compact cells deliberately replace the original intrinsic-width design and satisfy the original alignment contract.
- Header to tabs and tabs to content: 24 px. Sections: 24 px. Cards: 16 px. Inside cards: 8 px. Four pixel steps are reserved for compact control details.
- Cards use shared Card: 12 px radius, 16 px padding, 1 px token border, elevated background. Section headers use shared Section: 13/18, weight 600, minimum 24 px height.
- Buttons and rows have a 44 px minimum height. Rows wrap naturally; action groups use equal widths where grouped. No label truncation or word splitting.
- Artifact library and Saved setup occupy equal columns on desktop, one column on phone. Files uses the full column below. All other tabs use the same outer grid; Setup, Settings, Tasks filters, Handoffs and library filters share one wrapping secondary navigation style: equal grid cells, 8 px gaps, 44 px controls, 8 px corners and token borders. Cells have a 128 px minimum, or 192 px for artifact collection labels. A single summary card spans the entire row.
- Light and dark use the app's token values. No hardcoded alternate palette.

## Frames

- `frames/artifacts-{1280,1024,900,768,390}-{light,dark}.png`: full header, tabs, summary cards and file row, with desktop sidebar.
- `frames/{activity,setup,settings}-{1280,390}-{light,dark}.png`: header and tab variants.
- Matching HTML files live directly in this directory. Round 1 frames include wrapping tabs, separate status and Primary pills, and the role.

## Evidence

The original before evidence was captured from untouched base `008febd53e3d42917037d5f07a745e6a0a1f1814`, using layoutServer, its isolated DEV_LOGIN session and local browser routes. The fixture is named by its role. `capture.mjs` covers Chat, Flow, Activity, Tasks, Artifacts, its library, Setup and all four subtabs, and all six Settings sections at 390, 1024 and 1280 px. The capture script writes new captures to ignored `.context/bpl/evidence/`. `compare/` retains Artifacts at 390, 1024 and 1280, plus one 1024 comparison for every other route. Each contains before, available design, and after. Standalone before/after duplicates are removed. PNGs use palette compression; HTML embeds ASCII subsets of the app fonts. The full design folder stays below 4 MB.

Chat is an existing destination link. Its chat layout remains covered by the existing chat suites; the new shared bot page frame applies to details and settings destinations. Back, Escape, deep links and unsaved Settings guards retain their existing behavior.

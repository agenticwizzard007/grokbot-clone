# Model picker v2 (MP2)

Owner request, Dec 4: the per agent model picker from #331 is too cluttered. This spec replaces the picker part of BUILD-SPEC §2 ("Model and effort picker") and the chip's billing badge. Everything else in BUILD-SPEC v3 still applies: tokens, 44 px rows (48 on phone sheets), provider marks in a fixed 16 px slot, no truncation from 320 to 1280, light and dark.

## Source of the design

Paper (paper.design) was **not reachable** from the design session. No Paper MCP server was configured (no `mcpServers` globally, per project or in `.mcp.json`), and the session's instructions say not to start the Paper OAuth flow. The artboards are therefore static HTML on the v3 tokens, rendered with Playwright:

- Generator: `docs/design/model-picker-v2/gen/build.mjs` (with `gen/picker.css`). Run `node docs/design/model-picker-v2/gen/build.mjs`.
- Output: `design/<state>-<width>-<theme>.png` (2x), the artboard HTML in `design/html/`, and a gallery in `design/index.html`.
- The generator also checks every artboard: no label overflows its box, the menu stays inside the artboard, and no row is shorter than 36 px.

| State | Artboards (390 and 1280, light and dark) |
|---|---|
| Closed composer chip | `chip-*` |
| Open, providers collapsed | `collapsed-*` |
| Open, active provider expanded (the default on open) | `expanded-*` |
| Effort submenu, Codex model (GPT-6-Sol: Low to Ultra) | `effort-codex-*` |
| Effort submenu, Claude model (Fable 5.2: Low, Medium, High, Extra, Max) | `effort-claude-*` |
| Model without effort (Haiku 4.5: no Effort row, no Fast) | `no-effort-*` |

## Layout

### Composer chip
- `[mark 16] Name  Effort  [chevron 14]`: height 36, padding 0 10, gap 6. Name is 13/18 600. Effort is 12/16 500 in text2. The model's top level keeps the existing rainbow label.
- The **Plan pill is removed** from the chip. Billing stays visible in the chip's title and accessible name ("Uses your Codex plan").
- A model with no effort setting shows the name only.
- Fast on adds the existing 12 px zap mark. It is an icon, not a word.
- Phone (max-width 480): the chevron is hidden. The name falls back to the compact family name ("Fable", "Opus") only when the full name does not fit.

### Picker surface
- Desktop popover: 340 wide, padding 6, radius 16, 1 px border, popover shadow. It sits 10 px above the composer, right aligned to the composer edge.
- Phone (max-width 480): bottom sheet with radius 20 top, a 36 x 4 grabber, padding 0 8 8 plus the safe area, a scrim behind it, rows at 48.
- The body scrolls when the list is longer than the space. The summary and footer stay in view.

### 1. Current model summary (top)
One card: subtle fill, radius 12, padding 0 4.
- **Model line** (min 52): `[mark] Exact model name` (15/22 600) over the plan name (12/16 500 text3, "Codex CLI", "Claude Code" or "API"). The close button (36, 44 on phone) is at the right.
- **Control row** (44, 48 on phone), separated by a 1 px bsoft rule. It is shown only when the model has effort levels or Fast.
  - `Effort   High >` fills the row: label in text2, value 600 in ink, chevron in text3. It opens the Effort view.
  - When the model reports Fast, a compact `[zap] Fast [switch 32x20]` sits at the right, behind a 1 px divider.
  - A model with no effort and no Fast has no control row (`no-effort-*`). A model with Fast but no effort shows only the Fast switch.

### 2. Search
40 high (44 on phone), subtle fill, radius 10, placeholder "Search models". The results list every model of every connected plan.

### 3. Provider groups (accordion)
- Group head (44, 48 on phone): `[mark] Plan name` (13/18 600 text2). A collapsed head adds the model count (12/16 text3). The chevron at the right points down, or up when open. `aria-expanded` is set on the head button.
- **Only the provider of the agent's current model is expanded** when the picker opens. The others are collapsed. Expanding one group does not collapse the others.
- Model rows (44, 48 on phone): `[mark] Exact name` (14/20 500). The selected row has the active fill, weight 600 and a check in the primary color.
- **Model rows have no effort pill, no drag handle and no shortcut hint.**
- The API group (API billing) uses the same component. Its mark is the model author's.
- A plan that is not connected shows a group head that opens Manage plans.

### 4. Footer (one row)
`Manage plans` (or "Plans" or "Connect plan", as before), `API keys` (accessible name "Manage API keys"), `Usage` and, right aligned, `Edit`. Each is 13/18 500 text2 with a 36 px hit area (44 on phone). The row wraps instead of truncating.

### Edit (unchanged behaviour, out of the default view)
Edit shows the drag handle and the Hide or Show button on the active group's rows, plus a Hidden list. Alt+Arrow reorders. Done leaves edit mode. None of this is visible in the default view.

### Effort view (submenu)
- An in-panel view, as in #331, so one implementation fits 390 and the 340 popover.
- Head: `< Effort` (Back, 14/20 600) and close. Below it: `[mark] Model name` (12/16 text3).
- Options are a radiogroup, weakest first. Each option shows the CLI's own name (14/20 600) and, when the CLI provides one, its own description (12/16 text3). The selected option has the active fill and a check. The top level uses the rainbow label.
- Choosing a level saves it on this agent and returns to the main view. Escape closes the picker.

## States
- **Loading**: the summary shows the remembered label. The groups area shows "Loading models" with a spinner. Search, footer and plan heads stay.
- **Error**: "Couldn't load models", the provider's reason when given, and Retry. The bounded 10 s wait is unchanged.
- **Fallback**: a saved model that the plan no longer offers shows the warn notice under the summary ("X is not offered by this plan. Using Y.").
- **Keyboard**: arrow keys move between rows and heads, Home and End jump, Escape closes, and focus returns to the chip. The neutral keyboard ring applies (no blue box).

## Effort table (exact levels and labels)

Stored values and CLI arguments are always the ids. Labels follow the repo convention in `docs/qa/R3-EFFORT-PICKER.md` ("the provider's own level names"), so each model uses the name **its own CLI** shows.

| Model (CLI) | Levels (ids) | Labels | Source |
|---|---|---|---|
| GPT-6.2-Sol, GPT-6.2-Astra, GPT-6-Astra, GPT-6.1-Sol, GPT-6.1 Terra, GPT-6-Sol, GPT-5.6-Sol, GPT-5.6-Terra (Codex) | low, medium, high, xhigh, max, ultra | Low, Medium, High, Xhigh, Max, Ultra | `codex debug models --bundled`, codex-cli 0.167.1 (repo) and 0.172.0; `tests/fixtures/codex-models-bundled.json` |
| GPT-6-Luna, GPT-5.6-Luna (Codex) | low, medium, high, xhigh, max | Low, Medium, High, Xhigh, Max | same |
| GPT-5.5 (Codex) | low, medium, high, xhigh | Low, Medium, High, Xhigh | same |
| Opus 5.5, Sonnet 5.5, Fable 5.2, Haiku 5.5, Fable 5.1, Fable 5, Opus 5, Sonnet 5, Opus 4.8, Opus 4.7 (Claude Code) | low, medium, high, xhigh, max | Low, Medium, High, Extra, Max | Claude Code 2.1.322 (repo) and 2.1.332: `initialize` catalog (`supportedEffortLevels`) and built-in `model_selector_config` (`{id:"xhigh",name:"Extra"}`) |
| Opus 4.6, Sonnet 4.6 (Claude Code) | low, medium, high, max | Low, Medium, High, Max | `model_selector_config` |
| Haiku 4.5, Opus 4.1 (Claude Code) | none | no Effort row | `model_selector_config` (thinking type none) |

Codex level descriptions (shown in the Effort view) come from the same bundled catalog. Low: "Fast responses with lighter reasoning". Medium: "Balances speed and reasoning depth for everyday tasks". High: "Greater reasoning depth for complex problems". Xhigh: "Extra high reasoning depth for complex problems". Max: "Maximum reasoning depth for the hardest problems". Ultra: "Maximum reasoning with automatic task delegation".

At run time the catalog the CLI reports for the connected account always wins. The table above is for verification and tests.

## Decisions
1. **Accordion groups, not a two level menu.** Switching models within the agent's provider stays one click after opening, as in #331. A two level menu would add a step to every change. The accordion keeps everything on one surface, which works for both the popover and the phone sheet. Search still spans every provider. Collapsed heads show the model count, so the other plan is visible without its rows.
2. **Effort and Fast live in the summary card**, in one row, so they clearly belong to the current model and not to the list rows.
3. **Exact names.** Rows and the summary use the exact versioned name. For Claude, the version comes from the model the CLI reports (`resolvedModel`), so "Fable" becomes "Fable 5.2". The chip keeps the compact name the CLI lists ("Fable"), matching the brief's "Fable  High".
4. **Labels.** On Claude Code plan models, `xhigh` is shown as "Extra" (Claude Code's own selector name). Claude models used over an API key have no CLI selector, so they keep the API id name "Xhigh" (repo convention). Codex `xhigh` is "Xhigh" and `ultra` is "Ultra" (Codex's own ids, capitalised like the other levels). `max` is "Max" in both.
5. **Codex Ultra is a real level** and is added end to end. On the wire, Codex sends `reasoning.effort: "max"` plus a "Proactive multi-agent delegation" developer message (checked against a local mock endpoint with codex-cli 0.167.1 and 0.172.0). It has nothing to do with Swarm's `ultracode` prompt mode, which keeps its own id. Neither is ever relabelled as the other.
6. **Descriptions only where the CLI provides them** (Codex). Claude's catalog gives none, so Claude options show names only. Nothing is invented.
7. **Search kept** as one compact row. Codex alone lists 9 to 11 models, and search is the fastest keyboard path.
8. **Shortcut hints removed** from rows. Alt+1 to 9 still picks the nth model of the agent's provider while the picker is open; it is exposed to assistive technology through `aria-keyshortcuts` on those rows, but not drawn.
9. **Group order**: the current model's provider comes first, directly under the summary, so the open group is always next to the current model.
10. **Old bridges**: a computer bridge or isolated runner that does not announce Codex ultra support never offers Ultra, and an `ultra` run on it is refused with an update message (no silent downgrade).

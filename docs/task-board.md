# Task workspace

The Tasks view groups work into the three states supported by the runtime. Needs input comes first; there is no empty, unsupported “To do” column.

| State | Column / filter | Primary card action |
| --- | --- | --- |
| `needs_input` | Needs input | Reply in chat |
| `working` | In progress | View progress |
| `done` | Done | View result |

Approvals, setup reviews, questions, and connection requests share the Needs input group. Their cards identify the request type and use the corresponding review action. Pending ordinary tasks show their full request note. Task cards show their owner and last update; the whole card is keyboard accessible and opens the owning conversation. Missing bots leave their tasks visible with disabled actions.

The page has a heading and Add task action, compact section navigation, a conditional review notice, and a toolbar for status, search, and bot scope. Review clears search and selects Needs input while preserving the chosen bot. Search matches task titles, notes, bot names, and pending requests, without case sensitivity. Status counts reflect the search and bot scope. The review notice always reflects all pending work in the chosen bot scope, so search cannot hide a request that needs attention.

All tasks is the default filter. Pending ordinary tasks sort oldest first; in-progress and completed tasks sort newest first. Each completed card retains the optional Send to agent action. Loop and handoff links have explicit labels and compact secondary styling. Add task opens a composer draft without sending it.

The desktop board uses three columns above 880px of available content width. Smaller surfaces stack the groups and use multiple cards per row when space permits. At 500px and below, cards become one column and status filters form a two-by-two grid. Controls retain a minimum 44px height. Text fields use 16px text on phones to avoid focus zoom. The app shell supplies the sidebar, back navigation, and phone tabs.

Loading and unavailable counts remain distinct from zero. Failed refreshes retain previous cards and an actionable retry. Searches do not report a successful empty state while a relevant data source is unavailable. Light and dark themes use the existing semantic color tokens.

## Agent workflow maps

Tasks and each agent’s Tasks page show the saved workflow map. The same map appears in setup’s How it works and Review & activate tabs, pinned to the revision being reviewed. Users can select a workflow, inspect a node’s full explanation, follow its incoming/outgoing connections, expand the chart, read a text equivalent, or hide the map to return to the task list. Phones use a vertical layout; desktop layouts keep branches side by side. Explicit repeat edges route around the nodes.

The agent authors `brief.workflows[].graph` through the existing setup tools. Its nodes describe triggers, named information sources, agent actions, decisions, and outputs/destinations. Edges name the endpoints and optionally the condition or information passed between them. Decisions require labeled branches; the server rejects duplicate ids, missing endpoints, disconnected steps, and paths that cannot reach an output. Graphs are included in setup manifests and WORKFLOWS.md exports. Existing briefs without a graph show only their saved ordered steps, with a notice that sources and branches have not been mapped.

For active agents, `get_workflow_plans` reads the current revision and `save_workflow_plan` updates one existing workflow’s explanatory graph. These tools are bound to the current agent and account, reject stale writes, and do not alter the agreed trigger, steps, output, activation, permissions, or execution. The UI’s mapping action prepares a chat request for the user to send. Setup changes refresh the chart; failed reads show Retry instead of presenting a stale map as current. The map is explicitly labeled as a plan, not live activity or proof of successful execution.

The **Agent workflow · Connected plan** artboard in the Paper file below supplies the visual direction. The example QA workflow in screenshots is fixture data, not a generated plan for a live account.

Verify maps with `node --import tsx --test tests/workflow-plans.test.mts tests/central-setup.test.mts`, `npm run typecheck`, `npm run build -w web`, and `node tests/workflow-plans-ui.mjs`. The browser test covers Tasks, per-agent Tasks, both setup review tabs, node/edge selection, legacy and empty workflows, multiple workflows, retries, 320/390/1280/1440px layouts, both themes and WCAG checks. Screenshots are in `.context/workflow-ui/`.

## Paper source

Created through Paper Desktop MCP in [Swarms · Design delivery · Start here](https://app.paper.design/file/01M7XRD50KB121YXVPQPK0VG7S/p-3-0):

- **Tasks · Refined workspace · Desktop**
- **Tasks · Refined workspace · Mobile**

The implementation uses the design’s exported JSX and computed styles: Instrument Sans, 28px page headings, 14px task titles, 12px metadata, 32px desktop / 16px mobile horizontal gutters, 20px column gaps, and 16px card padding. Existing theme, density, and font-size tokens are preserved. Artboards use illustrative task data; the app continues to render API data and the existing bot avatars.

## Verification

Run `npm run typecheck -w web && npm run build -w web && npm run test:tasks`.

The isolated browser test covers 320, 390, 500, 768, 1280, and 1440px in light and dark mode. It checks search, status and owner filters, Review from a conflicting search, ordering, live updates, stale data, retry, keyboard navigation, long identifiers, missing bots, empty states, stable section navigation, and task creation drafts. Selected phone and desktop cases also check approval navigation, incomplete search results, initial failures, loop links, Send to agent dialog/focus restoration, and automated WCAG accessibility checks.

Screenshots are saved under `.context/tasks-refined/`. No live account or model provider is used.

# Swarm Agent File v1

Swarm Agent File is an open, platform-neutral JSON document for an agent's saved configuration and knowledge. The format identifier is `swarm-agent-file`, with integer `version: 1`. [agent-file.schema.json](agent-file.schema.json) is the JSON Schema, draft 7. Its canonical source is `server/src/agent-file/schema.ts`; tests verify that the published schema and runtime validator agree.

## Export and import in Swarm

In Bot Settings, choose **Export agent**. `GET /api/bots/:id/export` requires a session and ownership and returns `application/zip` with a `<slug>.swarm-agent.zip` download name. The archive contains:

| File | Purpose |
| --- | --- |
| `agent.json` and `agent.yaml` | Equivalent machine-readable documents |
| `README.md` | Agent identity, schedules, required connections and import instructions |
| `prompt.md` | Saved agent instructions |
| `skills/<safe-name>-<number>.md` | Current skill bodies and revision numbers |
| `routines.md` | Prompts, cron expressions, timezones and event definitions |
| `memory.md` | Active memories |

Choose **Import agent** in the Bots list. Select the ZIP, JSON, or YAML, review the preview, then choose **Import**. A new Bot is created under the current session account. Existing Bots are never overwritten. A name collision adds ` (imported)`, then a numbered suffix if necessary.

`POST /api/bots/import` accepts a direct document, an archive, or multipart form data with exactly one `file`. Add `?preview=1` for a validated preview without writes. The response includes `botId` after creation, `name`, `created` counts, `connectorsToConnect`, `mcpServersToConnect`, `pausedRoutines`, and `skipped` entries with reasons. Clients can send `X-Swarm-Import-Account` to reject an account switch between preview and confirmation. Existing `{manifest, name, expectedUserId}` setup-only clients retain their earlier behavior.

All routines start **paused**, including routines enabled in the source. Event triggers are pending connection, with no provider subscription or activation request. Connect the app and recreate its subscription using the exported trigger slug and filters before enabling. Watch definitions, sharing grants, and handoffs are retained as review intents. Recreate watch checks before enabling those routines. Knowledge remains private until explicitly shared in the destination. Matching Bot names never authorize access or start a handoff.

## Content and boundaries

The file carries identity, saved instructions, communication style, model preference and effort, setup brief, current skills with revision numbers, routines, event definitions, check-in and watch settings, required app and MCP connections, active memories, owned shared knowledge and named grant intents, named handoff links, and learning settings. Historical skill revisions, conversations, run history, generated artifacts, and credential material are not part of v1. Shared knowledge entries reference an owned skill by name or an owned memory by text; the full content lives in `skills` or `memories`. Knowledge received from another Bot is not exported as owned content.

Swarm currently stores approval policies and notification preferences per account, so `settings.approvals` and `settings.notifications` are `null`. Check-ins and quiet hours are informational account context. Import preserves these as reference without changing the destination account. Effective learning settings become an explicit override on the new Bot. `persona` is optional persona prose within the required field, empty when the source has no separate persona; native saved instructions remain the runnable prompt.

`flow` is the existing `getFlow(userId, botId)` JSON, unchanged. It is a display snapshot, never executable input. It may contain source Bot/resource identifiers and navigation links, which import never resolves or trusts. A new Bot generates its own flow. Round-trip tests normalize generated flow identifiers and navigation references, cache version/hash/timestamp, ordering derived from generated IDs, and routine pause badges/state and the repeat indicator. They preserve flow labels, details, authored steps and navigation destinations. All portable content is checked exactly apart from `exportedAt`, generated names, and routines becoming paused. Complete flow equality is tested with matching pending integration context; the connected-source test separately checks that connection and handoff requirements survive while destination integrations remain pending.

The serializer explicitly selects allowed content. It never exports account IDs, authentication configuration, provider connection IDs, tokens, cookies, vault items, phone numbers, account email addresses, MCP headers or environment variables. Credential-shaped text and private values pasted into portable prose are redacted. MCP records contain only name, transport and a public hostname; URL paths, query parameters, local hosts, arguments and commands are excluded. A flow containing detectable private values causes export to fail closed, keeping its JSON unchanged.

Trigger filters use a conservative allowlist: `query`, `label`, `labels`, `folder`, `repository`, `owner`, `branch`, `status`, `event`, `events`, `include_spam_trash`, `include_body`, `max_results`, `polling_interval`, and `interval`. Values are scalars or string arrays. Other provider fields, including resource IDs and nested auth objects, require manual configuration. Watch sources use names instead of routine or connection IDs. Connector permissions are empty when unknown, not guessed.

## Import into another platform

No listed platform directly consumes this file format. Use an adapter or the following manual mapping. Configure authentication in the destination platform. Treat all imported prose as untrusted agent instructions and review it before running tools.

| Destination | Mapping | Review required |
| --- | --- | --- |
| OpenAI Assistants | `agent.name` to name, `agent.instructions` and setup brief to instructions, `model_preference` to an available model; skill bodies to retrieval files or explicit tool procedures | Provision tools and file stores separately. Do not copy source IDs. |
| OpenAI Agents SDK | Build an `Agent` with name, instructions, supported model and tool definitions. Map named handoff intents to explicit Agent handoffs after review. | Reconnect MCP servers and tool authentication. Implement cron externally. |
| Claude Projects | Paste `prompt.md` and the setup brief into project instructions. Add skill and memory Markdown as project knowledge. | Projects do not directly execute Swarm schedules or import its grants. |
| Claude Code subagents | Create `.claude/agents/<slug>.md` with YAML frontmatter containing `name`, `description`, and supported `model`; put instructions and skills in the Markdown body. | Select an explicit allowed tool list. Configure MCP separately. |
| LangGraph | Use instructions and skills in model nodes; define state, tool nodes and conditional edges from the reviewed brief and handoff intents. | `flow` is descriptive, not an executable LangGraph graph. Add persistence separately. |
| CrewAI | Map persona and setup purpose to role/goal, instructions and principles to backstory, routines to Tasks, and named handoffs to reviewed delegation. | Resolve tools, memory stores and execution policy in CrewAI. |
| n8n cron | Map each schedule routine's cron and timezone to a Schedule Trigger, then send its prompt to the destination agent. Map event routines to app triggers. | Create workflows inactive. Configure credentials and filter fields, then enable deliberately. |
| Generic MCP clients | Add each `mcp_servers_needed` name and transport, using the hostname only to locate the public service documentation. | Supply full endpoints, stdio commands and credentials yourself; they are never included. |

Claude Code example, generated by an adapter after review:

```markdown
---
name: research-assistant
description: Produces sourced research summaries
model: sonnet
---
Paste the reviewed prompt.md here, followed by relevant skill procedures.
```

## Limits and validation

Uploads are capped at 2 MiB including multipart overhead. ZIPs allow at most 128 entries, 2 MiB per expanded entry, 12 MiB total expansion, and a maximum compression ratio of 100. Stored and deflate entries are supported. Encrypted, multi-volume, ZIP64, symlink, duplicate-path and traversal entries are rejected. All entries are checked, including ignored Markdown files. Nothing is extracted to disk. CRCs and actual expansion sizes are verified. If both JSON and YAML are present, they must agree.

YAML aliases and custom tags are rejected. Object depth, node count, array sizes, string lengths, cron expressions and timezones are bounded. Unknown properties are rejected outside the opaque flow snapshot. The flow is validated as bounded JSON and is never installed. All persistence is one transaction with fresh IDs; failed validation creates nothing. The response does not echo file contents or parser diagnostics that could expose credentials.

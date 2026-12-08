import { CHECKPOINT_TOOLS } from './checkpoints.js';
import { ROUTINE_CHECK_TOOLS } from './tools-routine-checks.js';
import { isRiskyMacAction, MAC_RISK_TITLE } from '../computers/mac-risk.js';
import { asksBeforeEveryAction, MAX_APPROVAL_PREFIX } from './approval-level.js';
import { nativeWebSearchForTurn } from '../cli/native-web-search.js';
import { db, now } from '../db.js';
import { botTargetChoice, listVisibleAgents, resolveBotTarget } from '../bots.js';
import { BROWSER_TOOLS } from '../computers/browser-tools.js';
import { captchaOutcome, handOffCaptcha } from './captcha.js';
import { asksForTakeover, postTakeover, registerTakeoverWaiter, releaseTakeoverWaiter, settleTakeover, TAKEOVER_TOOLS } from './takeover.js';
import { MCP_CHAT_TOOLS } from './mcp-chat.js';
import { browserStarted, browserStartFailed, browserStartReason, BrowserNotRunning, recentBrowserStartFailure } from './browser-start.js';
import { isSwarmSelfUrl, SELF_UI_REFUSAL } from './self-ui-guard.js';
import { BrowserRecovery, browserText } from './browser-recovery.js';
import { browserNavigationNotSent, browserNavigationSource } from './browser-outcome.js';
import { waitForBrowserAccess } from './browser-access.js';
import { checkRoutineCreate, isLimitScheduleFor } from '../routine-limits.js';
import { newId } from '../lib/ids.js';
import { botSlug, workHash } from '../lib/user-routes.js';
import { hub } from '../lib/hub.js';
import { computers, usesMacFor } from '../computers/index.js';
import type { BotScreen, BrowserResult } from '../computers/types.js';
import { appendRow, getBotRow, listRoutines, toRoutine, describeCron, setLive } from '../store.js';
import { APPS_OFF, connectionsDetail, enabledNoAuthToolkits, executeComposio, innerToolSlugs, isReadOnlySlug, toolkitInfo } from '../composio.js';
import { env } from '../env.js';
import { scheduleRoutine, unscheduleRoutine } from '../routines.js';
import { createEventRoutine, deleteEventTrigger, describeEvent, listTriggerTypes } from '../triggers.js';
import { accountTimezone, adoptAccountTimezone, getCheckins, setCheckins } from '../proactive.js';
import { updateProfile } from '../accounts.js';
import { createSubagent, deleteSubagent, listSubagents, subagentTree } from './subagents.js';
import { selectedCli } from '../cli/store.js';
import { createRoom, postToRoom } from './rooms.js';
import type { ActivityKind, ToolCallBody } from '../types.js';
import { bindComputerStateSource, creationSchema, isConfiguring, saveSetupDraft, setupDraftSchema } from '../bot-setup.js';
import { createTeammate, replicateTeammate, retryTeammate, CENTRAL_SETUP_TOOLS } from './teammates.js';
import { COORDINATION_TOOLS } from './coordination-tools.js';
import { z } from 'zod';
import { findMcpTool } from '../mcp/store.js';
import { mcpToolDisplay } from '../mcp/labels.js';
import { isTenant } from '../deployment.js';
import { currentUserId, currentBotId } from '../usage-context.js';
import { platformState } from './platform-state.js';
import { APP_CONNECTION_TOOLS, requestAppConnection, connectionRequiredMessage } from './app-connections.js';
import { appName, appToolLabel } from '../tool-activity.js';
import { DISCOVERY_TOOLS } from './tool-catalog.js';
import { PROGRAM_TOOLS } from './programs.js';
import { LEARNING_TOOLS } from './learning-tools.js';
import { KNOWLEDGE_TOOLS } from './knowledge-tools.js';
import { WORKFLOW_TOOLS } from './workflow-tools.js';
import { WORKFLOW_PLAN_TOOLS } from './workflow-plan-tools.js';
import { DELIVERABLE_TOOLS } from './deliverable-tools.js';
import { WEB_FETCH_TOOLS } from './web-fetch-tools.js';
import { RESEARCH_TOOLS, researchToolForModel, serverSearchConfigured } from './research-tools.js';
import { readArtifact, recordArtifact } from '../deliverables/index.js';
import { savedFileFor } from '../deliverables/saved-files.js';
import { accountPreferences } from '../settings.js';
import { isExternalAppWrite, isExternalOnBehalfAction } from './external-actions.js';
import { appFailure } from './app-errors.js';
import { safeToolName } from '../cli/diagnostics.js';
import { visibleConnections } from '../connection-details.js';
import { UI_TOOLS, UI_TOOL_NAMES } from './ui-tools.js';
import { UI_REQUIREMENTS_TOOLS, REQUIREMENTS_TOOL_NAMES } from './ui-requirements-tools.js';
import { uiAdaptEnabled } from '../ui/flags.js';
import { appearanceSkillResult, uiToolsOffered } from './ui-runtime.js';
import { HANDOFF_TOOLS, configureHandoffTools } from './handoff-tools.js';
import { FLOW_TOOLS, configureFlowTools } from './flow-tools.js';
import { handoffService } from '../handoffs/handoff-service.js';
import { enabled as handoffsEnabled } from '../handoffs/db.js';
import { flowStore } from '../flow/summary.js';
import { VAULT_TOOLS, maybeVaultFill, vaultPolicy } from '../vault/fill.js';
import { validateRoutineSchedule } from '../lib/schedule-time.js';
import { COMPUTER_JOB_TOOLS, COMPUTER_JOB_TOOL_NAMES, computerJobParameters } from './computer-job-tools.js';
import { SHOW_FILE_TOOLS, saveScreenshot } from './show-file-tools.js';
import { WAIT_TOOLS, WAIT_TOOL_NAMES, waitToolsOffered } from './wait-tools.js';
import { effectOf, isWriteClass, registerEffects, type EffectClass } from './effects.js';
import { testRunDraft, withTestRunDrafts } from '../routines/test-run.js';
import { ROUTINE_FOLLOWUP_TOOLS, ROUTINE_FOLLOWUP_TOOL_NAMES, routineFollowupsOffered } from './tools-routine-followups.js';
import { routineTimezone } from '../routines/timezone.js';

configureHandoffTools(handoffService);
configureFlowTools(flowStore, handoffService);
const handoffToolNames = new Set([...HANDOFF_TOOLS, ...FLOW_TOOLS].map(tool => tool.name));

export interface ToolCtx {
  userId: string;
  botId: string;
  enqueueBotMessage: (fromBotId: string, toBotId: string, text: string, depth: number) => string | void;
  depth: number;
  jobId?: string;
  /** Runtime call identity, preserved for wrappers, program actions and approval resumes. */
  toolCallId?: string;
  learningIteration?: number;
  /** Pin automatically allowed app reads to fresh read-only provider metadata at dispatch. */
  readOnlyApps?: boolean;
  /** Set for group chat turns: the final reply goes to this room and app access is read-only. */
  roomId?: string;
  recovery?: BrowserRecovery;
  /** Re-read authorized schemas at dispatch; discovery never grants permission. */
  availableTools?: () => Promise<any[]>;
  workflowPrompt?: string;
  remainingTokens?: number;
}

export interface ToolResult {
  /** Responses API function_call_output.output: string or content array (text + images). */
  output: string | any[];
  summary?: string;
  /** Trusted action confirmation, safe as the final reply when the model finishes silently. */
  confirmation?: string;
  savedFile?: ToolCallBody['savedFile'];
  /** Preserve tool-reported failures in the dispatch journal, UI and native MCP result. */
  isError?: boolean;
  /** Trusted adapter metadata: a dispatched write may have acted despite returning an error. */
  outcomeUnknown?: boolean;
  /** End the turn after this tool (e.g. a question was asked). */
  endTurn?: boolean;
  /** Drop subsequent calls planned before this unexpected result and let the model inspect it. */
  replan?: boolean;
}

type Impl = (args: any, ctx: ToolCtx) => Promise<ToolResult>;

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  activity: ActivityKind;
  label: string;
  impl: Impl;
  /** What a call changes (agent/effects.ts). Every built-in sets it; a missing tag resolves to 'write'. */
  effect?: EffectClass;
}

/** Tags tools defined in other modules with their effect class. A tool missing from the map keeps no tag (write). */
function withEffects(tools: readonly ToolDef[], effects: Record<string, EffectClass>): ToolDef[] {
  return tools.map(tool => Object.hasOwn(effects, tool.name) ? { ...tool, effect: effects[tool.name] } : tool);
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

const configuredSettle = Number(process.env.COMPUTER_SETTLE_MS ?? 150);
const settleMs = Number.isFinite(configuredSettle) ? Math.max(0, Math.min(2000, configuredSettle)) : 150;

async function shot(ctx: ToolCtx, caption: string, actedScreen?: BotScreen, show = false): Promise<ToolResult> {
  // Reuse the screen lease after an action. A read-only screenshot needs no delay.
  const screen = actedScreen ?? await computers.screen(ctx.userId, ctx.botId);
  if (actedScreen && settleMs) await new Promise((r) => setTimeout(r, settleMs));
  const s = await screen.screenshot();
  // An explicit screenshot is also shown in the chat (fix 1205-b); the screenshots that follow actions stay model input only.
  const savedFile = show ? saveScreenshot(ctx, s) : undefined;
  return {
    output: [
      { type: 'input_text', text: `${caption} Screen is ${s.width}x${s.height}px.${savedFile ? ' This screenshot is shown inline in the chat.' : ''}` },
      { type: 'input_image', image_url: `data:${s.mime};base64,${s.image}`, detail: 'high' },
    ],
    summary: caption,
    ...(savedFile ? { savedFile } : {}),
  };
}

const onScreen = async (ctx: ToolCtx) => computers.screen(ctx.userId, ctx.botId);

/** Skills, memory and procedures (knowledge-tools.ts and learning-tools.ts). */
const KNOWLEDGE_EFFECTS: Record<string, EffectClass> = { list_skills: 'read', read_skill: 'read', apply_procedure: 'local', propose_skill: 'write_queryable', session_search: 'read', remember: 'write_queryable', recall: 'read', correct_memory: 'write_queryable', forget_memory: 'write_queryable', manage_skill: 'write_queryable', manage_memory: 'write_queryable' };

const botTargetProperties = {
  bot_id: { type: 'string', description: 'Immutable Bot ID from the team roster or disambiguation choices. Preferred; takes precedence over bot_name.' },
  bot_name: { type: 'string', description: 'Legacy display name. Only accepted when exactly one visible owned Bot matches, ignoring case.' },
};

export const TOOLS: ToolDef[] = [
  ...withEffects(COORDINATION_TOOLS, { get_team_state: 'read', get_team_records: 'read', read_team_source: 'read', read_team_job: 'read' }),
  ...withEffects(CENTRAL_SETUP_TOOLS, { inspect_teammate_setup: 'read', prepare_teammate_setup: 'write_queryable' }),
  ...withEffects(APP_CONNECTION_TOOLS, { list_app_connections: 'read', search_apps: 'read', request_app_connection: 'local' }),
  ...withEffects(DISCOVERY_TOOLS, { tool_search: 'read', tool_describe: 'read', tool_call: 'write' }),
  ...withEffects(PROGRAM_TOOLS, { execute_code: 'local' }),
  ...withEffects(KNOWLEDGE_TOOLS, KNOWLEDGE_EFFECTS).map(tool => ['list_skills', 'read_skill'].includes(tool.name)
    ? { ...tool, impl: (args: any, ctx: ToolCtx) => appearanceSkillResult(tool.name, args, ctx, () => tool.impl(args, ctx)) }
    : tool),
  ...withEffects(LEARNING_TOOLS, KNOWLEDGE_EFFECTS),
  ...withEffects(WORKFLOW_TOOLS, { create_goal: 'write_queryable', control_goal: 'write_idempotent', verify_goal: 'write_queryable', get_workflows: 'read', create_workflow: 'write_queryable', start_workflow: 'write_queryable', control_workflow: 'write_idempotent', add_workflow_dependency: 'write_queryable', delegate_workflow_task: 'write_queryable', complete_workflow_task: 'write_queryable' }),
  ...withEffects(WORKFLOW_PLAN_TOOLS, { get_workflow_plans: 'read', save_workflow_plan: 'write_queryable' }),
  ...withEffects(DELIVERABLE_TOOLS, { list_deliverables: 'read', routine_history: 'read', deliver_artifact: 'write', retry_delivery: 'write' }),
  // Public pages and files without a computer (see web-fetch.ts for SSRF limits).
  ...withEffects(WEB_FETCH_TOOLS, { fetch_url: 'read', download_file: 'write_queryable' }),
  ...RESEARCH_TOOLS,
  ...withEffects(UI_TOOLS, { list_dashboards: 'read', duplicate_dashboard: 'local', reorder_dashboards: 'local', add_agent_widget: 'local', get_ui_config: 'read', list_ui_options: 'read', preview_ui_patch: 'local', apply_ui_patch: 'write_queryable', discard_ui_preview: 'local', undo_ui_change: 'write_queryable', reset_ui: 'local', apply_preset: 'local', save_preset: 'write_queryable', set_accent: 'local', create_dashboard: 'local', add_widget: 'local', update_widget: 'local', remove_widget: 'local', move_widget: 'local', delete_dashboard: 'local', rename_dashboard: 'local' }),
  ...withEffects(HANDOFF_TOOLS, { submit_output: 'write_queryable', handoff_to_agent: 'write', read_handoff: 'read', list_handoffs: 'read', submit_verdict: 'write_queryable', start_loop: 'write_queryable' }).map(tool => tool.name === 'start_loop' ? { ...tool, parameters: { ...tool.parameters, examples: [{
    goal: 'Review a placeholder draft.', exit: { mode: 'verdict' },
    steps: [{ id: 'maker', botId: 'bot_maker', role: 'maker', instruction: 'Draft the result.' },
      { id: 'checker', botId: 'bot_checker', role: 'checker', instruction: 'Review the result.' }],
    limits: { maxIterations: 4, maxMinutes: 30, stepTimeoutMinutes: 10 },
  }] } } : tool),
  ...withEffects(FLOW_TOOLS, { write_flow_summary: 'write_idempotent' }),
  ...withEffects(UI_REQUIREMENTS_TOOLS, { get_requirements: 'read', update_requirements: 'write_queryable', reset_requirements: 'write_idempotent', preview_adaptation: 'local' }),
  ...withEffects(VAULT_TOOLS, { vault_list: 'read', vault_fill: 'write', vault_request_login: 'local' }),
  // Chat fixes (t205u): MCP servers from chat (approval card) and the takeover card.
  ...withEffects(MCP_CHAT_TOOLS, { add_mcp_server: 'write_queryable', list_mcp_servers: 'read' }),
  ...withEffects(TAKEOVER_TOOLS, { request_takeover: 'local' }),
  // Images and files from the Bot's computer, shown in the chat (fix 1205-b).
  ...CHECKPOINT_TOOLS,
  ...withEffects(SHOW_FILE_TOOLS, { show_image: 'local', attach_file: 'local' }),
  ...ROUTINE_FOLLOWUP_TOOLS,
  // Follow-ups (wait_until, list_waits, cancel_wait), flag bot_waits. Effect classes are set in wait-tools.ts.
  ...WAIT_TOOLS,
  {
    name: 'get_platform_state',
    effect: 'read',
    description: 'Read authoritative Swarm configuration: this agent’s text model and provider, separate voice model, subscription CLI connection, recorded usage and optionally the model catalog or fresh connected-service status (include_connections). Use this for questions about this app; never browse Swarm or ask for a browser login to inspect its own configuration. Unknown subscription tiers or remaining provider allowance must not be guessed.',
    parameters: obj({ range: { type: 'string', enum: ['today', '7d', '30d', 'month'] }, include_models: { type: 'boolean' }, include_connections: { type: 'boolean' } }),
    activity: 'working', label: 'Reading app configuration',
    impl: async (a, ctx) => {
      const args = z.object({ range: z.enum(['today', '7d', '30d', 'month']).optional(), include_models: z.boolean().optional(), include_connections: z.boolean().optional() }).parse(a);
      return { output: JSON.stringify(await platformState(ctx.userId, ctx.botId, { range: args.range, includeModels: args.include_models, includeConnections: args.include_connections })) };
    },
  },
  {
    name: 'save_agent_setup',
    effect: 'write_idempotent',
    description: 'Save your own agent specification during the setup interview. Incorporate the user’s answers into the brief, working style, workflows and boundaries. Save after each substantive answer. Author each workflow graph with connected starts, sources, actions, decisions and output destinations so the user can visually review the plan. Use stage review only when the specification is complete and open_questions is empty. The user opens Review agent on the setup card in this conversation to review and activate; you cannot activate yourself.',
    parameters: (() => { const { $schema, ...schema } = z.toJSONSchema(setupDraftSchema, { io: 'input' }); return schema; })(),
    activity: 'working', label: 'Updating agent configuration',
    impl: async (a, ctx) => {
      const result = saveSetupDraft(ctx.botId, ctx.userId, a);
      return { output: JSON.stringify({ ok: true, onboarding: result.onboarding, note: a.stage === 'review' ? 'The setup is ready. Direct the user to Review agent on the setup card in this conversation to review and activate.' : 'Draft saved. Ask the next focused question about unresolved details.' }), summary: a.stage === 'review' ? 'Setup ready for review' : 'Setup updated' };
    },
  },
  {
    name: 'computer_screenshot',
    effect: 'read',
    description: "Take a screenshot of your own computer screen (a Linux desktop that only you use). Use this before acting on the screen.",
    parameters: obj({}),
    activity: 'on_its_computer',
    label: 'Looking at the screen',
    impl: async (_a, ctx) => shot(ctx, 'Current screen.', undefined, true),
  },
  {
    name: 'computer_click',
    effect: 'write',
    description: 'Click at pixel coordinates on your screen. Returns a fresh screenshot.',
    parameters: obj({ x: { type: 'integer' }, y: { type: 'integer' }, button: { type: 'string', enum: ['left', 'right', 'middle'] }, double: { type: 'boolean' } }, ['x', 'y']),
    activity: 'on_its_computer',
    label: 'Clicking on screen',
    impl: async (a, ctx) => {
      const screen = await onScreen(ctx);
      await screen.click({ x: a.x, y: a.y, button: a.button ?? 'left', double: !!a.double });
      return shot(ctx, `Clicked (${a.x}, ${a.y}).`, screen);
    },
  },
  {
    name: 'computer_type',
    effect: 'write',
    description: 'Type text into the focused element on your screen. Returns a fresh screenshot.',
    parameters: obj({ text: { type: 'string' } }, ['text']),
    activity: 'on_its_computer',
    label: 'Typing',
    impl: async (a, ctx) => {
      // Vault references (vault_<id>_<field>) are resolved and typed server side; the model never sees the value.
      const vault = await maybeVaultFill('computer_type', a, ctx);
      if (vault) return vault;
      const text = String(a.text);
      const screen = await onScreen(ctx);
      await screen.type(text);
      return shot(ctx, `Typed ${text.length} characters.`, screen);
    },
  },
  {
    name: 'computer_key',
    effect: 'write',
    description: 'Press a key or key combination using X11 keysym names joined by "+", e.g. "Return", "ctrl+l", "ctrl+shift+t", "BackSpace", "Escape", "Page_Down".',
    parameters: obj({ keys: { type: 'string' } }, ['keys']),
    activity: 'on_its_computer',
    label: 'Pressing keys',
    impl: async (a, ctx) => {
      const keys = String(a.keys).split('+').map((k) => (k.length === 1 ? k.toLowerCase() : k)).join('+');
      const screen = await onScreen(ctx);
      const note = await screen.key(keys);
      return shot(ctx, note ? `Pressed ${keys}. ${note}` : `Pressed ${keys}.`, screen);
    },
  },
  {
    name: 'computer_scroll',
    effect: 'local',
    description: 'Scroll the mouse wheel at a position on your screen.',
    parameters: obj({ x: { type: 'integer' }, y: { type: 'integer' }, direction: { type: 'string', enum: ['up', 'down'] }, amount: { type: 'integer' } }, ['x', 'y', 'direction']),
    activity: 'on_its_computer',
    label: 'Scrolling',
    impl: async (a, ctx) => {
      const screen = await onScreen(ctx);
      await screen.scroll({ x: a.x, y: a.y, direction: a.direction, amount: a.amount ?? 3 });
      return shot(ctx, `Scrolled ${a.direction}.`, screen);
    },
  },
  {
    name: 'computer_drag',
    effect: 'write',
    description: 'Drag with the left mouse button from one point to another on your screen.',
    parameters: obj({ start_x: { type: 'integer' }, start_y: { type: 'integer' }, end_x: { type: 'integer' }, end_y: { type: 'integer' } }, ['start_x', 'start_y', 'end_x', 'end_y']),
    activity: 'on_its_computer',
    label: 'Dragging',
    impl: async (a, ctx) => {
      const screen = await onScreen(ctx);
      await screen.drag(a);
      return shot(ctx, 'Dragged.', screen);
    },
  },
  {
    name: 'open_browser',
    effect: 'local',
    description: 'Open a URL in a Chrome window on your screen (your own logged-in browser profile persists between uses). Returns a screenshot.',
    parameters: obj({ url: { type: 'string' } }, ['url']),
    activity: 'browsing_web',
    label: 'Browsing a site',
    impl: async (a, ctx) => {
      if (isSwarmSelfUrl(a?.url)) return { output: SELF_UI_REFUSAL, isError: true, summary: 'Refused to open the Swarm app', replan: true };
      const screen = await onScreen(ctx);
      await screen.openUrl(String(a.url));
      return shot(ctx, `Opened ${a.url}.`, screen);
    },
  },
  {
    name: 'save_file',
    effect: 'write_queryable',
    description: 'Save a report, notes, CSV, code or markdown as an immutable saved file. Confirms the filename and links to Artifacts. Use list_deliverables to find its ID before deliver_artifact.',
    parameters: obj({ filename: { type: 'string', description: 'e.g. briefing-2026-11-09.md' }, content: { type: 'string' } }, ['filename', 'content']),
    activity: 'drafting_file',
    label: 'Saving notes',
    impl: async (a, ctx) => {
      let name = String(a.filename).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
      if (!name || /^\.+$/.test(name)) name = 'file.txt';
      const content = Buffer.from(String(a.content), 'utf8');
      const artifact = recordArtifact({ userId: ctx.userId, botId: ctx.botId, jobId: ctx.jobId, filename: name, content });
      const library = workHash({ tab: 'Reports', botSlug: botSlug(getBotRow(ctx.botId)!) });
      return { output: `Saved ${name} to Artifacts. [View Artifacts](${library})`, summary: `Saved ${name}`, confirmation: `Saved ${name} to Artifacts. [View Artifacts](${library})`, savedFile: savedFileFor(artifact, content, library) };
    },
  },
  {
    name: 'shell',
    effect: 'write',
    description: 'Run a bash command on your own Linux computer (as root). Use for files, scripts, CLIs and quick data work. Output is truncated to 20k characters.',
    parameters: obj({ command: { type: 'string' }, timeout_seconds: { type: 'integer' } }, ['command']),
    activity: 'running_commands',
    label: 'Running commands',
    impl: async (a, ctx) => {
      const screen = computers.capabilities.shell ? await onScreen(ctx) : null;
      if (!screen?.shell) return { output: 'There is no shell on this computer. Use the browser tools instead.', summary: 'No shell' };
      const r = await screen.shell(String(a.command), Math.min(Math.max(a.timeout_seconds ?? 120, 1), 290));
      const out = (r.output ?? '').slice(-20000);
      return { output: JSON.stringify({ exit_code: r.exit_code, output: out }), summary: `exit ${r.exit_code}` };
    },
  },
  ...ROUTINE_CHECK_TOOLS,
  ...withEffects(COMPUTER_JOB_TOOLS, { computer_job_start: 'write', computer_job_poll: 'read', computer_job_tail: 'read', computer_job_cancel: 'write_idempotent', computer_job_list: 'read' }),
  // Native Mac only (capabilities.apps / capabilities.files, see computers/local.ts).
  {
    name: 'open_app',
    effect: 'local',
    description: 'Open an app on the user\'s Mac by name, or bring it to the front if it is already running, e.g. "Safari", "Notes", "Microsoft Excel", "System Settings". Use list_apps to see installed and running apps. Returns a screenshot.',
    parameters: obj({ app: { type: 'string', description: 'The app name as shown in Finder, without ".app".' } }, ['app']),
    activity: 'on_its_computer',
    label: 'Opening an app',
    impl: async (a, ctx) => {
      const screen = await onScreen(ctx);
      if (!screen.openApp) return { output: 'Opening apps by name is only available on a Mac. Use the computer_* tools instead.', summary: 'Not available' };
      const r = await screen.openApp(String(a.app ?? ''));
      return shot(ctx, `Opened ${r.app}.`, screen);
    },
  },
  {
    name: 'list_apps',
    effect: 'read',
    description: "List the apps on the user's Mac: the running apps (and which one is in front) and the installed apps you can open with open_app.",
    parameters: obj({}),
    activity: 'on_its_computer',
    label: 'Checking apps',
    impl: async (_a, ctx) => {
      const screen = await onScreen(ctx);
      if (!screen.listApps) return { output: 'Listing apps is only available on a Mac.', summary: 'Not available' };
      const r = await screen.listApps();
      return { output: JSON.stringify(r), summary: `${r.running.length} running` };
    },
  },
  {
    name: 'copy_file_to_mac',
    effect: 'write_queryable',
    description: "Copy a file from Swarm onto the user's Mac, into ~/Downloads/Swarm, so you can open it in a Mac app. Give either a Library path (e.g. \"Library/Uploads/abc123-report.pdf\", as shown when the user attached a file) or a saved artifact_id. Never overwrites: a file with the same name gets a numbered copy. Returns the path on the Mac. Up to 10 MB.",
    parameters: obj({ path: { type: 'string', description: 'A Library path such as Library/Uploads/abc123-report.pdf.' }, artifact_id: { type: 'string', description: 'A saved file id from list_deliverables.' } }),
    activity: 'drafting_file',
    label: 'Copying a file to the Mac',
    impl: async (a, ctx) => {
      const screen = await onScreen(ctx);
      if (!screen.saveFile) return { output: 'Copying files is only available on a Mac.', summary: 'Not available' };
      let name: string, data: Buffer;
      if (typeof a.artifact_id === 'string' && a.artifact_id) {
        const { artifact, content } = readArtifact(ctx.userId, a.artifact_id);
        if (artifact.botId !== ctx.botId) return { output: 'That saved file belongs to another Bot.', summary: 'Not found', isError: true };
        name = artifact.filename; data = content;
      } else if (typeof a.path === 'string' && a.path.trim()) {
        const rel = a.path.trim().replace(/^\/+/, '').replace(/^Library\//, '');
        data = await computers.files.read!(ctx.userId, ctx.botId, rel);
        name = rel.split('/').pop() || 'file';
      } else return { output: 'Give a Library path or an artifact_id.', summary: 'Nothing to copy', isError: true };
      const r = await screen.saveFile(name, data);
      return { output: `Copied to ${r.path} on the Mac.`, summary: `Copied ${name}` };
    },
  },
  {
    name: 'create_routine',
    effect: 'write_queryable',
    description: 'Create a recurring routine you will run on a schedule. `schedule` is a 5-field cron expression (minute hour day-of-month month day-of-week), e.g. "0 8 * * 1-5" for weekdays at 8:00. `prompt` is the instruction you will follow each time it runs.',
    parameters: obj({ name: { type: 'string' }, prompt: { type: 'string' }, schedule: { type: 'string' }, timezone: { type: 'string', description: 'Omit to use the account time zone. Supply an IANA zone only if the user explicitly chose a different zone; never guess.' } }, ['name', 'prompt', 'schedule']),
    activity: 'working',
    label: 'Setting up a routine',
    impl: async (a, ctx) => {
      // R2F-017: without an explicit zone a new routine follows the account time zone, not UTC.
      const timezone = routineTimezone({ ...ctx, operation: 'create_routine', supplied: a.timezone });
      // PAR-06 (limit_schedules on): limit:<provider>:once|every runs when that plan limit resets, not on a cron.
      try { if (!isLimitScheduleFor(ctx.botId, a.schedule)) validateRoutineSchedule(a.schedule, timezone); } catch (e: any) { return { output: `Invalid schedule: ${e.message}`, isError: true }; }
      const limit = checkRoutineCreate(ctx.botId, a.schedule, { timezone });
      if (limit) return { output: limit, summary: 'Routine not created' };
      const id = newId('rt');
      db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,1,?)').run(id, ctx.botId, a.name, a.prompt, a.schedule, timezone, now());
      const r = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(id));
      await scheduleRoutine(r);
      appendRow(ctx.botId, 'event', { type: 'event', event: 'routine-created', text: `Routine created: ${a.name} · ${describeCron(a.schedule)}`, ref: id });
      hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
      return { output: `Created the routine "${r.name}". Schedule: ${r.description} (${r.timezone}).`, summary: `Created routine ${a.name}`, confirmation: `Created the routine "${r.name}". Schedule: ${r.description} (${r.timezone}).` };
    },
  },
  {
    name: 'list_event_triggers',
    effect: 'read',
    description: 'List the event triggers a connected app offers (e.g. new email, new Slack message, new GitHub PR), with each trigger\'s config fields. Use before create_event_routine.',
    parameters: obj({ toolkit: { type: 'string', description: 'Composio toolkit slug, e.g. gmail, slack, github, googlecalendar' } }, ['toolkit']),
    activity: 'connecting_service',
    label: 'Using a connected app',
    impl: async (a) => ({ output: JSON.stringify(await listTriggerTypes(String(a.toolkit).toLowerCase())) }),
  },
  {
    name: 'create_event_routine',
    effect: 'write_queryable',
    description: 'Create a routine that runs whenever an event happens in a connected app (instead of on a schedule). `trigger_slug` comes from list_event_triggers; `config_json` is a JSON object string with that trigger\'s config fields (use "{}" if none). `prompt` is what you will do each time, given the event payload.',
    parameters: obj({ name: { type: 'string' }, prompt: { type: 'string' }, trigger_slug: { type: 'string' }, config_json: { type: 'string' } }, ['name', 'prompt', 'trigger_slug']),
    activity: 'working',
    label: 'Setting up a routine',
    impl: async (a, ctx) => {
      let config: Record<string, unknown> = {};
      try { config = a.config_json ? JSON.parse(a.config_json) : {}; } catch { return { output: 'config_json must be a JSON object string.' }; }
      const limit = checkRoutineCreate(ctx.botId, null);
      if (limit) return { output: limit, summary: 'Routine not created' };
      try {
        const r = await createEventRoutine(ctx.userId, ctx.botId, { name: a.name, prompt: a.prompt, trigger_slug: a.trigger_slug, config });
        appendRow(ctx.botId, 'event', { type: 'event', event: 'routine-created', text: `Routine created: ${a.name} · ${describeEvent(`event:${String(a.trigger_slug).toUpperCase()}`)}`, ref: r.id });
        hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
        return { output: `Created the event routine "${a.name}".`, summary: `Created event routine ${a.name}` };
      } catch (e: any) {
        return { output: `Could not create the trigger: ${e?.message ?? e}. If the app isn't connected, call request_app_connection first.` };
      }
    },
  },
  {
    name: 'stay_silent',
    effect: 'local',
    description: 'End this turn without sending the user anything. Use during check-ins, routines or bot-to-bot exchanges when there is nothing worth telling the user.',
    parameters: obj({ reason: { type: 'string' } }),
    activity: 'working',
    label: 'Finishing up',
    impl: async () => ({ output: 'OK, staying silent. End your turn now without writing a reply.', endTurn: true, summary: 'Stayed silent' }),
  },
  {
    name: 'set_checkins',
    effect: 'write_idempotent',
    description: "Turn proactive check-ins on or off and set when they happen (only the primary Bot does check-ins). times are local 24h 'HH:MM' strings; timezone is IANA (e.g. America/Los_Angeles). Ask the user for their timezone if you don't know it.",
    parameters: obj({ enabled: { type: 'boolean' }, times: { type: 'array', items: { type: 'string' } }, timezone: { type: 'string' } }, ['enabled']),
    activity: 'working',
    label: 'Updating check-ins',
    impl: async (a, ctx) => {
      try {
        const r = setCheckins(ctx.userId, { enabled: !!a.enabled, times: a.times, timezone: a.timezone });
        return { output: r.enabled ? `Check-ins are on at ${r.times.join(', ')} (${r.timezone}).` : 'Check-ins are off.', summary: r.enabled ? `Check-ins at ${r.times.join(', ')} ${r.timezone}` : 'Check-ins off' };
      } catch (e: any) {
        return { output: `Could not update check-ins: ${e?.message ?? e}` };
      }
    },
  },
  {
    name: 'list_routines',
    effect: 'read',
    description: 'List your routines.',
    parameters: obj({}),
    activity: 'working',
    label: 'Checking routines',
    impl: async (_a, ctx) => ({ output: JSON.stringify(listRoutines(ctx.botId)) }),
  },
  {
    name: 'update_routine',
    effect: 'write_idempotent',
    description: 'Change or pause one of your routines.',
    parameters: obj({ routine_id: { type: 'string' }, name: { type: 'string' }, prompt: { type: 'string' }, schedule: { type: 'string' }, timezone: { type: 'string', description: 'Omit to preserve the routine time zone. Supply an IANA zone only if the user asked to change it.' }, enabled: { type: 'boolean' } }, ['routine_id']),
    activity: 'working',
    label: 'Updating a routine',
    impl: async (a, ctx) => {
      const cur = db.prepare('SELECT * FROM routines WHERE id=? AND bot_id=?').get(a.routine_id, ctx.botId) as any;
      if (!cur) return { output: 'No such routine.', isError: true };
      const timezone = routineTimezone({ ...ctx, operation: 'update_routine', supplied: a.timezone, current: cur.timezone });
      const next = { ...cur, name: a.name ?? cur.name, prompt: a.prompt ?? cur.prompt, schedule: a.schedule ?? cur.schedule, timezone, enabled: a.enabled === undefined ? cur.enabled : a.enabled ? 1 : 0 };
      try { if (!isLimitScheduleFor(ctx.botId, next.schedule)) validateRoutineSchedule(next.schedule, next.timezone); } catch (e: any) { return { output: `Invalid schedule: ${e.message}`, isError: true }; }
      db.prepare('UPDATE routines SET name=?,prompt=?,schedule=?,timezone=?,enabled=? WHERE id=?').run(next.name, next.prompt, next.schedule, next.timezone, next.enabled, cur.id);
      const r = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(cur.id));
      if (r.enabled) await scheduleRoutine(r);
      else await unscheduleRoutine(r.id);
      appendRow(ctx.botId, 'event', { type: 'event', event: 'routine-updated', text: `Routine updated: ${r.name} · ${r.enabled ? r.description : 'Paused'}`, ref: r.id });
      hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
      return { output: `Updated the routine "${r.name}". ${r.enabled ? `Schedule: ${r.description} (${r.timezone}).` : 'The routine is paused.'}` };
    },
  },
  {
    name: 'delete_routine',
    effect: 'write_idempotent',
    description: 'Delete one of your routines.',
    parameters: obj({ routine_id: { type: 'string' } }, ['routine_id']),
    activity: 'working',
    label: 'Removing a routine',
    impl: async (a, ctx) => {
      const id = String(a.routine_id);
      const routine = db.prepare('SELECT r.id,r.name FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND r.bot_id=? AND b.user_id=?').get(id, ctx.botId, ctx.userId) as { id: string; name: string } | undefined;
      if (!routine) return { output: 'No such routine.', isError: true };
      await unscheduleRoutine(id);
      await deleteEventTrigger(id);
      db.prepare('DELETE FROM routines WHERE id=? AND bot_id=?').run(id, ctx.botId);
      hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
      return { output: `Deleted the routine "${routine.name}".` };
    },
  },
  {
    name: 'create_task',
    effect: 'write_queryable',
    description: 'Track a piece of work the user asked for as a task (use one per request when asked for several things at once).',
    parameters: obj({ title: { type: 'string' } }, ['title']),
    activity: 'working',
    label: 'Making a task',
    impl: async (a, ctx) => {
      const id = newId('task');
      db.prepare("INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES (?,?,?,'working',?,?)").run(id, ctx.botId, a.title, now(), now());
      hub.emit(ctx.userId, { type: 'tasks', botId: ctx.botId });
      return { output: `Created the task "${a.title}".` };
    },
  },
  {
    name: 'update_task',
    effect: 'write_idempotent',
    description: 'Update a task: state is working, needs_input, or done.',
    parameters: obj({ task_id: { type: 'string' }, state: { type: 'string', enum: ['working', 'needs_input', 'done'] }, note: { type: 'string' } }, ['task_id', 'state']),
    activity: 'working',
    label: 'Updating a task',
    impl: async (a, ctx) => {
      if (db.prepare('SELECT 1 FROM native_workflow_tasks w JOIN tasks t ON t.id=w.task_id WHERE w.task_id=? AND t.bot_id=?').get(a.task_id, ctx.botId)) {
        return { output: 'This task belongs to a verified workflow. Use complete_workflow_task with evidence, or control_workflow to change its execution state.', isError: true };
      }
      const task = db.prepare('SELECT title FROM tasks WHERE id=? AND bot_id=?').get(a.task_id, ctx.botId) as { title: string } | undefined;
      if (!task) return { output: 'No such task.', isError: true };
      db.prepare('UPDATE tasks SET state=?, note=COALESCE(?, note), updated_at=? WHERE id=? AND bot_id=?').run(a.state, a.note ?? null, now(), a.task_id, ctx.botId);
      hub.emit(ctx.userId, { type: 'tasks', botId: ctx.botId });
      const state = a.state === 'done' ? 'Done' : a.state === 'needs_input' ? 'Needs input' : 'Working';
      return { output: `Updated the task "${task.title}". Status: ${state}.` };
    },
  },
  {
    name: 'send_to_bot',
    effect: 'write',
    description: "Send a message to another Bot on the user's team using bot_id from the team roster to delegate work or ask a question. A unique bot_name is accepted for compatibility. If names are ambiguous, ask the user to choose before retrying by ID. Their reply will arrive later as a new message to you.",
    parameters: obj({ ...botTargetProperties, message: { type: 'string' } }, ['message']),
    activity: 'messaging_named',
    label: 'Messaging a Bot',
    impl: async (a, ctx) => {
      const target = resolveBotTarget(ctx.userId, a);
      if (!target) return { output: `No matching Bot. Team: ${JSON.stringify(listVisibleAgents(ctx.userId).map(botTargetChoice))}`, isError: true };
      if (target.id === ctx.botId) return { output: 'That is you.' };
      if (!selectedCli(ctx.userId) && ctx.depth >= 3) return { output: 'Internal request depth reached. Return this blocker to the current requester; keep internal output internal.' };
      const requestId = ctx.enqueueBotMessage(ctx.botId, target.id, String(a.message), ctx.depth + 1);
      return { output: `Request recorded for ${target.name}${requestId ? ` (${requestId})` : ""}. Execution may be deferred; a correlated result will return automatically.`, summary: `Requested ${target.name}` };
    },
  },
  {
    name: 'create_bot',
    effect: 'write_queryable',
    description: 'Create a permanent teammate directly from the master chat. Build a focused, self-contained brief from the user’s specifications and corrections. Saves identity, AGENTS.md, context, resources, handoffs and a portable setup, then prepares its separate browser/screen. Only the current primary Bot can create teammates. Use this for durable Bots; spawn_subagent is temporary.',
    parameters: (() => { const { $schema, ...schema } = z.toJSONSchema(creationSchema, { io: 'input' }); return schema; })(),
    activity: 'working',
    label: 'Creating a teammate',
    impl: createTeammate,
  },
  {
    name: 'replicate_bot',
    effect: 'write_queryable',
    description: 'Create another permanent teammate from an existing Bot’s complete saved role and configuration, with a new name and fresh browser profile. Does not copy browser logins, running tasks, schedules or chat history. Primary Bot only.',
    parameters: obj({ ...botTargetProperties, new_name: { type: 'string' } }, ['new_name']),
    activity: 'working', label: 'Replicating a teammate', impl: replicateTeammate,
  },
  {
    name: 'retry_bot_setup',
    effect: 'write_idempotent',
    description: 'Finish or retry a saved teammate’s computer setup after a connection or provisioning failure. Reuses the same Bot; never creates a duplicate. Primary Bot only.',
    parameters: obj(botTargetProperties),
    activity: 'working', label: 'Preparing a teammate’s computer', impl: retryTeammate,
  },
  {
    name: 'spawn_subagent',
    effect: 'write',
    description: 'Start a temporary helper with its own context and computer to work on an independent part of the task in parallel. Include the relevant context, ownership boundaries and expected evidence. Use merge_instructions to explain how its result will combine with the other work; consolidate required results before claiming completion. Subscription helpers can delegate again with no fixed helper-count or nesting-depth limit. API billing retains its helper and depth limits. Native goal/workflow runs use structured workflow delegation to preserve their budgets.',
    parameters: obj({ goal: { type: 'string', description: 'Self-contained task with everything the subagent needs to know' }, label: { type: 'string', description: 'Short name, e.g. "Acme research"' }, merge_instructions: { type: 'string', description: 'Expected result, evidence and how the parent should combine it with its own work or other helpers. Does not authorize publishing or a Git merge.' } }, ['goal']),
    activity: 'messaging_named',
    label: 'Starting a helper',
    impl: async (a, ctx) => {
      if (!selectedCli(ctx.userId) && ctx.depth >= 2) return { output: 'Subagents cannot start more subagents. Do the work yourself.' };
      try {
        const assignment = String(a.goal) + (a.merge_instructions ? `\n\nResult consolidation instructions:\n${a.merge_instructions}` : '');
        const sub = db.transaction(() => {
          const helper = createSubagent(ctx.botId, assignment, a.label);
          ctx.enqueueBotMessage(ctx.botId, helper.id, assignment, ctx.depth + 1);
          return helper;
        })();
        return { output: JSON.stringify({ ok: true, subagent_id: sub.id, name: sub.name, note: 'Work on your independent part in parallel. Gather the required helper results and reconcile them with your own work before claiming the overall task is complete. End your turn while waiting; results will arrive through your ordered queue.' }), summary: `Started ${sub.name}` };
      } catch (e: any) {
        return { output: String(e?.message ?? e) };
      }
    },
  },
  {
    name: 'list_subagents',
    effect: 'read',
    description: 'List your subagents with their status and latest message.',
    parameters: obj({}),
    activity: 'working',
    label: 'Checking on helpers',
    impl: async (_a, ctx) => ({ output: JSON.stringify(listSubagents(ctx.botId)) }),
  },
  {
    name: 'message_subagent',
    effect: 'write',
    description: 'Send a follow-up instruction to one of your subagents.',
    parameters: obj({ subagent_id: { type: 'string' }, message: { type: 'string' } }, ['subagent_id', 'message']),
    activity: 'messaging_named',
    label: 'Checking with a helper',
    impl: async (a, ctx) => {
      const sub = db.prepare('SELECT id FROM bots WHERE id=? AND parent_bot_id=?').get(a.subagent_id, ctx.botId) as any;
      if (!sub) return { output: 'No such subagent.', isError: true };
      ctx.enqueueBotMessage(ctx.botId, sub.id, String(a.message), ctx.depth + 1);
      return { output: 'Sent.' };
    },
  },
  {
    name: 'stop_subagent',
    effect: 'write_idempotent',
    description: 'Stop and remove one of your temporary helpers and all of its nested helpers. Keep needed results before removing the subtree.',
    parameters: obj({ subagent_id: { type: 'string' } }, ['subagent_id']),
    activity: 'working',
    label: 'Wrapping up a helper',
    impl: async (a, ctx) => {
      const { interrupt } = await import('./loop.js');
      const id = String(a.subagent_id);
      const child = db.prepare('SELECT id FROM bots WHERE id=? AND parent_bot_id=? AND user_id=?').get(id, ctx.botId, ctx.userId);
      if (!child) return { output: 'No such subagent.', isError: true };
      for (const descendantId of subagentTree(ctx.botId, id)) interrupt(descendantId);
      return deleteSubagent(ctx.botId, id) ? { output: 'Stopped and removed.' } : { output: 'No such subagent.', isError: true };
    },
  },
  {
    name: 'create_group',
    effect: 'write_queryable',
    description: "Create a group chat between the user and several Bots using bot_ids from the team roster. Unique bot_names are accepted for compatibility. Ask the user to disambiguate duplicate names before retrying by ID. It appears in the user's sidebar; when the user posts there, the relevant Bots answer.",
    parameters: obj({ name: { type: 'string' }, bot_ids: { type: 'array', items: { type: 'string' }, description: 'Immutable Bot IDs. Preferred; takes precedence over bot_names.' }, bot_names: { type: 'array', items: { type: 'string' }, description: 'Legacy unique display names.' } }, ['name']),
    activity: 'working',
    label: 'Setting up a group',
    impl: async (a, ctx) => {
      const ids: string[] = [];
      const names: string[] = [];
      const missing: string[] = [];
      const configuring: string[] = [];
      const byId = a.bot_ids !== undefined;
      const targets = z.array(z.string().trim().min(1)).parse(byId ? a.bot_ids : a.bot_names);
      for (const n of targets) {
        const b = resolveBotTarget(ctx.userId, byId ? { bot_id: n } : { bot_name: n });
        if (b && isConfiguring(b.id)) configuring.push(b.name);
        else if (b) { ids.push(b.id); names.push(b.name); } else missing.push(n);
      }
      if (configuring.length) return { output: `Activate ${configuring.join(', ')} before adding ${configuring.length > 1 ? 'them' : 'it'} to a group. Bots that are still being set up can't answer in groups.` };
      if (missing.length || new Set(ids).size < 2) return { output: `A group needs at least 2 distinct Bots and every target must resolve. Not found: ${missing.join(', ') || 'none'}.`, isError: true };
      const id = createRoom(ctx.userId, String(a.name), [...new Set(ids)]);
      appendRow(id, 'event', { type: 'event', event: 'bot-message', text: `Group created with ${names.join(', ')}` });
      return { output: `Created the group "${a.name}" with ${names.join(', ')}.`, summary: `Created group ${a.name}` };
    },
  },
  {
    name: 'post_to_group',
    effect: 'write',
    description: 'Post a message into a group chat you are a member of.',
    parameters: obj({ group_name: { type: 'string' }, text: { type: 'string' } }, ['group_name', 'text']),
    activity: 'messaging_named',
    label: 'Posting to the group',
    impl: async (a, ctx) => {
      const out = postToRoom(ctx.botId, String(a.group_name), String(a.text));
      const posted = out === 'Posted to the group.';
      return posted ? { output: out, summary: `Posted to ${a.group_name}`, endTurn: true } : { output: out, summary: `Could not post to ${a.group_name}`, isError: true };
    },
  },
  {
    name: 'update_profile',
    effect: 'write_idempotent',
    description: "Save the user's name and/or IANA time zone (e.g. \"America/New_York\") to their account, and mark onboarding complete when the first-chat setup is done. Primary Bot only. Only change the account time zone when the user explicitly asks in this chat.",
    parameters: obj({ name: { type: 'string' }, timezone: { type: 'string' }, onboarding_complete: { type: 'boolean' } }),
    activity: 'remembering',
    label: 'Updating your profile',
    impl: async (a, ctx) => {
      const tz = typeof a.timezone === 'string' && a.timezone.trim() ? a.timezone.trim() : undefined;
      if (tz) {
        try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { return { output: `"${tz}" is not a valid IANA time zone. Use a name like "Europe/London".` }; }
      }
      updateProfile(ctx.userId, { name: typeof a.name === 'string' ? a.name : undefined, timezone: tz, onboarded: a.onboarding_complete === true });
      if (tz) {
        adoptAccountTimezone(ctx.userId, tz);
        appendRow(ctx.botId, 'notice', { type: 'notice', text: `Account time zone changed to ${tz}. You can change it in Settings > Account.` });
        hub.emit(ctx.userId, { type: 'synopses', timezone: tz });
      }
      return { output: 'Saved.', summary: tz ? `Account time zone set to ${tz}` : a.onboarding_complete ? 'Onboarding done' : 'Profile updated' };
    },
  },
  {
    name: 'wait_for_browser_access',
    effect: 'local',
    description: 'When a page in your running browser requires the user to sign in or complete MFA, show the takeover card (your live screen with a Take over button) once and watch for the access screen to clear. First try available connected apps or authorized existing sessions. Preserve progress in checkpoint; never include passwords or codes. Does not enter credentials. Never use it when the browser itself did not start: no person can fix that. If the wait expires, ends the turn; the user can reply to resume.',
    parameters: obj({
      reason: { type: 'string', description: 'The specific action only the user can perform, without secrets.' },
      checkpoint: { type: 'string', description: 'Task, completed work, and exact next step after access returns. No secrets.' },
      resume_when: { type: 'string', description: 'Optional exact visible text expected only after access returns, such as an account dashboard heading. Required for an unrecognized login screen.' },
    }, ['reason', 'checkpoint']),
    activity: 'waiting_for_you',
    label: 'Waiting for browser access',
    impl: async (a, ctx) => {
      const reason = String(a.reason ?? '').trim().slice(0, 500);
      const checkpoint = String(a.checkpoint ?? '').trim().slice(0, 2000);
      if (!reason || !checkpoint) return { output: 'Provide the specific user action and a checkpoint of completed work and the next step.', replan: true };
      // A browser that is not running cannot be fixed by a person signing in: answer at once instead of waiting.
      const notRunning = (cause: string): ToolResult => ({ output: `The browser on your cloud computer is not running (${cause}). Waiting for the user cannot fix this, so no wait was started. Do not call wait_for_browser_access again for this. Tell the user in one plain sentence that the cloud browser did not start and that you can try again in a minute.`, isError: true, summary: 'Browser not running', replan: true });
      const failed = recentBrowserStartFailure(ctx.botId);
      if (failed) return notRunning(failed.reason);
      const screen = await onScreen(ctx);
      if (!screen.browser) return { output: 'Automatic access monitoring is unavailable on this computer. Use request_takeover with the checkpoint so the user can act on your screen. After their reply, inspect a fresh screenshot.', replan: true };
      const read = async () => {
        try { return await screen.browser!('browser_snapshot', {}); }
        catch (error) { const cause = browserStartReason(error instanceof Error ? error.message : error); throw cause ? new BrowserNotRunning(cause) : error; }
      };
      const { turnSignal } = await import('./loop.js');
      const configured = Number(process.env.BROWSER_ACCESS_WAIT_MIN ?? 10);
      const timeoutMs = (Number.isFinite(configured) && configured > 0 ? Math.min(configured, 30) : 10) * 60_000;
      let card: number | null = null;
      const userDone = new AbortController();
      try {
        const result = await waitForBrowserAccess({
          read, signal: turnSignal(ctx.botId), timeoutMs, userDone: userDone.signal,
          resumeWhen: typeof a.resume_when === 'string' ? a.resume_when.slice(0, 300) : undefined,
          onWaiting: () => {
            appendRow(ctx.botId, 'message', { type: 'message', role: 'assistant', text: `${reason}\nTake over my screen below. I'll check for access to return for up to ${Math.ceil(timeoutMs / 60_000)} minutes.\n\nProgress saved: ${checkpoint}` });
            card = postTakeover(ctx.botId, { reason, checkpoint, jobId: ctx.jobId });
            registerTakeoverWaiter(ctx.botId, card, () => userDone.abort());
            setLive(ctx.botId, { awaiting: { reason, since: Date.now() } });
          },
        });
        if (result.status === 'aborted') return { output: 'Access wait stopped. Preserve the checkpoint; do not continue acting.', endTurn: true };
        if (result.status === 'user_done') return { output: `The user tapped "I'm done" after taking over your screen. Verify the intended account and actual access on this fresh page, then continue from the checkpoint without repeating completed writes. If access is still blocked, use request_takeover once more and say what is missing.\nCheckpoint: ${checkpoint}\n${result.page ? browserText(result.page) : '(The page could not be read; take a fresh snapshot.)'}`, replan: true, summary: 'You finished on the screen' };
        if (result.status === 'unrecognized') return { output: `No recognizable access blocker was found. Inspect the current page; continue if access already works. If human help is still necessary, use request_takeover with the checkpoint, or provide resume_when for an unfamiliar login.\n${result.page ? browserText(result.page) : ''}`, replan: true };
        if (result.status === 'timeout') {
          if (card !== null) settleTakeover(ctx.botId, card, 'expired');
          appendRow(ctx.botId, 'message', { type: 'message', role: 'assistant', text: `I couldn't confirm browser access before the wait expired. Complete the step on my screen, then reply here to continue.\n\nProgress saved: ${checkpoint}` });
          postTakeover(ctx.botId, { reason: `Complete the step on my screen, then reply here: ${reason}`, checkpoint, jobId: ctx.jobId });
          return { output: `Access wait expired. Stop here. Resume from this checkpoint after the user replies: ${checkpoint}`, endTurn: true };
        }
        if (card !== null) settleTakeover(ctx.botId, card, 'done');
        return { output: `The access screen is no longer visible in two consecutive observations. Verify the intended account and actual access on this fresh page, then continue from the checkpoint without repeating completed writes.\nCheckpoint: ${checkpoint}\n${browserText(result.page!)}`, replan: true, summary: 'Access screen cleared' };
      } catch (error) {
        if (error instanceof BrowserNotRunning) { if (card !== null) settleTakeover(ctx.botId, card, 'expired'); return browserStartFailed(ctx.botId, error.reason); }
        throw error;
      } finally {
        if (card !== null) releaseTakeoverWaiter(ctx.botId, card);
        setLive(ctx.botId, { awaiting: null });
      }
    },
  },
  {
    name: 'present_draft',
    effect: 'local',
    description: 'Show a copyable draft only when the user explicitly asks for text only or says they will copy and send it themselves (an email, Slack or chat message). Nothing is sent or saved in an app and no approval is requested. Otherwise, for an email draft when Gmail is connected, use its draft action through SWARM_APPS_SEARCH and SWARM_APPS_EXECUTE.',
    parameters: obj({
      channel: { type: 'string', enum: ['email', 'slack', 'message'] },
      to: { type: 'string', description: 'Recipient as the user would write it, for example a name, address or channel. Use an empty string if unknown.' },
      subject: { type: 'string', description: 'Email subject, when there is one.' },
      text: { type: 'string', description: 'The full draft text.' },
    }, ['channel', 'to', 'text']),
    activity: 'working',
    label: 'Preparing a draft',
    impl: async (a, ctx) => {
      const args = z.object({
        channel: z.enum(['email', 'slack', 'message']),
        to: z.string().trim().max(500),
        subject: z.string().trim().max(500).optional(),
        text: z.string().trim().min(1).max(20000),
      }).strict().parse(a);
      // A draft card is not an approval: approvalId stays empty and nothing is ever sent from it (PD-R2-04 B).
      appendRow(ctx.botId, 'card', { type: 'card', card: 'draft', channel: args.channel, to: args.to || 'Recipient', ...(args.subject ? { subject: args.subject } : {}), text: args.text, approvalId: '', status: 'pending' });
      return { output: 'Draft shown to the user. Nothing was sent.', summary: 'Draft shown' };
    },
  },
  {
    name: 'ask_user',
    effect: 'local',
    description: 'Show a question card when the user explicitly asks you to ask a question or you need their decision before continuing. Use options ["Yes", "No"] for yes/no questions, or concrete choices for multiple choice. The card appears in Waiting on you; a plain-text question does not. Ends your turn; wait for their answer as their next message before continuing. Keep rhetorical or drafted questions in ordinary prose. Set takeover: true when the question asks the user to sign in or act on your screen: the card then shows your live screen with a Take over button. Never paste screen links.',
    parameters: obj({ question: { type: 'string' }, options: { type: 'array', items: { type: 'string' } }, takeover: { type: 'boolean', description: 'The user must sign in or act on your screen; show your live screen with Take over.' } }, ['question', 'options']),
    activity: 'waiting_for_you',
    label: 'Waiting on you',
    impl: async (a, ctx) => {
      const question = String(a.question ?? ''), options = (Array.isArray(a.options) ? a.options : []).map(String).slice(0, 6);
      const takeover = a.takeover === true || asksForTakeover(question, options);
      appendRow(ctx.botId, 'card', { type: 'card', card: 'question', jobId: ctx.jobId, question, options, status: 'pending', ...(takeover ? { takeoverBotId: ctx.botId } : {}) });
      return { output: 'Question shown to the user. Stop here and wait for their answer.', endTurn: true };
    },
  },

];

/**
 * Playwright browser tools by effect. Moving around the Bot's own browser is local; anything that can submit,
 * type, upload or run script on a page is a write. A regenerated tool missing here stays untagged (write).
 */
const BROWSER_EFFECTS: Record<string, EffectClass> = {
  browser_navigate: 'local', browser_navigate_back: 'local', browser_snapshot: 'read', browser_click: 'write', browser_type: 'write',
  browser_fill_form: 'write', browser_select_option: 'write', browser_press_key: 'write', browser_hover: 'local', browser_drag: 'write',
  browser_file_upload: 'write', browser_handle_dialog: 'write', browser_tabs: 'local', browser_wait_for: 'read',
  browser_take_screenshot: 'read', browser_find: 'read', browser_evaluate: 'write', browser_console_messages: 'read',
  browser_network_requests: 'read', browser_network_request: 'read',
};

// Playwright browser tools (cloud VMs): every web action runs on the Bot's own Chrome through Playwright MCP.
// Registered always; offered to Bots only when the computer provider has them (functionSchemas).
{
  for (const b of BROWSER_TOOLS) {
    TOOLS.push({
      name: b.name,
      ...(Object.hasOwn(BROWSER_EFFECTS, b.name) ? { effect: BROWSER_EFFECTS[b.name] } : {}),
      description: b.description,
      parameters: b.parameters,
      activity: 'browsing_web',
      label: 'Using the browser',
      impl: async (a, ctx) => {
        // Vault references in browser_type/browser_fill_form are filled server side and never returned.
        const vault = await maybeVaultFill(b.name, a ?? {}, ctx);
        if (vault) return vault;
        if (isSwarmSelfUrl((a as { url?: unknown } | undefined)?.url)) return { output: SELF_UI_REFUSAL, isError: true, summary: 'Refused to open the Swarm app', replan: true };
        const screen = await onScreen(ctx);
        if (!screen.browser) return { output: 'Browser tools are not available on this computer.', summary: 'No browser', isError: true };
        const recovery = ctx.recovery ?? new BrowserRecovery();
        if (recovery.blocked(b.name, a ?? {})) {
          // The person/page may have made progress since the last observation. Recheck before skipping.
          const fresh = await screen.browser('browser_snapshot', {});
          recovery.observe('browser_snapshot', {}, fresh);
          if (recovery.blocked(b.name, a ?? {})) return { output: `Skipped an action that already produced the same observed state twice. Inspect this page and change approach; use wait_for_browser_access if only the user can restore access, or ask_user for an unresolved decision.\n${browserText(fresh)}`, summary: 'Repeated ineffective action skipped', isError: true, replan: true };
        }
        const navigationSource = b.name === 'browser_navigate' ? await browserNavigationSource(screen) : undefined;
        let r: BrowserResult;
        try { r = await screen.browser(b.name, a ?? {}); }
        catch (error) {
          recovery.observe(b.name, a ?? {}, { isError: true, content: [{ type: 'text', text: String(error) }] });
          // The browser itself did not start: a clear failure, retry once, never a wait for a human.
          const cause = browserStartReason(error instanceof Error ? error.message : error);
          if (cause) return browserStartFailed(ctx.botId, cause);
          const failed = { isError: true, content: [{ type: 'text' as const, text: String(error) }] };
          if (await browserNavigationNotSent(b.name, a, failed, screen, navigationSource)) return { output: String(error), isError: true, summary: 'Navigation failed before sending', replan: true };
          throw error;
        }
        browserStarted(ctx.botId);
        const recoveryResult = recovery.observe(b.name, a ?? {}, r);
        let handedOff = false;
        let captchaStopped = false;
        // A CAPTCHA or human check: never solved by the Bot. Hand the page to the user, wait, then continue.
        if (r.captcha && screen.captcha) {
          handedOff = true;
          const { turnSignal } = await import('./loop.js');
          const outcome = await handOffCaptcha(ctx.botId, screen, r.captcha, turnSignal(ctx.botId));
          captchaStopped = !outcome.solved;
          if (captchaStopped && !turnSignal(ctx.botId)?.aborted) {
            appendRow(ctx.botId, 'message', { type: 'message', role: 'assistant', text: 'The human check is still blocking this step. Complete it on my screen, then reply here to continue.' });
            postTakeover(ctx.botId, { reason: 'Complete the human check on my screen, then reply here.', jobId: ctx.jobId });
          }
          const page = outcome.solved ? await screen.browser('browser_snapshot', {}).catch(() => null) : null;
          const pageText = page ? page.content.filter((c) => c.type === 'text').map((c) => (c as { text: string }).text).join('\n') : '';
          r = { content: [{ type: 'text', text: captchaOutcome(r.captcha, outcome, pageText) }], isError: false };
        }
        let text = r.content.filter((c) => c.type === 'text').map((c) => (c as { text: string }).text).join('\n');
        if (text.length > 40000) text = text.slice(0, 40000) + '\n…(truncated; use browser_find or a smaller snapshot depth)';
        if (recoveryResult.note && !handedOff) text += `\n\n[Browser recovery]\n${recoveryResult.note}`;
        const images = r.content.filter((c) => c.type === 'image') as { data: string; mimeType: string }[];
        const output = images.length
          ? [{ type: 'input_text', text: text || 'Screenshot:' }, ...images.map((i) => ({ type: 'input_image', image_url: `data:${i.mimeType};base64,${i.data}`, detail: 'high' }))]
          : text || '(no output)';
        const what = b.name === 'browser_navigate' ? `Opened ${String(a?.url ?? '')}` : b.name.replace(/^browser_/, '').replace(/_/g, ' ');
        // An explicit page screenshot is also shown in the chat (fix 1205-b); the model still receives the image.
        const savedFile = b.name === 'browser_take_screenshot' && r.isError !== true && images[0] ? saveScreenshot(ctx, { image: images[0].data, mime: images[0].mimeType }) : undefined;
        if (savedFile && Array.isArray(output) && output[0] && 'text' in output[0]) output[0] = { ...output[0], text: `${output[0].text}\nThis screenshot is shown inline in the chat.` };
        // Playwright may return an error after submitting/clicking or running page script.
        // Local browser movement can also send requests, so only observation tools are exempt.
        const outcomeUnknown = r.isError === true && !COMPUTER_READ_TOOLS.has(b.name)
          && !await browserNavigationNotSent(b.name, a, r, screen, navigationSource);
        return { output, isError: r.isError === true, outcomeUnknown, summary: r.isError ? `${what} failed` : what, replan: handedOff || recoveryResult.replan, endTurn: captchaStopped, ...(savedFile ? { savedFile } : {}) };
      },
    });
  }
}

// S6 test runs: an outbound call in a test run becomes a draft (routines/test-run.ts); other runs are unchanged.
export const toolMap = new Map(TOOLS.map((t) => [t.name, withTestRunDrafts(t)]));
registerEffects(toolMap);

// Setup readiness reads the live computer without bot-setup importing the providers.
bindComputerStateSource((userId) => computers.state(userId));

export function allowedDuringSetup(botId: string, toolName: string) {
  return !isConfiguring(botId) || ['ask_user', 'save_agent_setup', 'get_platform_state', 'list_app_connections', 'search_apps', 'request_app_connection', 'SWARM_APPS_SEARCH', 'SWARM_APPS_EXECUTE'].includes(toolName);
}

/**
 * Group chat turns (R2F-001, PD-R2-05 option B) get an explicit allowlist: posting to the group, staying
 * silent and reading Swarm's own records. Connected apps, MCP tools, the computer and browser, delivery,
 * hand-offs to other Bots, routines and anything that writes a card in the member's own chat are not
 * offered, so a group message can never reach another app or ask for approval. New tools stay out of
 * group turns until they are added here on purpose.
 */
export const GROUP_TURN_TOOLS: ReadonlySet<string> = new Set([
  'post_to_group', 'stay_silent',
  'session_search', 'recall', 'list_skills', 'read_skill',
  'list_routines', 'list_deliverables', 'routine_history', 'get_workflows', 'list_subagents',
  'get_team_state', 'get_team_records', 'read_team_source', 'read_team_job',
  'tool_search', 'tool_describe', 'tool_call',
]);
export const allowedInGroupTurn = (toolName: string) => GROUP_TURN_TOOLS.has(toolName);

export function functionSchemas(botId?: string, ctx?: Pick<ToolCtx, 'userId' | 'jobId' | 'depth' | 'roomId'>) {
  const bot = botId ? getBotRow(botId) : null;
  const canCreate = !!bot?.is_primary && !bot.hidden && bot.kind !== 'room';
  const uiAvailable = !!botId && uiToolsOffered({ botId, ...ctx });
  const handoffsAvailable = !!bot && bot.kind !== 'room' && (!ctx?.userId || ctx.userId === bot.user_id) && handoffsEnabled(bot.user_id);
  // The same decision loop.ts sends to the CLI as webSearch, so a turn never loses both search paths.
  const search = { nativeSearch: nativeWebSearchForTurn(ctx?.userId ?? bot?.user_id ?? currentUserId(), botId ?? currentBotId(), ctx?.roomId), serverSearch: serverSearchConfigured() };
  const offeredTools = TOOLS.flatMap(tool => { const offered = researchToolForModel(tool, search); return offered ? [offered] : []; });
  return offeredTools.filter(t => !handoffToolNames.has(t.name) || handoffsAvailable).filter((t) => (!UI_TOOL_NAMES.has(t.name) || uiAvailable) && (!botId || allowedDuringSetup(botId, t.name)) && (t.name !== 'save_agent_setup' || !!botId && isConfiguring(botId)))
    .filter(t => !REQUIREMENTS_TOOL_NAMES.has(t.name) || uiAvailable && !!bot && uiAdaptEnabled(db, bot.user_id))
    .filter(t => !ROUTINE_FOLLOWUP_TOOL_NAMES.has(t.name) || routineFollowupsOffered(ctx?.jobId))
    .filter(t => !WAIT_TOOL_NAMES.has(t.name) || waitToolsOffered(bot))
    .filter((t) => (!['create_bot', 'replicate_bot', 'retry_bot_setup', 'update_profile', 'inspect_teammate_setup', 'prepare_teammate_setup', 'get_team_state', 'get_team_records', 'read_team_source', 'read_team_job'].includes(t.name) || canCreate)).filter((t) => t.name !== 'shell' || computers.capabilities.shell).filter((t) => !COMPUTER_JOB_TOOL_NAMES.has(t.name) || computers.capabilities.jobs === true).filter((t) => !t.name.startsWith('browser_') || computers.capabilities.browser).filter((t) => !MAC_APP_TOOLS.has(t.name) || computers.capabilities.apps === true).filter((t) => t.name !== 'copy_file_to_mac' || computers.capabilities.files === true).map((t) => ({
    type: 'function',
    name: t.name,
    description: (computers.toolDescriptions?.[t.name] ?? t.description) +
      (bot && (t.name === 'create_routine' || t.name === 'update_routine')
        ? ` The account time zone is ${accountTimezone(bot.user_id)}. ${t.name === 'create_routine' ? 'Omit timezone to use it.' : 'Omit timezone to preserve the existing routine zone.'} Only supply a different zone if the user explicitly chose it.` : ''),
    parameters: computerJobParameters(t, botId, ctx?.userId),
  }));
}

// ---------- approvals policy ----------

/** Policy keys for computer use; "Always allow" stores one of these in policies. */
export const COMPUTER_POLICY_TITLES = { computer: 'Computer: use its cloud computer', browser: 'Browser: use its browser', shell: 'Shell: run commands on its computer' } as const;
export type ComputerPolicyKey = keyof typeof COMPUTER_POLICY_TITLES;
/** The same policies, worded for an account whose Bots use the user's own Mac. */
export const MAC_POLICY_TITLES: Record<ComputerPolicyKey, string> = { computer: 'Computer: use your Mac', browser: 'Browser: use a browser on your Mac', shell: 'Shell: run commands on your Mac' };
export const computerPolicyTitle = (userId: string, family: ComputerPolicyKey) => (usesMacFor(userId) ? MAC_POLICY_TITLES : COMPUTER_POLICY_TITLES)[family];
const MAC_APP_TOOLS = new Set(['open_app', 'list_apps']);
/** Observation-only tools never change anything, so they do not ask. */
const COMPUTER_READ_TOOLS = new Set(['list_apps', 'computer_screenshot', 'browser_snapshot', 'browser_take_screenshot', 'browser_find', 'browser_console_messages', 'browser_network_requests', 'browser_network_request', 'browser_wait_for', 'wait_for_browser_access', 'computer_job_poll', 'computer_job_tail', 'computer_job_list']);
export function computerFamily(toolName: string): ComputerPolicyKey | null {
  if (COMPUTER_READ_TOOLS.has(toolName)) return null;
  if (toolName === 'shell' || toolName === 'computer_job_start' || toolName === 'computer_job_cancel') return 'shell';
  if (toolName === 'open_app' || toolName === 'copy_file_to_mac') return 'computer';
  if (toolName.startsWith('computer_')) return 'computer';
  if (toolName === 'open_browser' || toolName.startsWith('browser_')) return 'browser';
  return null;
}

export type Decision = 'allow' | 'ask' | 'block';

function sessionSearchTitle(args: any): string {
  const query = typeof args?.query === 'string' ? args.query.replace(/\s+/g, ' ').trim() : '';
  const preview = query.length > 120 ? `${query.slice(0, 117).trimEnd()}...` : query;
  return `search your past chats${preview ? ` for ${preview}` : ''}`;
}

export function policyFor(userId: string, toolName: string, args: any, botId?: string): { decision: Decision; key: string; toolkit?: string; title: string } {
  if (toolMap.has(toolName) && usesMacFor(userId) && isRiskyMacAction(toolName, args)) {
    const key = `mac-risk:${toolName}`;
    const policy = db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, key) as { mode: string } | undefined;
    return { decision: policy?.mode === 'blocked' ? 'block' : 'ask', key, title: MAC_RISK_TITLE };
  }
  if (!selectedCli(userId) && toolName === 'update_profile' && typeof args?.timezone === 'string' && args.timezone.trim()) {
    // Never let an old Always allow policy authorize future account-wide changes.
    return { decision: 'ask', key: 'update_profile:timezone', title: `change your account time zone to ${args.timezone.trim()}` };
  }
  if (asksBeforeEveryAction(userId)) {
    // Catalog lookup only describes available tools. The resolved action still
    // passes through policy before it can read data or change anything.
    if (toolName === 'tool_search' || toolName === 'tool_describe') {
      return { decision: 'allow', key: toolName, title: toolName };
    }
    // Maximum grants are exact-tool and account scoped, separate from Standard grants.
    const action = toolName === 'SWARM_APPS_EXECUTE' ? `${toolName}:${String(args?.tool_slug ?? '')}` : toolName;
    const key = `${MAX_APPROVAL_PREFIX}${action}${toolName.startsWith('mcp_') || ['deliver_artifact', 'retry_delivery'].includes(toolName) ? `:bot:${botId ?? ''}` : ''}`;
    const saved = db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, key) as { mode: string } | undefined;
    return { decision: saved?.mode === 'always_allow' ? 'allow' : saved?.mode === 'blocked' ? 'block' : 'ask', key,
      ...(toolName === 'SWARM_APPS_EXECUTE' ? { toolkit: String(args?.tool_slug ?? '').split('_')[0].toLowerCase() } : {}),
      title: toolName === 'session_search' ? sessionSearchTitle(args)
        : toolName === 'SWARM_APPS_EXECUTE' ? humanizeSlug(String(args?.tool_slug ?? 'app action')) : action.replace(/_/g, ' ').toLowerCase() };
  }
  if (toolName === 'deliver_artifact' || toolName === 'retry_delivery') {
    const key = `${toolName}:bot:${botId ?? ''}`;
    const policy = db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, key) as { mode: string } | undefined;
    return { decision: policy?.mode === 'blocked' ? 'block' : !isExternalOnBehalfAction(toolName, args) || policy?.mode === 'always_allow' ? 'allow' : 'ask', key, title: toolName === 'retry_delivery' ? 'retry delivery of the saved report' : `deliver the saved report via ${String(args?.channel ?? 'messaging')}` };
  }
  if (toolName.startsWith('mcp_')) {
    const match = botId ? findMcpTool(userId, toolName, botId) : undefined;
    const key = `${toolName}:bot:${botId ?? ''}`;
    const policy = db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, key) as { mode: string } | undefined;
    return { decision: !match || policy?.mode === 'blocked' ? 'block' : policy?.mode === 'always_allow' || !match.server.config.requireApproval && !isExternalAppWrite(match.tool.name) ? 'allow' : 'ask', key, title: match ? `MCP: use ${match.tool.name} on ${match.server.config.name}` : 'MCP: use an unavailable tool' };
  }
  if (toolMap.has(toolName)) {
    // Bots' own computers run without approval by default. The account can opt in to asking first.
    const family = computerFamily(toolName);
    if (family && accountPreferences(userId).askBeforeComputer) {
      const policy = db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, family) as { mode: string } | undefined;
      return { decision: policy?.mode === 'blocked' ? 'block' : policy?.mode === 'always_allow' ? 'allow' : 'ask', key: family, title: computerPolicyTitle(userId, family) };
    }
    return { decision: 'allow', key: toolName, title: toolName };
  }
  const slugs = innerToolSlugs(toolName, args);
  if (!slugs.length) return { decision: 'allow', key: toolName, title: toolName };
  let decision: Decision = 'allow';
  let key = slugs[0];
  for (const slug of slugs) {
    const p = db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, slug) as any;
    const mode = p?.mode ?? (!isExternalOnBehalfAction(toolName, args) && isReadOnlySlug(slug) && !isExternalAppWrite(slug) ? 'always_allow' : 'needs_approval');
    if (mode === 'blocked') return { decision: 'block', key: slug, title: humanizeSlug(slug) };
    if (mode === 'needs_approval') { decision = 'ask'; key = slug; }
  }
  return { decision, key, toolkit: key.split('_')[0].toLowerCase(), title: humanizeSlug(key) };
}

export type ExecutionPolicy = ReturnType<typeof policyFor> & { readOnlyApps: boolean };

/**
 * Text execution policy: only owner-scoped, exact provider metadata can auto-allow an app read.
 * Pass readOnlyApps through the individual call's ToolCtx, including after approval resumes.
 * Discovery can be cached; executeComposio rechecks the read-only attestation before dispatch.
 */
export async function executionPolicyFor(userId: string, toolName: string, args: any, botId?: string): Promise<ExecutionPolicy> {
  // Vault fills add their own per-use approval (cards always, logins per item, any origin mismatch). A blocked
  // tool stays blocked; otherwise one approval card covers both the vault and the normal policy.
  const vault = botId ? await vaultPolicy(userId, botId, toolName, args) : null;
  const result = await appExecutionPolicyFor(userId, toolName, args, botId);
  if (vault?.decision === 'ask' && result.decision !== 'block') return { decision: 'ask', key: vault.key, title: vault.title, readOnlyApps: false };
  return result;
}

async function appExecutionPolicyFor(userId: string, toolName: string, args: any, botId?: string): Promise<ExecutionPolicy> {
  const base = policyFor(userId, toolName, args, botId);
  if (asksBeforeEveryAction(userId) || toolName !== 'SWARM_APPS_EXECUTE') return { ...base, readOnlyApps: false };
  const slug = typeof args?.tool_slug === 'string' ? args.tool_slug : '';
  const savedDecision = (): Decision | undefined => {
    const saved = db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, slug) as { mode: string } | undefined;
    return saved ? saved.mode === 'blocked' ? 'block' : saved.mode === 'always_allow' ? 'allow' : 'ask' : undefined;
  };
  const saved = savedDecision();
  if (saved) return { ...base, decision: saved, readOnlyApps: false };
  let readOnlyApps = false;
  if (typeof args?.connectionId === 'string' && Number.isSafeInteger(args?.revision) && args.revision > 0
    && /^[A-Z][A-Z0-9_]{2,199}$/.test(slug) && !slug.startsWith('COMPOSIO_')) {
    try {
      const account = (await connectionsDetail(userId, { signal: AbortSignal.timeout(15_000) })).find(c => c.id === args.connectionId && c.status === 'ACTIVE' && !c.isDisabled);
      if (account && (account.revision === undefined || account.revision === args.revision)) {
        const result = await executeComposio(userId, 'SWARM_APPS_SEARCH', {
          toolkit: account.toolkit, query: slug, connectionId: account.id,
        }, { readOnly: true });
        const discovery = result.data as { connectionId?: unknown; revision?: unknown; tools?: { slug?: unknown; readOnly?: unknown }[] } | undefined;
        const exact = Array.isArray(discovery?.tools) ? discovery.tools.filter(t => t?.slug === slug) : [];
        readOnlyApps = result.successful !== false && !result.error
          && discovery?.connectionId === account.id && discovery.revision === args.revision
          && exact.length === 1 && exact[0].readOnly === true && !isExternalOnBehalfAction(toolName, args, true);
      }
    } catch { /* Unavailable or untrusted metadata never grants permission. */ }
  }
  if (asksBeforeEveryAction(userId)) return { ...policyFor(userId, toolName, args, botId), readOnlyApps: false };
  // A user may change a saved policy while discovery is in flight.
  const current = savedDecision();
  return { ...base, decision: current ?? (readOnlyApps ? 'allow' : 'ask'), readOnlyApps: current ? false : readOnlyApps };
}

export function humanizeSlug(slug: string) {
  const parts = slug.split('_');
  const app = parts.shift() ?? '';
  // The toolkit's display name ("Hacker News"), never the upper case slug.
  return `${appName(app) ?? app.charAt(0) + app.slice(1).toLowerCase()}: ${parts.join(' ').toLowerCase()}`;
}

export async function runComposioTool(ctx: ToolCtx, name: string, args: any): Promise<ToolResult> {
  const draft = testRunDraft(ctx, name, args); if (draft) return draft;
  const app = String(args?.tool_slug ?? '').startsWith('GMAIL_') || args?.toolkit === 'gmail' ? 'Gmail' : 'The connected app';
  const caution = name === 'SWARM_APPS_EXECUTE' && !ctx.readOnlyApps ? ' Check the app for changes before repeating this action.' : '';
  const failed = (error: unknown): ToolResult => {
    const failure = appFailure(error);
    const message = `${app}: ${failure.message}${caution}`;
    console.warn('[app-operation]', { tool: safeToolName(name), action: safeToolName(args?.tool_slug ?? name), code: failure.code });
    const status = (error as any)?.status ?? (error as any)?.cause?.status;
    const definitive = ['app_auth', 'app_access', 'app_rate_limit', 'app_selection', 'app_arguments', 'app_tool_selection'].includes(failure.code)
      || status === 404 || status === 405;
    return { output: message, summary: message, isError: true,
      outcomeUnknown: isWriteClass(effectOf(name, args)) && !definitive };
  };
  try {
    // A no-login app the user enabled from its Connect card has no account: discovery runs directly.
    if (name === 'SWARM_APPS_SEARCH' && typeof args?.toolkit === 'string' && !ctx.roomId && !(!isTenant && enabledNoAuthToolkits(ctx.userId).has(args.toolkit))) {
      // A successful empty account lookup is different from an unavailable provider.
      // Offer the existing Connect card before discovery can fail with a generic error.
      const accounts = visibleConnections(await connectionsDetail(ctx.userId, { signal: AbortSignal.timeout(15_000) }));
      if (!accounts.some(account => account.toolkit === args.toolkit && account.status === 'ACTIVE' && !account.isDisabled)) {
        const info = await toolkitInfo(args.toolkit);
        if (info) return requestAppConnection({ toolkit: info.slug,
          reason: connectionRequiredMessage(info.name, accounts.some(account => account.toolkit === args.toolkit)) }, ctx);
      }
    }
    const r = await executeComposio(ctx.userId, name, args, { readOnly: isConfiguring(ctx.botId) || ctx.readOnlyApps === true });
    const ok = r.successful !== false && !r.error && (!r.resultType || ['completed', 'success'].includes(r.resultType));
    if (!ok) return failed(r.error);
    let out = JSON.stringify(r.data ?? null);
    if (out.length > 60000) out = out.slice(0, 60000) + '…(truncated)';
    return { output: out, summary: 'done' };
  } catch (error: any) {
    // This local policy refusal is safe and must remain distinct from connection errors.
    if (error?.message === 'Setup requires a provider-verified read-only app tool. Write or unknown tool metadata is refused.') throw error;
    // Provider bodies can contain private app data. Expose classifications only.
    // A provider HTTP error alone does not prove a private account has expired.
    // Only a fresh discovery lookup may produce reconnection guidance and a card.
    // An execution failure can have an uncertain outcome, even if auth expired.
    const toolkit = typeof args?.toolkit === 'string' ? args.toolkit : String(args?.tool_slug ?? '').split('_')[0].toLowerCase();
    if (name === 'SWARM_APPS_SEARCH' && ([401, 403, 404, 409].includes(error?.status) || /connection not found/i.test(String(error?.message)))) {
      try {
        const accounts = visibleConnections(await connectionsDetail(ctx.userId, { signal: AbortSignal.timeout(15_000) }));
        if (!ctx.roomId && !accounts.some(a => a.toolkit === toolkit && a.status === 'ACTIVE' && !a.isDisabled)) {
          return await requestAppConnection({ toolkit, reason: connectionRequiredMessage(app, accounts.some(a => a.toolkit === toolkit)) }, ctx);
        }
      } catch { /* Keep unavailable status distinct from a confirmed missing connection. */ }
    }
    return failed(error);
  }
}

export function activityFor(name: string, args?: unknown): { kind: ActivityKind; label: string } {
  const appLabel = appToolLabel(name, args);
  if (appLabel) return { kind: 'connecting_service', label: appLabel };
  // "DeepWiki: ask_wiki_question": the account's server name and the tool, never the hashed model-facing name.
  if (name.startsWith('mcp_')) return { kind: 'connecting_service', label: mcpToolDisplay(name, currentUserId())!.label };
  const t = toolMap.get(name);
  if (t) return { kind: t.activity, label: t.label };
  if (name === 'COMPOSIO_SEARCH_TOOLS' || name === 'COMPOSIO_GET_TOOL_SCHEMAS') return { kind: 'connecting_service', label: 'Using a connected app' };
  return { kind: 'connecting_service', label: 'Using a connected app' };
}

export function getBotName(botId: string) {
  return getBotRow(botId)?.name ?? 'Bot';
}

/**
 * Tool effect classes (MPR-06.1). Every tool has one; a missing or unknown tag means 'write'.
 *
 *   read              changes nothing (lookups, screenshots, listings).
 *   local             changes only this Bot's own session or the chat it is in: a preview, a card, its own
 *                     browser tab, a question. Nothing durable or outside Swarm changes.
 *   write_idempotent  changes saved state, and repeating the same call gives the same result (set, update, pause).
 *   write_queryable   creates something new that a later read can find (a routine, a saved file, a memory).
 *   write             anything else, including sends to people, other Bots and outside apps.
 *
 * Stop gates (stop-gates.ts) use the class to decide whether a dispatch can back a claim.
 */
import { isReadOnlySlug } from '../composio.js';
import { isExternalAppWrite } from './external-actions.js';

export type EffectClass = 'read' | 'local' | 'write_idempotent' | 'write_queryable' | 'write';
export const EFFECT_CLASSES: readonly EffectClass[] = ['read', 'local', 'write_idempotent', 'write_queryable', 'write'];
export const isEffectClass = (value: unknown): value is EffectClass => EFFECT_CLASSES.includes(value as EffectClass);
/** Classes that change saved or outside state. Only these can back a claim that something was done. */
export const isWriteClass = (effect: EffectClass) => effect !== 'read' && effect !== 'local';

/** A tool definition's own tag, or 'write' when it has none. */
export function resolveEffect(def: { effect?: unknown } | undefined | null): EffectClass {
  return isEffectClass(def?.effect) ? def.effect : 'write';
}

/** Provider tools the model runs itself (lib/llm.ts serverTools). They only read. */
const PROVIDER_TOOLS: Record<string, EffectClass> = { web_search: 'read', x_search: 'read', 'openrouter:web_search': 'read' };
/** Composio meta tools. COMPOSIO_MULTI_EXECUTE_TOOL is classified by its inner actions. */
const COMPOSIO_META: Record<string, EffectClass> = { SWARM_APPS_SEARCH: 'read', COMPOSIO_SEARCH_TOOLS: 'read', COMPOSIO_GET_TOOL_SCHEMAS: 'read' };

/**
 * A connected app action by its slug verbs: GET, LIST, FETCH, SEARCH and the other read verbs are reads unless a
 * write verb is also present; everything else, including an unknown or empty slug, is a write.
 */
export function composioEffect(slug: unknown): EffectClass {
  const text = typeof slug === 'string' ? slug.trim() : '';
  if (!text) return 'write';
  return isReadOnlySlug(text) && !isExternalAppWrite(text) ? 'read' : 'write';
}

/** MCP tools by their own (server side) tool name, with the same verb rule as connected apps. */
export function mcpEffect(toolName: unknown): EffectClass {
  const text = typeof toolName === 'string' ? toolName.trim() : '';
  if (!text) return 'write';
  const upper = text.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  return isReadOnlySlug(`X_${upper}`) && !isExternalAppWrite(text) ? 'read' : 'write';
}

let registry: Map<string, { effect?: unknown }> | undefined;
/** Registers the built-in tool map (agent/tools.ts calls this once, so this module never imports it). */
export function registerEffects(tools: Map<string, { effect?: unknown }>) { registry = tools; }

export interface EffectContext {
  /** Built-in tools to resolve against; defaults to the registered agent/tools.ts map. */
  tools?: Map<string, { effect?: unknown }>;
  /** Server side name of an MCP tool, when the caller resolved it. */
  mcpToolName?: string;
}

/**
 * Effect class of a tool call. Built-ins use their tag, app and MCP tools their action verbs; anything unknown,
 * untagged or unresolvable is 'write'.
 */
export function effectOf(toolName: string, args?: unknown, context: EffectContext = {}): EffectClass {
  const tools = context.tools ?? registry;
  const builtIn = tools?.get(toolName);
  if (builtIn) return resolveEffect(builtIn);
  if (Object.hasOwn(PROVIDER_TOOLS, toolName)) return PROVIDER_TOOLS[toolName];
  if (Object.hasOwn(COMPOSIO_META, toolName)) return COMPOSIO_META[toolName];
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  if (toolName === 'SWARM_APPS_EXECUTE') return composioEffect(a.tool_slug);
  if (toolName === 'COMPOSIO_MULTI_EXECUTE_TOOL') {
    const list = a.tools ?? a.tool_calls ?? a.actions;
    const slugs = Array.isArray(list) ? list.map((t: any) => t?.tool_slug ?? t?.slug ?? t?.name ?? t?.tool) : [];
    return slugs.length && slugs.every(slug => composioEffect(slug) === 'read') ? 'read' : 'write';
  }
  if (toolName.startsWith('mcp_')) return context.mcpToolName ? mcpEffect(context.mcpToolName) : 'write';
  // A direct Composio action slug (older tool paths expose the slug as the tool name).
  if (/^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(toolName)) return composioEffect(toolName);
  return 'write';
}

import type Database from 'better-sqlite3';
import { openPrivate, sealPrivate } from '../security/secrets.js';
import { unsealSecret } from '../settings.js';
import { transferVaultItems } from '../vault/store.js';

export class AccountMergeError extends Error {}

type Value = string | number | bigint | Buffer | null;
type DataRow = Record<string, Value>;
type Where = (alias: string) => string;
type DeleteRows = (table: string, where: Where, args: Value[], discardChildren?: boolean) => void;
type OwnerColumn = { column: string; parent: string };
type Rule = {
  columns?: readonly string[];
  keepTarget?: readonly string[];
  immutableTrigger?: { name: string; sql: string };
} & (
  | { action: 'move' | 'discard' }
  | { action: 'reseal'; secret: { column: string; keys: readonly string[]; purpose: (row: DataRow) => string; legacy?: boolean; nullable?: boolean } }
  | { action: 'reseal'; transfer: (source: string, target: string) => void }
);

const move = { action: 'move' } as const;
const discard = { action: 'discard' } as const;
const keepTarget = (...keys: string[]): Rule => ({ action: 'move', keepTarget: keys });
const reseal = (column: string, keys: string[], purpose: (row: DataRow) => string, options?: { legacy?: boolean; nullable?: boolean }): Rule =>
  ({ action: 'reseal', secret: { column, keys, purpose, ...options } });

const immutableHistory = (name: string, definition: string): Rule => ({
  ...move, immutableTrigger: { name, sql: `CREATE TRIGGER ${name} ${definition}` },
});
const freezesRows = (table: string, name: string, message: string) =>
  immutableHistory(name, `BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'${message}'); END`);

/**
 * Explicit policy for direct account ownership and known non-FK account references.
 * Keep the destination's singleton settings and current projections on conflicts. Durable
 * records, separate identities, credentials and computers must move or block the merge.
 */
const ownershipRules: Readonly<Record<string, Rule>> = Object.freeze({
  account_preferences: keepTarget(),
  account_roles: move,
  agent_evolution: freezesRows('agent_evolution', 'agent_evolution_immutable', 'Agent history is immutable'),
  agent_jobs: move,
  apple_identities: move,
  apple_login_attempts: { ...discard, columns: ['link_user_id'] },
  apple_refresh_tokens: reseal('token', ['client_id'], r => `apple:${r.client_id}`, { legacy: true }),
  artifact_comments: move,
  artifact_deliveries: move,
  artifact_delivery_commands: move,
  artifact_delivery_keys: keepTarget(),
  artifact_delivery_reconciliations: move,
  artifact_members: keepTarget('artifact_id'),
  auth_sessions: discard,
  bots: move,
  // S22: plan account rows name profile directories under the source account's own profile path, which stays on disk
  // (mergeFileNotices asks the person to reconnect). Like cli_pairings they never move; moved Bots keep their reference
  // and show the removed account blocker until the person picks another account.
  cli_accounts: discard,
  cli_approval_runs: move,
  cli_last_runs: keepTarget(),
  cli_pairings: discard,
  cli_preferences: keepTarget(),
  cli_provider_runs: keepTarget('provider', 'slot'),
  cli_runtimes: keepTarget(),
  cli_status_history: keepTarget(),
  code_runs: move,
  companion_tokens: discard,
  composio_sessions: discard,
  computer_wake_errors: keepTarget(),
  computers: move,
  control_devices: discard,
  coordination_admissions: move,
  coordination_helper_bindings: move,
  coordination_helper_receipts: move,
  coordination_job_outcomes: move,
  coordination_record_cursors: keepTarget('kind', 'record_id'),
  coordination_report_cursors: keepTarget(),
  coordination_report_intents: move,
  coordination_reports: move,
  coordination_request_peer_hops: move,
  coordination_requests: move,
  coordination_source_reads: move,
  coordination_supervision: keepTarget(),
  coordination_synopses: immutableHistory('coordination_synopsis_snapshot_immutable', `BEFORE UPDATE OF
    user_id,bot_id,slot_key,first_slot,slot_count,timezone,window_start,window_end,source_from,source_through,observed_at,destination,gaps,source_count,changed_count ON coordination_synopses
    WHEN OLD.status!='capturing' BEGIN SELECT RAISE(ABORT,'Report snapshot is immutable'); END`),
  coordination_synopsis_pages: freezesRows('coordination_synopsis_pages', 'coordination_synopsis_page_immutable', 'Report pages are immutable'),
  coordination_synopsis_sources: freezesRows('coordination_synopsis_sources', 'coordination_synopsis_source_immutable', 'Report sources are immutable'),
  coordination_wakes: move,
  coworker_creation_requests: move,
  flow_connection_snapshots: keepTarget(),
  google_identities: move,
  google_merge_intents: { ...discard, columns: [] },
  google_oidc_attempts: { ...discard, columns: ['link_user_id'] },
  handoff_agent_commands: move,
  handoff_events: move,
  handoff_links: move,
  handoff_output_sources: move,
  handoff_tool_receipts: move,
  handoff_user_settings: keepTarget(),
  handoffs: move,
  knowledge_grants: move,
  knowledge_learning_reviews: immutableHistory('knowledge_review_inputs_frozen', `BEFORE UPDATE OF user_id,bot_id,parent_job_id,reason,review_memory,review_skills,model,provider,settings_revision,foreground_epoch,generation,snapshot,source_snapshot,settings,knowledge_snapshot,context_window,created_at ON knowledge_learning_reviews WHEN OLD.status!='queued' BEGIN SELECT RAISE(ABORT,'Executed learning inputs are immutable'); END`),
  knowledge_learning_settings: keepTarget('bot_id'),
  knowledge_learning_state: move,
  knowledge_learning_turns: move,
  knowledge_memory_changes: move,
  knowledge_use_receipts: freezesRows('knowledge_use_receipts', 'knowledge_receipt_immutable', 'Knowledge receipts are immutable'),
  local_computer_access: keepTarget(),
  login_attempts: { ...discard, columns: ['provisional_user_id'] },
  login_tokens: discard,
  loop_steps: move,
  loop_verdicts: move,
  loops: move,
  mac_control_audit: move,
  mac_control_preferences: keepTarget(),
  mac_link_codes: discard,
  mcp_oauth: reseal('secret', ['connection_id'], r => `mcp-oauth:${r.connection_id}:${r.revision}`),
  mcp_oauth_attempts: discard,
  mcp_servers: reseal('config', ['id'], r => `mcp:${r.id}`),
  message_receipts: move,
  messaging_account_merges: { ...move, columns: ['target_id'] },
  messaging_actions: discard,
  messaging_codes: discard,
  messaging_invites: { ...move, columns: ['created_by'] },
  messaging_links: keepTarget('channel'),
  messaging_messages: move,
  messaging_prefs: keepTarget(),
  messaging_text_hints: discard,
  messaging_waitlist: move,
  native_consumer_cursors: move,
  native_context_receipts: move,
  native_events: move,
  native_goals: move,
  native_job_completions: move,
  native_login_attempts: { ...discard, columns: ['user_id', 'link_user_id'] },
  native_workflows: move,
  noauth_toolkits: keepTarget('toolkit'),
  openrouter_identities: move,
  openrouter_login_attempts: { ...discard, columns: ['link_user_id'] },
  output_artifacts: move,
  owner_notices: move,
  phone_logins: { ...discard, columns: ['attach_user_id', 'merged_user_id'] },
  policies: keepTarget('tool'),
  private_api_keys: reseal('secret', ['provider'], r => `api:${r.provider}`, { nullable: true }),
  proactive_due_slots: move,
  proactivity: keepTarget(),
  provider_connections: reseal('encrypted_key', ['provider'], r => `provider:${r.provider}`, { legacy: true, nullable: true }),
  provision_jobs: move,
  routine_executions: move,
  routine_followups: move,
  routine_notes: move,
  routine_occurrences: move,
  routine_runs: move,
  routine_test_drafts: move,
  run_outputs: move,
  screens: move,
  server_settings: { ...move, columns: ['updated_by'] },
  turn_steers: move,
  ui_config: { ...move, columns: ['user_id', 'updated_by'] },
  ui_config_history: move,
  ui_previews: move,
  ui_requirements: { ...move, columns: ['user_id', 'updated_by'] },
  ui_user_presets: move,
  ui_widget_actions: move,
  ui_widget_activity: keepTarget(),
  ui_widget_history: move,
  ui_widget_results: keepTarget('dashboard_id', 'widget_id'),
  ui_widget_runs: move,
  usage_events: move,
  users: { ...move, columns: ['invited_by'] },
  vault_audit: move,
  vault_items: { action: 'reseal', transfer: transferVaultItems },
  // The discard pass runs after vault_items have been resealed and transferred.
  vault_keys: discard,
  vault_session_grants: discard,
  vm_usage: move,
  vms: move,
  voice_calls: move,
});

type ForeignKey = { id: number; seq: number; table: string; from: string; to: string | null; on_delete: string };
type OwnedTable = {
  name: string;
  keys: OwnerColumn[];
  unclassified: OwnerColumn[];
  rule?: Rule;
};
const quote = (v: string) => `"${v.replaceAll('"', '""')}"`;

/** Include user_id on legacy tables and any declared reference to users, regardless of column name. */
function scanOwnership(db: Database.Database) {
  const tables = db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name").all() as { name: string }[];
  const columns = db.prepare('SELECT name FROM pragma_table_xinfo(?, \'main\')');
  const foreign = db.prepare('SELECT id, seq, "table", "from", "to", on_delete FROM pragma_foreign_key_list(?, \'main\')');
  const references = new Map<string, { child: string; keys: ForeignKey[] }[]>();
  const owned: OwnedTable[] = [];
  for (const { name } of tables) {
    const rule = Object.hasOwn(ownershipRules, name.toLowerCase()) ? ownershipRules[name.toLowerCase()] : undefined;
    const configured = rule ? rule.columns ?? ['user_id'] : [];
    const known = new Set(configured);
    const keys = new Map<string, OwnerColumn>();
    const add = (column: string, parent = 'id') => keys.set(JSON.stringify([column, parent]), { column, parent });
    for (const column of columns.all(name) as { name: string }[]) {
      if (column.name.toLowerCase() === 'user_id' || known.has(column.name.toLowerCase())) add(column.name);
    }
    const foreignById = new Map<number, ForeignKey[]>();
    for (const key of foreign.all(name) as ForeignKey[]) {
      const parent = key.table.toLowerCase();
      if (parent === 'users') add(key.from, (key.to || 'id').toLowerCase());
      const group = foreignById.get(key.id) ?? [];
      group.push(key);
      foreignById.set(key.id, group);
    }
    for (const group of foreignById.values()) {
      const parent = group[0].table.toLowerCase();
      const children = references.get(parent) ?? [];
      children.push({ child: name, keys: group });
      references.set(parent, children);
    }
    if (!keys.size) continue;
    const bindings = [...keys.values()];
    owned.push({
      name, rule,
      keys: bindings.filter(key => key.parent === 'id' && known.has(key.column.toLowerCase())),
      unclassified: bindings.filter(key => key.parent !== 'id' || !known.has(key.column.toLowerCase())),
    });
  }
  return { owned, references };
}

/** Schema regression test uses this against a fresh boot, including empty tables. */
export function unclassifiedMergeOwnership(db: Database.Database) {
  return scanOwnership(db).owned.flatMap(table => table.unclassified.map(key => `${table.name}.${key.column}`));
}

function present(db: Database.Database, table: string, keys: OwnerColumn[], source: DataRow) {
  if (!keys.length) return false;
  const predicate = keys.map(key => `${quote(key.column)} = ?`).join(' OR ');
  return !!db.prepare(`SELECT 1 FROM ${quote(table)} WHERE ${predicate} LIMIT 1`).get(...keys.map(key => source[key.parent] ?? null));
}

function moveRows(db: Database.Database, table: OwnedTable, source: string, target: string) {
  const name = quote(table.name);
  const mappings = table.keys.map(key => {
    const column = quote(key.column);
    const replacement = table.name === 'users' ? 'CASE WHEN id=? THEN NULL ELSE ? END' : '?';
    return `${column} = CASE WHEN ${column}=? THEN ${replacement} ELSE ${column} END`;
  });
  const params = table.keys.flatMap(() => table.name === 'users' ? [source, target, target] : [source, target]);
  const predicate = table.keys.map(key => `${quote(key.column)} = ?`).join(' OR ');
  const update = () => db.prepare(`UPDATE OR IGNORE ${name} SET ${mappings.join(', ')} WHERE ${predicate}`)
    .run(...params, ...table.keys.map(() => source));
  const guard = table.rule?.immutableTrigger;
  const existing = guard && db.prepare("SELECT sql FROM main.sqlite_schema WHERE type='trigger' AND name=? AND tbl_name=?")
    .get(guard.name, table.name) as { sql: string } | undefined;
  if (!guard || !existing) { update(); return; }

  // Only suspend the reviewed guard for the ownership-only update. SQLite holds
  // the write lock and rolls back both the data and DDL on failure.
  const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim();
  if (normalize(existing.sql) !== normalize(guard.sql)) {
    throw new AccountMergeError(`The history schema for ${table.name} has changed. Both accounts were kept.`);
  }
  db.exec(`DROP TRIGGER ${quote(guard.name)}`);
  try { update(); }
  finally { db.exec(existing.sql); }
}

function resealRows(db: Database.Database, table: OwnedTable, rule: Extract<Rule, { action: 'reseal' }>, source: string, target: string, deleteRows: DeleteRows) {
  if ('transfer' in rule) {
    try { rule.transfer(source, target); }
    catch { throw new AccountMergeError(`Could not transfer credentials in ${table.name}. Both accounts were kept.`); }
    return;
  }
  const { secret } = rule;
  const name = quote(table.name);
  const column = quote(secret.column);
  const select = db.prepare(`SELECT * FROM ${name} WHERE user_id=?`);
  const keys = secret.keys.map(key => `${quote(key)}=?`).join(' AND ');
  const existing = db.prepare(`SELECT ${column} AS encrypted FROM ${name} WHERE user_id=? AND ${keys}`);
  const update = db.prepare(`UPDATE OR IGNORE ${name} SET user_id=?, ${column}=? WHERE user_id=? AND ${keys}`);
  for (const row of select.all(source) as DataRow[]) {
    const encrypted = row[secret.column];
    const values = secret.keys.map(key => row[key]);
    const current = existing.get(target, ...values) as { encrypted: Value } | undefined;
    if (current && secret.nullable && (encrypted === null || current.encrypted === null)) {
      // Removing a key in Settings retains a disconnected row. Prefer the active
      // credential, or the destination's settings when both rows are disconnected.
      const obsolete = encrypted === null ? source : target;
      deleteRows(table.name, old => `${old}.user_id=? AND ${keys} AND ${column} IS NULL`, [obsolete, ...values]);
      if (obsolete === source) continue;
    } else if (current) {
      throw new AccountMergeError(`Both accounts have credentials in ${table.name}. Resolve the conflict before merging.`);
    }
    let sealed: string | null = null;
    if (encrypted !== null) {
      try {
        const purpose = secret.purpose(row);
        if (typeof encrypted !== 'string') throw new Error('Invalid credential');
        const value = secret.legacy && encrypted.startsWith('v1:') ? unsealSecret(encrypted) : openPrivate(source, purpose, encrypted);
        if (value == null) throw new Error('Invalid credential');
        sealed = sealPrivate(target, purpose, value);
      } catch {
        throw new AccountMergeError(`Could not read credentials in ${table.name}. Reconnect them on the other account before merging.`);
      }
    }
    if (!update.run(target, sealed, source, ...values).changes) {
      throw new AccountMergeError(`Both accounts have credentials in ${table.name}. Resolve the conflict before merging.`);
    }
  }
}

export function prepareAccountDataMerge(db: Database.Database, sourceId: string, targetId: string) {
  if (!db.inTransaction) throw new Error('Account data merge requires a transaction.');
  const source = db.prepare('SELECT * FROM users WHERE id=?').get(sourceId) as DataRow;
  const { owned, references } = scanOwnership(db);
  for (const table of owned) {
    if (present(db, table.name, table.unclassified, source)) {
      throw new AccountMergeError(`Account data in ${table.name} has no merge policy. Both accounts were kept.`);
    }
  }

  // Guard actual dependent rows too. An extension can depend on a source session
  // without having a direct users foreign key of its own.
  function guardDelete(table: string, where: Where, args: Value[], discardChildren: boolean, trail: string[] = []) {
    const parent = `p${trail.length}`;
    for (const { child, keys } of references.get(table.toLowerCase()) ?? []) {
      const pk = keys.some(key => key.to == null)
        ? (db.prepare("SELECT name FROM pragma_table_info(?, 'main') WHERE pk>0 ORDER BY pk").all(table) as { name: string }[])
        : [];
      const childWhere: Where = alias => `EXISTS (SELECT 1 FROM ${quote(table)} AS ${parent} WHERE ${where(parent)}
        AND ${keys.map(key => `${parent}.${quote(key.to || pk[key.seq].name)}=${alias}.${quote(key.from)}`).join(' AND ')})`;
      if (!db.prepare(`SELECT 1 FROM ${quote(child)} AS candidate WHERE ${childWhere('candidate')} LIMIT 1`).get(...args)) continue;
      if (!discardChildren || keys[0].on_delete !== 'CASCADE' || !Object.hasOwn(ownershipRules, child.toLowerCase()) ||
          ownershipRules[child.toLowerCase()].action !== 'discard' || trail.includes(child)) {
        throw new AccountMergeError(`Account data in ${child} depends on a record that would be deleted. Both accounts were kept.`);
      }
      guardDelete(child, childWhere, args, true, [...trail, table]);
    }
  }

  function deleteRows(table: string, where: Where, args: Value[], discardChildren = false) {
    guardDelete(table, where, args, discardChildren);
    db.prepare(`DELETE FROM ${quote(table)} AS old WHERE ${where('old')}`).run(...args);
  }

  return {
    move() {
      for (const table of owned) {
        if (!present(db, table.name, table.keys, source)) continue;
        const rule = table.rule!;
        if (rule.action === 'discard') continue;
        if (table.name === 'messaging_links') {
          deleteRows(table.name, old => `${old}.user_id=? AND EXISTS
            (SELECT 1 FROM messaging_links incoming WHERE incoming.user_id=? AND incoming.channel=${old}.channel
              AND (${old}.status!='connected' OR COALESCE(incoming.last_inbound_at,0)>COALESCE(${old}.last_inbound_at,0)))`, [targetId, sourceId]);
        }
        if (rule.action === 'reseal') resealRows(db, table, rule, sourceId, targetId, deleteRows);
        else moveRows(db, table, sourceId, targetId);
        if (!rule.keepTarget || !present(db, table.name, table.keys, source)) continue;
        deleteRows(table.name, old => {
          const keys = rule.keepTarget!.map(key => ` AND keep.${quote(key)} IS ${old}.${quote(key)}`).join('');
          return `${old}.user_id=? AND EXISTS (SELECT 1 FROM ${quote(table.name)} AS keep WHERE keep.user_id=? ${keys})`;
        }, [sourceId, targetId]);
      }
    },
    assertNoSourceData() {
      for (const table of owned) {
        if (present(db, table.name, table.unclassified, source) || present(db, table.name, table.keys, source)) {
          throw new AccountMergeError(`Account data in ${table.name} could not be transferred. Both accounts were kept.`);
        }
      }
    },
    deleteSource() {
      deleteRows('users', old => `${old}.id=?`, [sourceId]);
    },
    discard() {
      for (const table of owned) {
        if (table.rule?.action !== 'discard' || !present(db, table.name, table.keys, source)) continue;
        deleteRows(table.name, old => table.keys.map(key => `${old}.${quote(key.column)}=?`).join(' OR '), table.keys.map(() => sourceId), true);
      }
    },
  };
}

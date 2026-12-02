import { createHash, randomUUID } from 'node:crypto';
import { isExternalAppWrite } from '../agent/external-actions.js';
import { abortable, currentRun, withRun } from '../agent/run-scope.js';
import { validateToolArguments } from '../agent/tool-catalog.js';
import { connectionsDetail, executeComposio, type AppConnection, type ComposioExecutionResult } from '../composio.js';
import { appArguments } from '../platform/composio-policy.js';
import { jsonSize } from '../ui-config/errors.js';
import {
  integrationConnectionIdSchema, integrationPathSchema, integrationRevisionSchema, integrationToolSlugSchema,
  integrationWidgetOptionsSchema, safeIntegrationArgumentKey, safeIntegrationText, type IntegrationArgumentField, type IntegrationCell,
  type IntegrationConnection, type IntegrationField, type IntegrationMapping, type IntegrationPath,
  type IntegrationResult, type IntegrationTool, type IntegrationWidgetOptions,
} from '../ui-config/integration-widget.js';
import { canonical } from './store.js';

// Applied to the decoded provider result before widget projection.
const MAX_RESULT_BYTES = 1024 * 1024;
const MAX_SAMPLE = 100;
const MAX_TOOL_SCHEMA_BYTES = 24 * 1024;
const MAX_RESULT_CACHE = 128;
const READ_TTL = 15_000;
const OPERATION_TIMEOUT = 18_000;

type ErrorStatus = 404 | 409 | 422 | 429 | 499 | 502 | 504;
export class IntegrationError extends Error {
  constructor(readonly status: ErrorStatus, readonly code: string, message: string) { super(message); }
}
const missing = () => new IntegrationError(404, 'not_found', 'Connected account or widget not found.');
const argumentsError = () => new IntegrationError(422, 'invalid_value', 'Check the tool arguments against its schema.');
const unavailable = () => new IntegrationError(502, 'unavailable', 'The connected app could not return data. Try again.');
const changed = () => new IntegrationError(409, 'stale_connection', 'The connection changed. Open widget settings and select it again.');

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const bounded = (value: unknown, limit: number, depth = 12): boolean => {
  let remaining = limit, nodes = 50_000;
  // Drop oversized replies before jsonSize serializes them. The second pass
  // validates prototypes, cycles, accessors and the actual JSON byte count.
  const fits = (item: unknown, level: number): boolean => {
    if (--nodes < 0 || --remaining < 0 || level > depth) return false;
    if (typeof item === 'string') { remaining -= Buffer.byteLength(item); return remaining >= 0; }
    if (!item || typeof item !== 'object') return true;
    if (Array.isArray(item) && item.length > nodes) return false;
    const keys = Object.keys(item);
    if (keys.length > nodes) return false;
    return keys.every(key => {
      remaining -= Buffer.byteLength(key);
      const property = Object.getOwnPropertyDescriptor(item, key);
      return !!property && 'value' in property && fits(property.value, level + 1);
    });
  };
  if (!fits(value, 0)) return false;
  const bytes = jsonSize(value, depth);
  return bytes !== null && bytes <= limit;
};
const safeText = (value: unknown, limit = 160): string | undefined => {
  if (typeof value !== 'string' || !safeIntegrationText(value)) return undefined;
  const text = value.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim();
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
};
const safeSlug = (value: unknown): value is string => integrationToolSlugSchema.safeParse(value).success &&
  typeof value === 'string' && !isExternalAppWrite(value) &&
  !/(?:^|_)(?:PROXY|HTTP|RAW|SQL|GRAPHQL|CREDENTIALS?|SECRETS?|PASSWORDS?|TOKENS?|API_KEYS?|PRIVATE_KEYS?)(?:_|$)/.test(value);
const pageKey = (value: string) => /^(?:next(?:page|pagetoken|cursor|token)?|paginationtoken|cursor|continuation(?:token)?|hasmore|hasnext(?:page)?|endcursor)$/i.test(value.replace(/[^a-z]/gi, ''));
const fieldKey = (value: string) => !pageKey(value) && integrationPathSchema.safeParse([value]).success;
const pathId = (path: IntegrationPath) => JSON.stringify(path);
const metadataName = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
const concealedFlag = /^(?:is)?(?:concealed|encrypted|hidden|masked|redacted|secret|sensitive|writeonly)$/;
const fieldClassification = /^(?:classification|datatype|fieldkind|fieldtype|format|kind|purpose|type|visibility)$/;
const fieldLabel = /^(?:caption|fieldlabel|fieldname|key|label|name|title)$/;
const concealedType = /^(?:concealed|credential|encrypted|hidden|masked|password|passphrase|redacted|secret|sensitive|writeonly)(?:field|text|value)?$/;
const credentialLabel = /(?:apikey|apitoken|accesstoken|authtoken|clientsecret|passcode|passphrase|password|privatekey|recoverycode|refreshtoken|verificationcode)(?:field|value)?$/;
const metadataContainer = /^(?:fieldmetadata|meta|metadata|schema)$/;

function concealedRecord(record: Record<string, unknown>): boolean {
  return Object.entries(record).some(([key, value]) => {
    const name = metadataName(key);
    if (concealedFlag.test(name) && (value === true || value === 1 || typeof value === 'string' && value.trim().toLowerCase() === 'true')) return true;
    if (typeof value === 'string' && (fieldClassification.test(name) || fieldLabel.test(name))) {
      const marker = metadataName(value);
      return concealedType.test(marker) || (fieldLabel.test(name) && credentialLabel.test(marker));
    }
    return metadataContainer.test(name) && object(value) && concealedRecord(value);
  });
}

/** Preserve array positions and counts while removing concealed subtrees before any projection. */
function redactConcealedData(data: unknown): unknown {
  if (Array.isArray(data)) return data.map(redactConcealedData);
  if (!object(data)) return data;
  if (concealedRecord(data)) return null;
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, redactConcealedData(value)]));
}

function fieldAt(data: unknown, path: IntegrationPath): unknown {
  for (const part of path) {
    if (!fieldKey(part) || !object(data) || !Object.hasOwn(data, part)) return undefined;
    data = data[part];
  }
  return data;
}
function cell(value: unknown): IntegrationCell {
  if (typeof value === 'number' && Number.isFinite(value) || typeof value === 'boolean') return value;
  return safeText(value) ?? null;
}
function numeric(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value) || value.length > 40) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
function describeField(path: IntegrationPath, value: unknown): IntegrationField | undefined {
  const example = cell(value);
  if (example === null) return undefined;
  const kind = typeof example === 'string' && numeric(value) !== null ? 'numeric-string'
    : typeof example === 'string' ? 'string' : typeof example === 'number' ? 'number' : 'boolean';
  return { path, kind, example };
}
function resultMapping(raw: unknown): IntegrationMapping {
  const scalars: IntegrationField[] = [], collections: IntegrationMapping['collections'] = [];
  const walk = (value: unknown, path: IntegrationPath, scalarFields: IntegrationField[], captureCollections: boolean) => {
    if (path.length > 6 || scalarFields.length >= 30) return;
    if (Array.isArray(value)) {
      if (!captureCollections || collections.length >= 8) return;
      const fields = new Map<string, IntegrationField>();
      for (const item of value.slice(0, 8)) {
        const sampleFields: IntegrationField[] = [];
        walk(item, [], sampleFields, false);
        for (const field of sampleFields) if (fields.size < 30 && !fields.has(pathId(field.path))) fields.set(pathId(field.path), field);
      }
      collections.push({ path, fields: [...fields.values()], returnedRows: value.length });
    } else if (object(value)) {
      for (const key of Object.keys(value).slice(0, 100)) if (fieldKey(key)) walk(value[key], [...path, key], scalarFields, captureCollections);
    } else {
      const field = describeField(path, value);
      if (field) scalarFields.push(field);
    }
  };
  walk(raw, [], scalars, true);
  return { scalars, collections };
}
function detectsPagination(value: unknown, returnedRows: number | null, depth = 0): boolean {
  if (depth >= 5 || !object(value)) return false;
  return Object.entries(value).some(([key, item]) => {
    const name = key.toLowerCase().replace(/[^a-z]/g, '');
    if (/^(?:hasmore|hasnext(?:page)?)$/.test(name)) return item === true;
    if (pageKey(key) && !/^(?:cursor|endcursor)$/.test(name)) return item !== false && item !== null && item !== '' && item !== undefined && item !== 0;
    if (returnedRows !== null && /^(?:totalcount|totalresults|totalrecords|totalitems)$/.test(name)) return (numeric(item) ?? 0) > returnedRows;
    return fieldKey(key) && detectsPagination(item, returnedRows, depth + 1);
  });
}

export function projectIntegrationResult(raw: unknown, options: IntegrationWidgetOptions, fetchedAt: number, preview: boolean): IntegrationResult {
  if (!bounded(raw, MAX_RESULT_BYTES, 16)) throw unavailable();
  const data = redactConcealedData(raw);
  const listed = options.rowsPath ? fieldAt(data, options.rowsPath) : undefined;
  const sample = Array.isArray(listed) ? listed.slice(0, MAX_SAMPLE) : undefined;
  const returnedRows = Array.isArray(listed) ? listed.length : null;
  const pagination = detectsPagination(data, returnedRows) ? 'detected' : sample ? 'unknown' : 'not_applicable';
  const result: IntegrationResult = {
    fetchedAt, partial: pagination === 'detected' || sample !== undefined, pagination, returnedRows,
    sampledRows: sample?.length ?? 0, numericRows: null, rows: [], mappingRequired: false,
    ...(preview ? { mapping: resultMapping(data) } : {}),
  };
  if (options.display === 'stat' && options.aggregation === 'value') {
    const value = options.valuePath && cell(fieldAt(data, options.valuePath));
    if (value === undefined || value === null) result.mappingRequired = true;
    else Object.assign(result, { value, valueBasis: 'provider_scalar' });
  } else if (!sample) result.mappingRequired = true;
  else if (options.display === 'table') {
    const columns = options.columns;
    if (!columns?.length) result.mappingRequired = true;
    else result.rows = sample.map(row => columns.map(path => cell(fieldAt(row, path))));
  } else if (options.display === 'chart') {
    const { labelPath, valuePath } = options;
    if (!labelPath || !valuePath) result.mappingRequired = true;
    else result.rows = sample.flatMap(row => {
      const label = cell(fieldAt(row, labelPath)), value = numeric(fieldAt(row, valuePath));
      return label === null || value === null ? [] : [[label, value]];
    });
  } else if (options.aggregation === 'count') {
    Object.assign(result, { value: returnedRows, valueBasis: 'returned_count' });
  } else if (!options.valuePath) result.mappingRequired = true;
  else {
    const path = options.valuePath;
    const numbers = sample.map(row => numeric(fieldAt(row, path))).filter((value): value is number => value !== null);
    const divisor = options.aggregation === 'average' ? numbers.length : 1;
    const value = numbers.length ? numbers.reduce((sum, number) => sum + number / divisor, 0) : null;
    if (value !== null && !Number.isFinite(value)) throw unavailable();
    Object.assign(result, { value, valueBasis: 'sample_aggregate', numericRows: numbers.length });
  }
  return result;
}

type RawTool = { slug: string; description: string; parameters: Record<string, unknown> };
function projectArgumentSchema(raw: Record<string, unknown>): { parameters: IntegrationArgumentField; advanced: boolean } {
  let advanced = false, remaining = 90;
  const inspect = (schema: Record<string, unknown>, depth: number): IntegrationArgumentField => {
    const out: IntegrationArgumentField = {};
    if (--remaining < 0 || depth > 4) { advanced = true; return out; }
    if (typeof schema.type === 'string' && ['string', 'boolean', 'integer', 'number', 'object', 'array', 'null'].includes(schema.type)) {
      out.type = schema.type as IntegrationArgumentField['type'];
    } else if (schema.type !== undefined) advanced = true;
    if (['$ref', 'oneOf', 'anyOf', 'allOf', 'if', 'patternProperties', 'dependentSchemas'].some(key => Object.hasOwn(schema, key))) advanced = true;
    const description = safeText(schema.description, 220);
    if (description) out.description = description;
    if (Array.isArray(schema.enum)) {
      const choices = schema.enum.filter((value): value is IntegrationCell => value === null || cell(value) === value).slice(0, 30);
      if (choices.length === schema.enum.length && choices.length) out.enum = choices;
      else advanced = true;
    }
    if (object(schema.properties)) {
      const properties = Object.entries(schema.properties);
      if (properties.length > 40) advanced = true;
      out.properties = Object.fromEntries(properties.slice(0, 40).flatMap(([key, value]) =>
        safeIntegrationArgumentKey(key, 'me') && object(value) ? [[key, inspect(value, depth + 1)]] : []));
      if (Array.isArray(schema.required)) out.required = schema.required.filter((key): key is string =>
        typeof key === 'string' && Object.hasOwn(out.properties!, key));
    }
    if (out.type === 'array' || object(schema.items)) {
      advanced = true;
      if (object(schema.items)) out.items = inspect(schema.items, depth + 1);
    }
    if (!out.type && !out.properties && !out.enum) advanced = true;
    return out;
  };
  const parameters = inspect(raw, 0);
  return { parameters, advanced };
}

interface Dependencies {
  connections: typeof connectionsDetail;
  execute: typeof executeComposio;
  clock: () => number;
}
const providers: Dependencies = { connections: connectionsDetail, execute: executeComposio, clock: Date.now };
type ReadOptions = { signal?: AbortSignal; fresh?: boolean };

export class IntegrationData {
  private readonly deps: Dependencies;
  private readonly cache = new Map<string, IntegrationResult>();
  private readonly byAccount = new Map<string, number>();
  private active = 0;

  constructor(dependencies: Partial<Dependencies> = {}) { this.deps = { ...providers, ...dependencies }; }

  private run<T>(userId: string, caller: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const previous = currentRun();
    const signals = [AbortSignal.timeout(OPERATION_TIMEOUT), caller, previous?.signal].filter((item): item is AbortSignal => !!item);
    const signal = AbortSignal.any(signals);
    const cancelled = () => signal.reason?.name === 'TimeoutError'
      ? new IntegrationError(504, 'timeout', 'The connected app took too long to respond.')
      : new IntegrationError(499, 'cancelled', 'The request was cancelled.');
    if (!userId) return Promise.reject(missing());
    if (signal.aborted) return Promise.reject(cancelled());
    if (this.active >= 24 || (this.byAccount.get(userId) ?? 0) >= 6) {
      return Promise.reject(new IntegrationError(429, 'rate_limited', 'Too many active app requests. Retry shortly.'));
    }
    this.active++;
    this.byAccount.set(userId, (this.byAccount.get(userId) ?? 0) + 1);
    const run = { id: previous?.id ?? randomUUID(), botId: previous?.botId ?? '', closed: false, signal };
    const operation = Promise.resolve().then(() => withRun(run, () => work(signal))).finally(() => {
      run.closed = true;
      this.active--;
      const remaining = (this.byAccount.get(userId) ?? 1) - 1;
      if (remaining) this.byAccount.set(userId, remaining); else this.byAccount.delete(userId);
    });
    return abortable(signal, () => operation).catch(error => {
      if (signal.aborted) throw cancelled();
      if (error instanceof IntegrationError) throw error;
      throw unavailable();
    });
  }

  private connection(raw: AppConnection): IntegrationConnection | undefined {
    if (raw?.status !== 'ACTIVE' || raw.isDisabled || raw.authorizationIncomplete ||
      !integrationConnectionIdSchema.safeParse(raw.id).success || typeof raw.toolkit !== 'string' || !/^[a-z0-9_-]{1,100}$/i.test(raw.toolkit)) return undefined;
    const revision = raw.revision ?? 1;
    if (!integrationRevisionSchema.safeParse(revision).success) return undefined;
    return { id: raw.id, toolkit: raw.toolkit, revision, label: safeText(raw.accountLabel, 100) || `${raw.toolkit} · ${raw.id.slice(-8)}` };
  }

  private async owned(userId: string, connectionId: string, signal: AbortSignal): Promise<IntegrationConnection> {
    if (!integrationConnectionIdSchema.safeParse(connectionId).success) throw missing();
    const candidates = (await this.deps.connections(userId, { signal })).filter(item => item?.id === connectionId);
    signal.throwIfAborted();
    const connection = candidates.length === 1 && this.connection(candidates[0]);
    if (!connection) throw missing();
    return connection;
  }

  listConnections(userId: string, signal?: AbortSignal): Promise<IntegrationConnection[]> {
    return this.run(userId, signal, async active => {
      const connections = await this.deps.connections(userId, { signal: active, details: true });
      active.throwIfAborted();
      const byId = new Map<string, IntegrationConnection>();
      for (const raw of connections) {
        const connection = this.connection(raw);
        if (connection) byId.set(connection.id, connection);
        if (byId.size >= 100) break;
      }
      return [...byId.values()];
    });
  }

  private async providerTools(userId: string, connection: IntegrationConnection, query: string, signal: AbortSignal): Promise<RawTool[]> {
    const result = await this.deps.execute(userId, 'SWARM_APPS_SEARCH', {
      toolkit: connection.toolkit, connectionId: connection.id, query,
    }, { readOnly: true });
    signal.throwIfAborted();
    const data = result?.data;
    if (result?.successful === false || result?.error || !object(data) || !Array.isArray(data.tools)) throw unavailable();
    if (data.connectionId !== connection.id || data.revision !== connection.revision) throw changed();
    const tools = new Map<string, RawTool>();
    for (const raw of data.tools.slice(0, 20)) {
      if (!object(raw) || raw.readOnly !== true || !safeSlug(raw.slug) || !object(raw.parameters) || !bounded(raw.parameters, MAX_TOOL_SCHEMA_BYTES)) continue;
      if (tools.has(raw.slug)) continue;
      tools.set(raw.slug, { slug: raw.slug, description: safeText(raw.description, 280) ?? '', parameters: raw.parameters });
    }
    return [...tools.values()];
  }

  discover(userId: string, input: { connectionId: string; query?: string }, signal?: AbortSignal): Promise<{ connection: IntegrationConnection; tools: IntegrationTool[] }> {
    return this.run(userId, signal, async active => {
      const connection = await this.owned(userId, input.connectionId, active);
      const query = (input.query ?? '').trim().slice(0, 200);
      if (!safeIntegrationText(query)) throw argumentsError();
      const raw = await this.providerTools(userId, connection, query, active);
      const tools = raw.map(tool => ({ slug: tool.slug, description: tool.description, readOnly: true as const, ...projectArgumentSchema(tool.parameters) }));
      return { connection, tools };
    });
  }

  private execute(userId: string, input: unknown, preview: boolean, { signal, fresh }: ReadOptions): Promise<IntegrationResult> {
    const parsed = integrationWidgetOptionsSchema.safeParse(input);
    if (!parsed.success) return Promise.reject(argumentsError());
    const { data: options } = parsed;
    const { connectionId, connectionRevision, toolSlug } = options;
    if (connectionId === undefined || connectionRevision === undefined || !safeSlug(toolSlug)) {
      return Promise.reject(new IntegrationError(422, 'not_configured', 'Select a verified read-only tool in widget settings.'));
    }
    try { appArguments(options.arguments, toolSlug); } catch { return Promise.reject(argumentsError()); }

    return this.run(userId, signal, async active => {
      const connection = await this.owned(userId, connectionId, active);
      if (connection.revision !== connectionRevision) throw changed();
      const cacheKey = createHash('sha256').update(canonical([userId, options])).digest('hex');
      if (!preview && !fresh) {
        const hit = this.cache.get(cacheKey);
        if (hit && this.deps.clock() - hit.fetchedAt < READ_TTL) return structuredClone(hit);
      }
      const tool = (await this.providerTools(userId, connection, toolSlug, active)).find(item => item.slug === toolSlug);
      if (!tool) throw new IntegrationError(422, 'unsupported_tool', 'Choose a supported provider-verified read-only tool.');
      try {
        await validateToolArguments({ type: 'function', name: tool.slug, parameters: tool.parameters }, options.arguments);
      } catch { throw argumentsError(); }
      active.throwIfAborted();
      const response: ComposioExecutionResult = await this.deps.execute(userId, 'SWARM_APPS_EXECUTE', {
        connectionId, revision: connectionRevision, tool_slug: toolSlug, arguments: options.arguments,
      }, { readOnly: true });
      active.throwIfAborted();
      if (!response || response.successful === false || response.error || response.data === undefined) throw unavailable();
      const current = await this.owned(userId, connectionId, active);
      if (current.revision !== connectionRevision || current.toolkit !== connection.toolkit) throw changed();
      const result = projectIntegrationResult(response.data, options, this.deps.clock(), preview);
      if (!preview) {
        this.cache.delete(cacheKey);
        if (this.cache.size >= MAX_RESULT_CACHE) this.cache.delete(this.cache.keys().next().value!);
        this.cache.set(cacheKey, result);
      }
      return structuredClone(result);
    });
  }

  preview(userId: string, options: unknown, signal?: AbortSignal): Promise<IntegrationResult> {
    return this.execute(userId, options, true, { signal });
  }

  read(userId: string, options: unknown, readOptions: ReadOptions = {}): Promise<IntegrationResult> {
    return this.execute(userId, options, false, readOptions);
  }
}

export const integrationData = new IntegrationData();

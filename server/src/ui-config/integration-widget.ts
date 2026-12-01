import { z } from 'zod';
import { jsonSize } from './errors.js';

export const integrationConnectionIdSchema = z.string().min(1).max(120).regex(/^[a-zA-Z0-9_-]+$/);
export const integrationToolSlugSchema = z.string().regex(/^(?!COMPOSIO_)[A-Z][A-Z0-9_]{2,199}$/);
export const integrationRevisionSchema = z.number().int().positive();

const keyPattern = /^[\p{L}\p{N} _.$:@/-]{1,100}$/u;
const forbiddenKeys = new Set(['__proto__', 'prototype', 'constructor']);
const normalized = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, '');
export const privateIntegrationKey = (key: string): boolean =>
  forbiddenKeys.has(key) || /(?:password|passphrase|credential|secret|authorization|accesstoken|refreshtoken|idtoken|apitoken|apikey|clientkey|privatekey|sessiontoken|sessionid|cookie|authtoken|bearertoken)/i.test(normalized(key)) || /^token$/i.test(key);
export const safeIntegrationArgumentKey = (key: string, value?: unknown): boolean => keyPattern.test(key) && !privateIntegrationKey(key) &&
  (!/^(?:tenantid|userid|connectedaccountid|authconfigid|connectionid|headers|url|uri|baseurl|endpoint|webhookurl|httpmethod|method|script|code|command|sql|proxy|redirecturl|callbackurl)$/i.test(normalized(key)) ||
    key === 'user_id' && value === 'me'); // The adapter permits this literal for Gmail only.

const unsafeUrl = /\b(?:[a-z][a-z\d+.-]*(?::\/\/|%3a%2f%2f)|(?:https?|ftp|ssh|smb|mailto|javascript|data|file|blob):)|^\s*\/\//i;
const credentialText = /-----BEGIN\b|\b(?:Bearer|Basic)\s+[A-Za-z0-9._+\/=-]{8,}|\b(?:sk[_-]|pk[_-]|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[A-Za-z0-9_-]{8,}|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\b(?:password|secret|api[_ -]?key|access[_ -]?token)\s*[:=]\s*\S+/i;

export const safeIntegrationText = (value: string): boolean => !unsafeUrl.test(value) && !credentialText.test(value);

function safeArguments(value: unknown): boolean {
  if (typeof value === 'string') return value.length <= 2048 && safeIntegrationText(value);
  if (!value || typeof value !== 'object') return true;
  if (Array.isArray(value)) return value.length <= 100 && value.every(safeArguments);
  return Object.entries(value).every(([key, item]) => safeIntegrationArgumentKey(key, item) && safeArguments(item));
}

export const integrationArgumentsSchema = z.record(z.string(), z.unknown()).refine(args => {
  const size = jsonSize(args, 6);
  return size !== null && size <= 8192 && safeArguments(args);
}, 'Use up to 8 KB of JSON arguments without URLs, credentials, or execution options.');

export const integrationPathSchema = z.array(z.string().regex(keyPattern).refine(key => !privateIntegrationKey(key))).max(6);

export const integrationWidgetOptionsSchema = z.object({
  connectionId: integrationConnectionIdSchema.optional(),
  connectionRevision: integrationRevisionSchema.optional(),
  toolSlug: integrationToolSlugSchema.optional(),
  arguments: integrationArgumentsSchema,
  display: z.enum(['stat', 'table', 'chart']),
  aggregation: z.enum(['value', 'count', 'sum', 'average']),
  rowsPath: integrationPathSchema.optional(),
  valuePath: integrationPathSchema.optional(),
  labelPath: integrationPathSchema.optional(),
  columns: z.array(integrationPathSchema).max(6).refine(paths => new Set(paths.map(path => JSON.stringify(path))).size === paths.length).optional(),
}).strict().refine(options => options.connectionId !== undefined
  ? options.connectionRevision !== undefined
  : options.connectionRevision === undefined && options.toolSlug === undefined, 'Choose a specific connected account and revision.');

export type IntegrationWidgetOptions = z.infer<typeof integrationWidgetOptionsSchema>;
export type IntegrationPath = z.infer<typeof integrationPathSchema>;
export const DEFAULT_INTEGRATION_WIDGET_OPTIONS: IntegrationWidgetOptions = { display: 'stat', aggregation: 'count', arguments: {} };

export interface IntegrationConnection { id: string; toolkit: string; revision: number; label: string }
export interface IntegrationArgumentField {
  type?: 'string' | 'integer' | 'number' | 'boolean' | 'object' | 'array' | 'null';
  description?: string;
  enum?: (string | number | boolean | null)[];
  properties?: Record<string, IntegrationArgumentField>;
  required?: string[];
  items?: IntegrationArgumentField;
}
export interface IntegrationTool {
  slug: string;
  description: string;
  parameters: IntegrationArgumentField;
  readOnly: true;
  advanced: boolean;
}
export type IntegrationCell = string | number | boolean | null;
export interface IntegrationField { path: IntegrationPath; kind: 'number' | 'numeric-string' | 'string' | 'boolean'; example: Exclude<IntegrationCell, null> }
export interface IntegrationMapping {
  scalars: IntegrationField[];
  collections: { path: IntegrationPath; fields: IntegrationField[]; returnedRows: number }[];
}
export interface IntegrationResult {
  fetchedAt: number;
  partial: boolean;
  pagination: 'detected' | 'unknown' | 'not_applicable';
  returnedRows: number | null;
  sampledRows: number;
  numericRows: number | null;
  value?: IntegrationCell;
  valueBasis?: 'provider_scalar' | 'returned_count' | 'sample_aggregate';
  rows: IntegrationCell[][];
  mapping?: IntegrationMapping;
  mappingRequired: boolean;
}

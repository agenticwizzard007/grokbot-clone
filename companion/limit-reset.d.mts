// Types for companion/limit-reset.mjs, so server TypeScript can import the same parser the CLI bridge carries.
export type LimitWindow = '5h' | 'weekly' | 'daily' | 'unknown';
export interface LimitReset { resetsAt?: number; window?: LimitWindow; approx?: boolean }
export interface LimitResetOptions { provider?: string; now?: number; hostTimeZone?: string }
export function limitEpoch(value: unknown): number | undefined;
export function limitWindow(text: unknown): LimitWindow;
export function limitWindowMinutes(minutes: unknown): LimitWindow;
export function limitKind(text: unknown): 'usage' | 'rate' | undefined;
export function parseCliReset(text: unknown, options?: LimitResetOptions): LimitReset;
export function structuredLimitReset(value: unknown, options?: LimitResetOptions): LimitReset;
export function cliLimitReset(provider: string, output: unknown, options?: LimitResetOptions): LimitReset;

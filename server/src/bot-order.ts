/**
 * The one Bot order used by the server roster (GET /api/bots) and every client list
 * that shows the team (sidebar, All Bots). Primary first, then Bots the user pinned,
 * then creation time, then id. Live activity never reorders the list, so two loads
 * of the same account always show the same order. Pure: the web client imports it.
 */
export interface OrderableBot { id: string; isPrimary?: boolean; pinned?: boolean; createdAt?: number | null }

export function compareBots(a: OrderableBot, b: OrderableBot): number {
  return Number(!!b.isPrimary) - Number(!!a.isPrimary)
    || Number(!!b.pinned) - Number(!!a.pinned)
    || (a.createdAt ?? 0) - (b.createdAt ?? 0)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** A sorted copy; the input is not changed. */
export const sortBots = <T extends OrderableBot>(bots: readonly T[]): T[] => [...bots].sort(compareBots);

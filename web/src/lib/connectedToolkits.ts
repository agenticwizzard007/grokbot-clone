import { useEffect, useState } from 'react';
import { useStore } from '../store';

/**
 * The toolkits connected right now: an active account, or an enabled app that needs no sign-in. Read from
 * /api/apps/connections once per connections change (the `connections` event bumps connectionsVersion), shared by
 * every card that asks, so an older connect card can show Connected after the app was connected elsewhere.
 */
let shared: { key: string; promise: Promise<ReadonlySet<string>> } | null = null;

function load(key: string): Promise<ReadonlySet<string>> {
  if (shared?.key === key) return shared.promise;
  const promise = fetch('/api/apps/connections', { credentials: 'include' })
    .then(async r => {
      if (!r.ok) throw new Error(String(r.status));
      const data = await r.json() as { connected?: unknown; noAuthConnected?: unknown };
      const list = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
      return new Set([...list(data.connected), ...list(data.noAuthConnected)]) as ReadonlySet<string>;
    });
  // A failed read is retried on the next change, never cached; until then cards keep their own state.
  promise.catch(() => { if (shared?.promise === promise) shared = null; });
  shared = { key, promise };
  return promise;
}

/** Connected toolkits, or null while unknown (or when not needed, so a resolved card never fetches). */
export function useConnectedToolkits(needed: boolean): ReadonlySet<string> | null {
  const userId = useStore(s => s.user?.id);
  const version = useStore(s => s.connectionsVersion);
  const [state, setState] = useState<{ key: string; set: ReadonlySet<string> } | null>(null);
  const key = `${userId}:${version}`;
  useEffect(() => {
    if (!needed || !userId) return;
    let live = true;
    load(key).then(set => { if (live) setState({ key, set }); }, () => {});
    return () => { live = false; };
  }, [needed, userId, key]);
  // Keep the last known answer while a newer one loads, so a card never flips back to Connect in between.
  return needed && state && state.key.startsWith(`${userId}:`) ? state.set : null;
}

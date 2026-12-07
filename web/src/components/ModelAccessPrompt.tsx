import { useLayoutEffect, useRef, useSyncExternalStore, type MouseEvent } from 'react';
import { KeyRound } from 'lucide-react';
import { useConfigUI } from '../configStore';
import { screenHash, type AppSection } from '../lib/navigation';
import { useModels } from '../lib/models';
import '../styles/model-access.css';

/** No connected plan and no API key, once the catalog has answered (never while it loads). */
export const useModelAccessMissing = (botId?: string) => useModels(s => s.status === 'ready' && (s.botAccess[botId ?? ''] ?? s.access) === 'none');

// Reserve the dock's height below both the scroll viewport and Jump to latest,
// so neither messages nor the jump control can sit behind the prompt.
const dockHeights = new Map<string, number>();
const dockListeners = new Set<() => void>();
const publishDock = (botId: string, height: number) => {
  if ((dockHeights.get(botId) ?? 0) === height) return;
  if (height) dockHeights.set(botId, height); else dockHeights.delete(botId);
  for (const listener of dockListeners) listener();
};
const subscribeDock = (listener: () => void) => { dockListeners.add(listener); return () => { dockListeners.delete(listener); }; };
/** Space below the scroll viewport and jump control while this Bot shows the docked prompt. */
export const useModelAccessDockSpace = (botId: string) => useSyncExternalStore(subscribeDock, () => dockHeights.get(botId) ?? 0, () => 0);
/** The dock sits 8px above the composer. */
const DOCK_GAP = 8;

const open = (section: AppSection) => (event: MouseEvent<HTMLAnchorElement>) => {
  // Same-tab route with the right Settings tab open; the plan cards there own the connect flow.
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
  event.preventDefault();
  useConfigUI.getState().openAppSettings(section);
};

/**
 * The connect prompt for an account without a plan or key. Above the composer before a send
 * ("dock"), and in the transcript where such a request ended ("notice"). It is an owner-fixable
 * state, never an error: no retry, and the buttons open the existing Settings tabs.
 */
export function ModelAccessPrompt({ botId, botName, variant, seq }: { botId?: string; botName?: string; variant: 'dock' | 'notice'; seq?: number }) {
  const name = botName?.trim() || 'This Bot';
  const ready = useModels(s => s.status === 'ready' && (s.botAccess[botId ?? ''] ?? s.access) === 'ready');
  const resolved = variant === 'notice' && ready;
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (variant !== 'dock' || !botId || !element) return;
    const measure = () => publishDock(botId, Math.ceil(element.getBoundingClientRect().height) + DOCK_GAP);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => { observer.disconnect(); publishDock(botId, 0); };
  }, [botId, variant]);
  return <div ref={ref} className={`model-access model-access--${variant}`} role={variant === 'dock' ? 'region' : 'status'} aria-label={variant === 'dock' ? 'Connect a plan' : undefined}
    data-testid="model-access-prompt" data-variant={variant} data-row-seq={seq}>
    <KeyRound size={18} aria-hidden className="model-access__icon" />
    <div className="model-access__text">
      <strong>{resolved ? 'Model access is connected' : variant === 'dock' ? 'Connect a plan to start chatting' : 'Connect a plan to get a reply'}</strong>
      <p>{resolved ? `${name} could not reply because no model was connected at the time. You can send your message again now.` : variant === 'dock'
        ? `${name} needs a Claude or ChatGPT plan, or your own API key, to reply.`
        : `${name} needs a Claude or ChatGPT plan, or your own API key. Then send your message again.`}</p>
    </div>
    {!resolved && <div className="model-access__actions">
      <a className="btn btn--primary" href={screenHash({ kind: 'settings', section: 'subscriptions' })} onClick={open('subscriptions')} data-testid="model-access-connect">Connect a plan</a>
      <a className="btn btn--secondary" href={screenHash({ kind: 'settings', section: 'keys' })} onClick={open('keys')} data-testid="model-access-add-key">Add an API key</a>
    </div>}
  </div>;
}

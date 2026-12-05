import { Brain, Files, Globe, Monitor, Plug, Repeat, SlidersHorizontal, SquareCheck, SquareTerminal, Users, Vault, Wrench, type LucideIcon } from 'lucide-react';
import type { ActivityEvent } from '@shared/activity/types';
import { ToolkitLogo } from '../components/ToolkitLogo';

const APP_ICONS: Record<string, LucideIcon> = {
  Shell: SquareTerminal, Computer: Monitor, Web: Globe, Tasks: SquareCheck, Memory: Brain, Files, Routines: Repeat,
  Team: Users, Setup: SlidersHorizontal, 'Connected apps': Plug, Vault, MCP: Plug,
};

/** The app's own logo for connected apps, otherwise a tool glyph. Decorative: the app name is always shown as text. */
export function ActivityIcon({ event, size = 16 }: { event: Pick<ActivityEvent, 'app' | 'appSlug' | 'source'>; size?: number }) {
  if (event.source === 'composio' && event.appSlug) return <span className="live-activity__icon"><ToolkitLogo slug={event.appSlug} name={event.app} size={size} radius={4} /></span>;
  const Glyph = event.source === 'mcp' ? Plug : APP_ICONS[event.app] ?? Wrench;
  return <span className="live-activity__icon"><Glyph size={size - 2} aria-hidden /></span>;
}

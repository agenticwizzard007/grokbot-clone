import { useLayoutEffect, useRef } from 'react';
import { Settings, MessageSquare, ChartNoAxesColumn, ListTodo, Boxes, SlidersHorizontal, GitBranch } from 'lucide-react';
import type { Bot } from '@shared/types';
import { openConversation, useConfigUI } from '../configStore';
import { openFlow } from '../flow/api';

export const botPageSections = [
  { id: 'flow', label: 'Flow', icon: GitBranch },
  { id: 'activity', label: 'Activity', icon: ChartNoAxesColumn },
  { id: 'tasks', label: 'Tasks', icon: ListTodo },
  { id: 'library', label: 'Artifacts', icon: Boxes },
  { id: 'configuration', label: 'Setup', icon: SlidersHorizontal },
] as const;
export type BotPageTab = typeof botPageSections[number]['id'];

export function BotPageTabs({ bot, active, flowEnabled = true, onTab }: {
  bot: Bot; active: BotPageTab | 'settings'; flowEnabled?: boolean; onTab?: (tab: BotPageTab) => void;
}) {
  const strip = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    strip.current?.querySelector<HTMLElement>('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active]);
  const select = onTab ?? ((tab: BotPageTab) => tab === 'flow' ? openFlow(bot.id) : useConfigUI.getState().setDetailsTab(tab));
  return <nav ref={strip} className="pb-bot-tabs" aria-label="Conversation details sections">
    <button type="button" onClick={() => openConversation(bot.id)}><MessageSquare size={18} aria-hidden /><span>Chat</span></button>
    {botPageSections.filter(section => (flowEnabled || section.id !== 'flow') && (bot.kind !== 'room' || !['configuration', 'flow'].includes(section.id))).map(section =>
      <button key={section.id} type="button" aria-current={active === section.id || undefined} onClick={() => select(section.id)}><section.icon size={18} aria-hidden /><span>{section.label}</span></button>)}
    <button type="button" className="pb-bot-tabs__settings" aria-current={active === 'settings' || undefined} aria-label="Bot settings" onClick={() => useConfigUI.getState().openBotSettings(bot.id)}><Settings size={18} aria-hidden /><span>Settings</span></button>
  </nav>;
}

import type { ReactNode } from 'react';
import type { Bot } from '@shared/types';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { userFacingLive } from '../lib/audience';
import { isInSetup } from '../lib/botSetupState';
import { useStore } from '../store';
import { BotModelLabel } from './BotModelLabel';
import { Page } from './layout';
import '../styles/bot-page.css';

export function BotPageHeader({ bot, back, actions }: { bot: Bot; back: ReactNode; actions: ReactNode }) {
  const mobile = useStore(s => s.mobile);
  const live = useStore(s => s.live[bot.id]);
  const state = userFacingLive(live);
  const status = bot.kind === 'room' ? 'Room' : state?.awaiting ? 'Needs you' : state?.isRunning ? 'Working' : isInSetup(bot) ? 'Setup' : bot.isPrimary ? 'Primary' : 'Ready';
  return <Page type="bot" className="bot-page-header">
    <div className="bot-page-header__back">{back}</div>
    <div className="bot-page-header__row">
      <BotAvatarFor bot={bot} size={mobile ? 40 : 48} />
      <div className="shell-header__bot">
        <div className="bot-page-header__title"><h1 className="shell-header__title">{bot.name}</h1><span className="pb-pill">{status}</span></div>
        {bot.kind !== 'room' && <BotModelLabel bot={bot} />}
      </div>
      <div className="bot-page-header__actions">{actions}</div>
    </div>
  </Page>;
}

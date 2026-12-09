import type { ReactNode } from 'react';
import type { Bot } from '@shared/types';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { userFacingLive } from '../lib/audience';
import { isInSetup } from '../lib/botSetupState';
import { botRole } from '../lib/botRole';
import { useStore } from '../store';
import { BotModelLabel } from './BotModelLabel';
import { Page } from './layout';
import '../styles/bot-page.css';

export function BotPageHeader({ bot, back, navigation, actions }: { bot: Bot; back: ReactNode; navigation?: ReactNode; actions: ReactNode }) {
  const mobile = useStore(s => s.mobile);
  const live = useStore(s => s.live[bot.id]);
  const state = userFacingLive(live);
  const status = state?.awaiting ? 'Needs you' : state?.isRunning ? 'Working' : isInSetup(bot) ? 'Setup' : bot.kind === 'room' ? 'Room' : 'Ready';
  return <Page type="bot" className="bot-page-header">
    <div className="bot-page-header__back">{back}{navigation}</div>
    <div className="bot-page-header__row">
      <BotAvatarFor bot={bot} size={mobile ? 40 : 48} />
      <div className="shell-header__bot">
        <div className="bot-page-header__title"><h1 className="shell-header__title">{bot.name}</h1><span className={status === 'Needs you' ? 'pb-pill pb-pill--warn' : 'pb-pill'} data-bot-status>{status}</span>{bot.isPrimary && <span className="pb-pill">Primary</span>}</div>
        <div className="bot-page-header__meta">{bot.kind !== 'room' && <BotModelLabel bot={bot} />}<p className="bot-page-header__role">{botRole(bot)}</p></div>
      </div>
      <div className="bot-page-header__actions">{actions}</div>
    </div>
  </Page>;
}

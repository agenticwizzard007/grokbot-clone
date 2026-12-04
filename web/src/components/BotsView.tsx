import { useComponentVisible } from '../customization';
import { WorkingGlyph } from '../activity/WorkingGlyph';
import { RosterFeedback } from './LoadFeedback';
import { useEffect, useState } from 'react';
import type { Bot } from '@shared/types';
import { Plus, Users } from 'lucide-react';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { openConversation } from '../configStore';
import { displayName, useStore } from '../store';
import { isInSetup } from '../lib/botSetupState';
import { userFacingLive } from '../lib/audience';
import { botRole } from '../lib/botRole';
import { api } from '../lib/api';
import { ButtonGroup, Card, Page, Section } from './layout';
import '../styles/bot-details.css';

export function BotsView() {
  const statusChips = useComponentVisible('bots.statusChips');
  const roomsSection = useComponentVisible('bots.roomsSection');
  const ready = useStore(s => s.botsLoaded && !s.botsError && !s.botsLoading);
  const bots = useStore(s => s.bots);
  const live = useStore(s => s.live);
  const create = () => useStore.getState().setModal('create');
  const rooms = bots.filter(bot => bot.kind === 'room');
  const roster = bots.filter(bot => bot.kind !== 'room').sort((a, b) => Number(!!b.isPrimary) - Number(!!a.isPrimary) || b.lastActivityAt - a.lastActivityAt);
  return <main className="bots-view pb-bots" data-ui-id="bots.statusChips" data-ui-visibility={statusChips}><Page type="list">
    <header className="pb-bots__heading"><h1>Your Bots</h1><ButtonGroup>
      <button type="button" className="btn btn--secondary" onClick={() => useStore.getState().setModal('group')}><Users size={16} aria-hidden />New room</button>
      <button type="button" className="btn btn--primary" onClick={create}><Plus size={16} aria-hidden />Create a Bot</button>
    </ButtonGroup></header>
    <RosterFeedback />
    <Section className="pb-bots__section" title={<span className="pb-bots__phone-title">Bots</span>}>
      <div className="pb-bots__grid">{roster.map(bot => {
        const state = userFacingLive(live[bot.id]);
        const setup = isInSetup(bot);
        // One status per card: the chip, or plain text when chips are hidden by customization.
        const status = state?.awaiting ? 'Needs you' : state?.isRunning ? 'Working' : setup ? 'Setup' : 'Ready';
        return <Card key={bot.id} className="pb-bot-card">
          <button type="button" className="pb-bot-card__open" onClick={() => openConversation(bot.id)} aria-description="Open conversation">
            <span className="pb-bot-card__identity"><BotAvatarFor bot={bot} size={44} /><span className="pb-bot-card__name"><span className="pb-bot-card__title"><strong>{displayName(bot)}</strong>{bot.isPrimary && <span className="pb-pill">Primary</span>}</span><span className="pb-bot-card__role">{botRole(bot)}{statusChips === 'hide' && ` · ${status}`}</span></span><span className={`pb-pill pb-pill--${state?.awaiting ? 'warn' : state?.isRunning ? 'success' : 'neutral'}`}>{state?.isRunning && !state.awaiting && <WorkingGlyph size={10} />}{status}</span></span>
          </button>
        </Card>;
      })}</div>
      {ready && !roster.length && <p>Create your first Bot.</p>}
    </Section>
    {roomsSection !== 'hide' && <Section data-ui-id="bots.roomsSection" title="Rooms" action={<button type="button" className="link-btn pb-bots__phone-room" onClick={() => useStore.getState().setModal('group')}>New room</button>}>
      {rooms.map(room => <RoomCard key={room.id} room={room} />)}
      {ready && !rooms.length && <p className="pb-bots__rooms-empty">No rooms yet. A room is a group chat where you and several Bots work together.</p>}
    </Section>}
    <button type="button" className="btn btn--secondary pb-bots__phone-create" onClick={create}><Plus size={18} aria-hidden />Create a Bot</button>
  </Page></main>;
}

function RoomCard({ room }: { room: Bot }) {
  const [members, setMembers] = useState<number | null>(null);
  useEffect(() => {
    let current = true;
    api.roomMembers(room.id).then(value => { if (current && Array.isArray(value.members)) setMembers(value.members.length); }).catch(() => {});
    return () => { current = false; };
  }, [room.id]);
  return <Card><button type="button" className="pb-room-card" onClick={() => openConversation(room.id)}>
    <Users size={20} aria-hidden />
    <span className="pb-room-card__text"><strong>{room.name}</strong>{members !== null && <span className="pb-room-card__members">{members === 1 ? '1 member' : `${members} members`}</span>}</span>
    {!!room.unread && <span className="pb-pill pb-pill--primary">{room.unread} new</span>}
  </button></Card>;
}

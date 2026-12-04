import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { Plus, Users } from 'lucide-react';
import type { Bot } from '@shared/types';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { api, type RoomMember } from '../lib/api';
import { useStore } from '../store';
import { Icon } from './Icon';
import { Card, Page } from './layout';
import { Modal } from './modals/Modal';
import { userFacingLive } from '../lib/audience';
import { botVars } from '../lib/colors';
import '../styles/bot-details.css';
import { ACTIVATE_FIRST, activateBeforeGroup, isInSetup } from '../lib/botSetupState';

/** Members of a group chat, with add/remove. Shown in the details panel for rooms. */
export function MembersCard({ room, startAdding = false }: { room: Bot; startAdding?: boolean }) {
  const bots = useStore((s) => s.bots);
  const [members, setMembers] = useState<RoomMember[] | null>(null);
  const [adding, setAdding] = useState(startAdding);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api.roomMembers(room.id).then((r) => { if (!Array.isArray(r.members)) throw new Error('Could not load members.'); setMembers(r.members); }).catch((e) => setError((e as Error).message));
    // Keep the chat header's member summary in step with edits made here.
    reloadRoomMembers(room.id);
  }, [room.id]);
  useEffect(load, [load]);

  const save = async (ids: string[]) => {
    setError(null);
    try { await api.setRoomMembers(room.id, ids); load(); } catch (e) { setError((e as Error).message); }
  };

  const ids = members?.map((m) => m.id) ?? [];
  // Every Bot not already here is listed; Bots still in setup show as disabled until activated (MF-034).
  const candidates = bots.filter((b) => b.kind !== 'room' && !ids.includes(b.id));
  const minimum = ids.length <= 2;

  return (
    <Card className="members">
      {members === null ? <div className="panel-empty">Loading...</div> : members.length === 0 ? (
        <div className="panel-empty">No members yet.</div>
      ) : members.map((m) => {
        const bot = bots.find((b) => b.id === m.id);
        return (
          <div key={m.id} className="panel-row members__row">
            {bot ? <BotAvatarFor bot={bot} size={24} /> : <span className="members__dot" />}
            <span className="members__text">
              <span className="members__name">{m.name}</span>
              {m.label && <span className="members__label">{m.label}</span>}
            </span>
            <button
              type="button"
              className="icon-btn members__remove"
              aria-label={minimum ? `Remove ${m.name}. A group needs at least 2 Bots.` : `Remove ${m.name}`}
              title={minimum ? 'A group needs at least 2 Bots.' : `Remove ${m.name}`}
              onClick={() => save(ids.filter((x) => x !== m.id))}
              disabled={minimum}
            >
              <Icon name="close" size={10} opacity={0.56} />
            </button>
          </div>
        );
      })}
      {adding ? (
        <div className="members__add">
          {candidates.length ? candidates.map((b) => {
            const locked = isInSetup(b);
            return (
              <button key={b.id} type="button" className="panel-row panel-row--link" disabled={locked} aria-disabled={locked || undefined}
                title={locked ? activateBeforeGroup(b.name) : undefined}
                onClick={() => { if (locked) return; setAdding(false); save([...ids, b.id]); }}>
                <BotAvatarFor bot={b} size={20} />
                <span className="panel-row__title" style={{ flex: 1 }}>{b.name}</span>
                {locked && <span className="members__label">{ACTIVATE_FIRST}</span>}
              </button>
            );
          }) : <div className="panel-empty">Every Bot is already here.</div>}
        </div>
      ) : (
        <button type="button" className="panel-row panel-row--action" onClick={() => setAdding(true)}>
          <Icon name="plus" size={12} opacity={0.56} /> Add Bot
        </button>
      )}
      {error && <div className="card__error">{error}</div>}
    </Card>
  );
}


// One shared member list per room, read by the header subtitle and header actions.
type RoomMembersState = { members: RoomMember[] | null; error: boolean };
const roomMembers = new Map<string, RoomMembersState>();
const roomRequests = new Set<string>();
const roomListeners = new Set<() => void>();
const EMPTY: RoomMembersState = { members: null, error: false };
const subscribeRoomMembers = (listener: () => void) => { roomListeners.add(listener); return () => { roomListeners.delete(listener); }; };
export function reloadRoomMembers(roomId: string) {
  if (roomRequests.has(roomId)) return;
  roomRequests.add(roomId);
  api.roomMembers(roomId).then(value => {
    if (!Array.isArray(value.members)) throw new Error('Could not load members.');
    roomMembers.set(roomId, { members: value.members, error: false });
  }).catch(() => {
    roomMembers.set(roomId, { members: roomMembers.get(roomId)?.members ?? null, error: true });
  }).finally(() => {
    roomRequests.delete(roomId);
    roomListeners.forEach(listener => listener());
  });
}
function useRoomMembers(roomId: string) {
  const state = useSyncExternalStore(subscribeRoomMembers, () => roomMembers.get(roomId) ?? EMPTY);
  useEffect(() => { reloadRoomMembers(roomId); }, [roomId]);
  return state;
}

/** Header subtitle for a room: member names on desktop, a short count on phones. */
export function RoomSubtitle({ room }: { room: Bot }) {
  const mobile = useStore(state => state.mobile);
  const { members } = useRoomMembers(room.id);
  if (!members?.length) return <>{room.label || 'Group conversation'}</>;
  if (mobile) return <>{members.length === 1 ? '1 Bot' : `${members.length} Bots`}, 1 person</>;
  const names = members.map(member => member.name);
  const shown = names.length > 3 ? [...names.slice(0, 3), `${names.length - 3} more`] : names;
  return <>{shown.join(', ')} and you</>;
}

/** Room avatar in the chat header: a teal users tile. */
export function RoomTile() {
  return <span className="pb-room-tile" aria-hidden><Users size={18} /></span>;
}

/** Header actions for a room: overlapping member avatars and Add Bot (desktop), a members button (phone). */
export function RoomHeaderActions({ room }: { room: Bot }) {
  const bots = useStore(state => state.bots);
  const mobile = useStore(state => state.mobile);
  const { members, error } = useRoomMembers(room.id);
  const [editing, setEditing] = useState(false);
  const close = () => { setEditing(false); reloadRoomMembers(room.id); };
  return <>
    {error && <button type="button" className="cfg-btn cfg-btn--secondary pb-room-retry" onClick={() => reloadRoomMembers(room.id)}>Retry members</button>}
    {!mobile && !!members?.length && <span className="pb-room-members" role="list" aria-label="Room members">{members.map(member => {
      const bot = bots.find(bot => bot.id === member.id);
      return <span key={member.id} role="listitem" className="pb-room-member" title={member.name}>
        {bot ? <BotAvatarFor bot={bot} size={24} /> : <span className="pb-room-member__dot" />}<span className="sr-only">{member.name}</span>
      </span>;
    })}</span>}
    {mobile
      ? <button type="button" className="icon-btn pb-room-add pb-room-add--icon" aria-label="Add Bot" title="Members" onClick={() => setEditing(true)}><Users size={20} aria-hidden /></button>
      : <button type="button" className="cfg-btn cfg-btn--secondary pb-room-add" onClick={() => setEditing(true)}><Plus size={16} aria-hidden />Add Bot</button>}
    {editing && <Modal label="Room members" onClose={close} className="pb-members-modal"><Page type="form" title="Members"><MembersCard room={room} startAdding /><button type="button" className="cfg-btn cfg-btn--secondary" onClick={close}>Done</button></Page></Modal>}
  </>;
}

/** Room activity line, shown at the end of the thread just above the composer. */
export function RoomMembersHeader({ room }: { room: Bot }) {
  const transcript = useStore(state => state.transcripts[room.id]);
  const live = userFacingLive(useStore(state => state.live[room.id]));
  const bots = useStore(state => state.bots);
  const streaming = Object.values(transcript?.bySeq ?? {}).findLast(row => row.body.type === 'message' && row.body.streaming);
  const from = streaming?.body.type === 'message' ? streaming.body.from : undefined;
  const writer = from?.name;
  const color = bots.find(bot => bot.id === from?.id)?.avatarColor;
  const busy = !!streaming || !!live?.isRunning && !live.awaiting;
  return <div className="pb-room-header">
    {busy && <Page type="chat" className="pb-room-activity">
      <p className="pb-room-typing" role="status" style={color ? botVars(color) : undefined}>
        <span className="pb-room-typing__dot" aria-hidden />{writer ? `${writer} is typing...` : streaming ? 'Writing a reply...' : 'Working...'}
      </p>
    </Page>}
  </div>;
}

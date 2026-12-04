import { RefreshCw } from 'lucide-react';
import { Page } from './layout';
import { useSelectedBot } from '../store';

/** Paper loading state: skeleton messages anchored to the bottom of the thread. */
export function MessageSkeleton() {
  return <div className="message-skeleton" role="status" aria-label="Loading messages">
    <div className="message-skeleton__msg is-user" aria-hidden><span /><span /></div>
    <div className="message-skeleton__msg is-bot" aria-hidden><span className="message-skeleton__avatar" /><div><span /><span /><span /></div></div>
    <div className="message-skeleton__msg is-user" aria-hidden><span /><span /></div>
    <p className="message-skeleton__caption"><RefreshCw size={14} aria-hidden />Loading your chat</p>
  </div>;
}

/** Eager fallback so route chunks never hide the conversation frame. */
export function ChatSkeleton() {
  const bot = useSelectedBot();
  return <main className="chat" aria-busy="true">
    <header className="chat__header"><span className="chat__pill-name">{bot?.name || 'Chat'}</span></header>
    <div className="transcript-wrap"><div className="transcript"><Page type="chat"><MessageSkeleton /></Page></div></div>
    <div className="composer-area"><div className="composer">
      <textarea className="composer__input" aria-label="Loading composer" placeholder="Message" disabled />
    </div></div>
  </main>;
}

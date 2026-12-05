import { Eye, MonitorUp } from 'lucide-react';
import type { Bot, ComputerState, LiveState } from '@shared/types';
import { useStore } from '../store';
import { takeOver } from './cards/TakeoverCard';
import '../styles/computer-live-control.css';

/** Tools that drive a Bot's browser or screen: their run log step offers Watch and Take over. */
export const isComputerStep = (name: string) => name === 'open_browser' || name.startsWith('browser_') || name.startsWith('computer_') && !name.startsWith('computer_job_');

/**
 * Is this Bot's browser or screen in use right now (fix 1205-b)? Before this, Take over only existed on a takeover
 * card (request_takeover, wait_for_browser_access or a CAPTCHA), so a Bot browsing on its cloud computer showed no
 * way to watch or step in. In use means the computer is awake and either the Bot is acting on its browser or screen
 * right now, or (cloud computer) its own browser is open, which the server reports in the computer's screens.
 */
export function computerInUse(botId: string, computer: ComputerState | null | undefined, live: LiveState | undefined): boolean {
  if (computer?.status !== 'running') return false;
  const acting = !!live?.isRunning && (live.activity?.kind === 'browsing_web' || live.activity?.kind === 'on_its_computer');
  const open = computer.provider === 'cloudvm' && computer.screens.some(screen => screen.botId === botId);
  return acting || open;
}

/** Open the in-app viewer for this Bot in Watch; Take control is one click away there. */
export function watchComputer(botId: string) {
  const state = useStore.getState();
  if (state.selectedBotId !== botId) state.selectBot(botId);
  state.set({ viewerOpen: true, viewerControl: false, viewerMinimized: false });
}

function useComputerInUse(botId: string) {
  return useStore(s => computerInUse(botId, s.computer, s.live[botId]));
}

/**
 * Is the chat's Watch / Take over pill shown? Shared with the transcript, which reserves the pill's slot at the
 * top of its scroll area while it is shown, so the pill never covers a message.
 */
export function useComputerLiveVisible(bot: Bot): boolean {
  const active = useComputerInUse(bot.id);
  // While the viewer is open (also minimized) it carries the controls itself, and a takeover card still waiting in
  // this chat already offers Take over and I'm done.
  const viewing = useStore(s => s.viewerOpen);
  const card = useStore(s => Object.values(s.transcripts[bot.id]?.bySeq ?? {}).some(row => row.body.type === 'card' && row.body.card === 'takeover' && row.body.status === 'waiting'));
  return bot.kind !== 'room' && active && !viewing && !card;
}

/**
 * The chat's Watch / Take over control: a pill at the top of the transcript while the Bot's browser is in use.
 * It sits in a slot the transcript reserves above its scroll area (see Transcript), never over a message, and the
 * transcript keeps every message where it was when the slot opens or closes.
 */
export function ComputerLiveControl({ bot }: { bot: Bot }) {
  const shown = useComputerLiveVisible(bot);
  const acting = useStore(s => !!s.live[bot.id]?.isRunning && (s.live[bot.id]?.activity?.kind === 'browsing_web' || s.live[bot.id]?.activity?.kind === 'on_its_computer'));
  if (!shown) return null;
  // The band behind the pill is solid over the reserved slot and fades into the scroll area below it, like the
  // "Jump to latest" band: text scrolling up dissolves before the controls instead of being cut off under them.
  return (<>
    <div className="computer-live-band" aria-hidden="true" />
    <div className="computer-live" role="group" aria-label={`${bot.name}'s browser`} data-bot-id={bot.id}>
      <span className="computer-live__status"><span className="computer-live__dot" aria-hidden />{acting ? 'Using its browser' : 'Browser open'}</span>
      <button type="button" className="computer-live__btn" onClick={() => watchComputer(bot.id)} aria-label={`Watch ${bot.name}'s browser`}><Eye size={14} aria-hidden />Watch</button>
      <button type="button" className="computer-live__btn computer-live__btn--primary" onClick={() => takeOver(bot.id)} aria-label={`Take over ${bot.name}'s browser`}><MonitorUp size={14} aria-hidden />Take over</button>
    </div>
  </>);
}

/**
 * Watch and Take over on the latest browser step of a run log. Its space is always kept (hidden while the browser
 * is not in use), so the step line never reflows when it appears.
 */
export function StepComputerControl({ botId }: { botId: string }) {
  const active = useComputerInUse(botId);
  return (
    <span className="step__computer" data-active={active ? 'true' : undefined} aria-hidden={active ? undefined : true}>
      <button type="button" className="step__computer-btn" tabIndex={active ? undefined : -1} onClick={() => watchComputer(botId)}>Watch</button>
      <button type="button" className="step__computer-btn" tabIndex={active ? undefined : -1} onClick={() => takeOver(botId)}>Take over</button>
    </span>
  );
}

import './live-activity.css';
import type { Bot, LiveState } from '@shared/types';
import { ElapsedTimer } from '../components/BrailleSpinner';
import { workingText } from './liveStep';

/**
 * The typing indicator as a live step line: the run's current step, for example
 * "Calling GitHub: list pull requests", or what the model is doing between steps.
 */
export function LiveStepLine({ bot, live }: { bot: Bot; live: LiveState | undefined }) {
  if (!live?.isRunning) return null;
  const text = workingText(bot, live);
  return <div className="live-step" role="status" aria-live="polite">
    <span className="live-step__text" key={text}>{text}</span>
    {live.startedAt != null && <span className="live-step__time"><ElapsedTimer since={live.startedAt} /></span>}
  </div>;
}

import { LoaderCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import '../styles/status-states.css';

/** A status check that has not answered by now is shown as failed, with a way to try again. */
export const STATUS_CHECK_TIMEOUT_MS = 6000;

/** True once `checking` has stayed true for the timeout. A new `attempt` starts the wait again. */
export function useCheckTimedOut(checking: boolean, attempt: unknown = 0, ms = STATUS_CHECK_TIMEOUT_MS) {
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    setTimedOut(false);
    if (!checking) return;
    const timer = setTimeout(() => setTimedOut(true), ms);
    return () => clearTimeout(timer);
  }, [checking, attempt, ms]);
  return checking && timedOut;
}

export const CHECK_FAILED_LABEL = 'Could not check';

/** The in-progress label with a spinner (static under reduced motion). */
export function Checking({ label = 'Checking' }: { label?: string }) {
  return <span className="status-checking"><LoaderCircle size={12} className="status-checking__spinner" aria-hidden />{label}</span>;
}

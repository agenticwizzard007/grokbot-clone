import { useEffect, useState, type ReactNode } from 'react';
import { useStore } from '../store';
import './privacy-policy.css';

export function privacyPolicyUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function usePrivacyPolicy() {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    // Public metadata only. Do not attach a session or let a configured server redirect this read.
    void fetch('/api/version', { credentials: 'omit', cache: 'no-store', redirect: 'error', signal: controller.signal })
      .then(async response => {
        // A local source checkout has no release manifest and returns 503 with public config.
        if (!response.ok && response.status !== 503) return null;
        return privacyPolicyUrl((await response.json()).privacyPolicyUrl);
      })
      .then(value => { if (!controller.signal.aborted) setUrl(value); })
      .catch(() => {});
    return () => controller.abort();
  }, []);
  return url;
}

export function PrivacyPolicyLink() {
  const url = usePrivacyPolicy();
  return url ? <a className="privacy-policy-link" href={url} target="_blank" rel="noopener noreferrer">Privacy policy</a> : null;
}

/** Keep the sign-in form and its lifecycle unchanged; public legal information is a sibling. */
export function PrivacyPolicyEntry({ children }: { children: ReactNode }) {
  const signedOut = useStore(s => s.authChecked && !s.user);
  const url = usePrivacyPolicy();
  const show = signedOut && url;
  return <div className={show ? 'privacy-policy-entry privacy-policy-entry--visible' : 'privacy-policy-entry'}>
    {children}
    {show && <footer className="privacy-policy-footer"><a className="privacy-policy-link" href={url} target="_blank" rel="noopener noreferrer">Privacy policy</a></footer>}
  </div>;
}

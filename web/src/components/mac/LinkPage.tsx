import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, ClipboardPaste, Download, KeyRound, Laptop, LogIn, ScanLine } from 'lucide-react';
import { Page, Card } from '../layout';
import { SwarmMark } from '../SwarmMark';
import { cleanCode, formatCode, linkTokenFrom, macApi, thisDeviceName, isPhoneLike } from '../../lib/macApi';
import '../../styles/messaging.css';
import '../../styles/mac-control.css';
import { MAC_DOWNLOAD_URL } from '../../lib/macRelease';
import { MacInstallGuidance } from './MacInstallGuidance';

export const MAC_APP_URL = MAC_DOWNLOAD_URL;

type Step = { kind: 'menu' } | { kind: 'code' } | { kind: 'paste' } | { kind: 'confirm'; token?: string; code?: string } | { kind: 'done'; name: string };

declare global { interface Window { webkit?: { messageHandlers?: Record<string, { postMessage: (body: unknown) => void } | undefined> } } }
/** The iPhone app provides a native camera scanner; on a scan it opens /link#t=<token> here. */
const nativeScanner = () => window.webkit?.messageHandlers?.swarmScanner;

function fromLocation(): Step {
  const params = new URLSearchParams(location.hash.replace(/^#/, ''));
  const token = params.get('t'), code = params.get('c');
  if (token && /^sml_[A-Za-z0-9_-]{16,200}$/.test(token)) return { kind: 'confirm', token };
  if (code && cleanCode(code).length === 8) return { kind: 'confirm', code: cleanCode(code) };
  // The iPhone scanner's "Enter a code" and "Paste a link" open these steps directly.
  if (location.hash === '#enter') return { kind: 'code' };
  if (location.hash === '#paste') return { kind: 'paste' };
  return { kind: 'menu' };
}

/** Public /link page: link this phone to a Mac with a QR code, a short code or a link. Works signed in or out. */
export function LinkPage() {
  const [step, setStep] = useState<Step>(fromLocation);
  useEffect(() => {
    const onHash = () => setStep(fromLocation());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  // The token never stays in the address bar or history once read.
  useEffect(() => { if (/[#&]t=/.test(location.hash)) history.replaceState(null, '', '/link'); }, [step]);
  const back = step.kind === 'menu' || step.kind === 'done' ? null : () => setStep({ kind: 'menu' });

  return <div className="join access-invite link-page">
    <header className="join__bar">
      {back ? <button type="button" className="link-page__back" onClick={back} aria-label="Back"><ChevronLeft size={18} aria-hidden /><span>Back</span></button>
        : <a href="/" aria-label="Back to Swarm"><ChevronLeft size={18} aria-hidden /><span>Swarm</span></a>}
      <SwarmMark size={24} />
    </header>
    <main><Page type="form"><Card className="join__card link-page__card">
      {step.kind === 'menu' && <Menu go={setStep} />}
      {step.kind === 'code' && <CodeStep go={setStep} />}
      {step.kind === 'paste' && <PasteStep go={setStep} />}
      {step.kind === 'confirm' && <ConfirmStep token={step.token} code={step.code} go={setStep} />}
      {step.kind === 'done' && <Done name={step.name} />}
    </Card></Page></main>
  </div>;
}

function Option({ icon: Icon, title, detail, onClick, href, testId }: { icon: typeof Laptop; title: string; detail?: string; onClick?: () => void; href?: string; testId?: string }) {
  const body = <><span className="link-option__icon" aria-hidden><Icon size={20} /></span><span className="link-option__text"><strong>{title}</strong>{detail && <span>{detail}</span>}</span><ChevronRight size={16} className="link-option__chev" aria-hidden /></>;
  return <li>{href ? <a className="link-option" href={href} data-testid={testId}>{body}</a> : <button type="button" className="link-option" onClick={onClick} data-testid={testId}>{body}</button>}</li>;
}

function Menu({ go }: { go: (s: Step) => void }) {
  const scanner = nativeScanner();
  return <>
    <h1 className="join__title">Link another computer</h1>
    <p className="join__pitch">Control your Mac from this phone, and run agents on it with your Claude or ChatGPT plan.</p>
    <ul className="link-options">
      {scanner && <Option icon={ScanLine} title="Scan a QR code" detail="On your Mac: Swarm, Settings, Phone" onClick={() => scanner.postMessage({ action: 'scan' })} testId="link-scan" />}
      <Option icon={KeyRound} title="Enter a code" detail="8 characters, shown under the QR code" onClick={() => go({ kind: 'code' })} testId="link-code" />
      <Option icon={ClipboardPaste} title="Paste a link" detail="Copied from your Mac" onClick={() => go({ kind: 'paste' })} testId="link-paste" />
    </ul>
    <div className="link-page__divider" role="separator"><span>or</span></div>
    <ul className="link-options">
      <Option icon={LogIn} title="Log in to Swarm cloud" detail="Use Swarm without a Mac" href="/" testId="link-login" />
      <Option icon={Download} title="Get the Mac app" detail="Free download for macOS" href={MAC_APP_URL} testId="link-mac-app" />
    </ul>
    <p className="link-page__install"><MacInstallGuidance /></p>
  </>;
}

function CodeStep({ go }: { go: (s: Step) => void }) {
  const [code, setCode] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  return <form onSubmit={e => { e.preventDefault(); if (code.length === 8) go({ kind: 'confirm', code }); }}>
    <h1 className="join__title">Enter a code</h1>
    <p className="join__pitch">Type the 8 characters shown on your Mac in Swarm, Settings, Phone.</p>
    <input ref={input} className="text-input link-code-input" value={formatCode(code)} onChange={e => setCode(cleanCode(e.target.value))} aria-label="Code from your Mac" placeholder="ABCD-EFGH"
      autoCapitalize="characters" autoCorrect="off" autoComplete="one-time-code" spellCheck={false} inputMode="text" />
    <button type="submit" className="btn btn--primary link-page__submit" disabled={code.length !== 8}>Continue</button>
  </form>;
}

function PasteStep({ go }: { go: (s: Step) => void }) {
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const canRead = typeof navigator.clipboard?.readText === 'function';
  const submit = (value: string) => {
    const token = linkTokenFrom(value);
    if (!token) { setError('That is not a Swarm link. Copy the link again from your Mac.'); return; }
    go({ kind: 'confirm', token });
  };
  return <form onSubmit={e => { e.preventDefault(); submit(text); }}>
    <h1 className="join__title">Paste a link</h1>
    <p className="join__pitch">On your Mac, choose Copy link in Swarm, Settings, Phone, then paste it here.</p>
    <input className="text-input" value={text} onChange={e => { setText(e.target.value); setError(''); }} aria-label="Link from your Mac" placeholder="https://.../link#t=..." autoCapitalize="off" autoCorrect="off" spellCheck={false} />
    {canRead && <button type="button" className="btn btn--secondary link-page__submit" onClick={async () => { try { const v = await navigator.clipboard.readText(); setText(v); submit(v); } catch { setError('Paste the link into the box instead.'); } }}>Paste from clipboard</button>}
    {error && <div className="card__error join__error" role="alert">{error}</div>}
    <button type="submit" className="btn btn--primary link-page__submit" disabled={!text.trim()}>Continue</button>
  </form>;
}

function ConfirmStep({ token, code, go }: { token?: string; code?: string; go: (s: Step) => void }) {
  const [name, setName] = useState(thisDeviceName());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const link = async () => {
    setBusy(true); setError('');
    try {
      const result = await macApi.exchange({ ...(token ? { token } : { code }), name: name.trim() || thisDeviceName(), kind: isPhoneLike() ? 'phone' : 'web' });
      try { localStorage.setItem('swarm.macLinked', '1'); } catch { /* private mode */ }
      go({ kind: 'done', name: result.device.name });
    } catch (e) { setError(e instanceof Error ? e.message : 'Couldn\'t link. Make a new code on your Mac.'); }
    finally { setBusy(false); }
  };
  return <>
    <h1 className="join__title">Link to your Mac?</h1>
    <p className="join__pitch">This phone will see your Mac's screen and can click, type, open apps and run agents on it. Unlink it any time from the phone, the Mac or the web.</p>
    {code && <div className="phone-link__code link-page__code">{formatCode(code)}</div>}
    <label className="mac-field"><span>Name for this phone</span><input className="text-input" value={name} maxLength={60} onChange={e => setName(e.target.value)} /></label>
    {error && <div className="card__error join__error" role="alert">{error}</div>}
    <button type="button" className="btn btn--primary link-page__submit" disabled={busy} onClick={() => void link()} data-testid="link-confirm">{busy ? 'Linking...' : 'Link'}</button>
    <button type="button" className="btn btn--secondary link-page__submit" disabled={busy} onClick={() => go({ kind: 'menu' })}>Cancel</button>
  </>;
}

function Done({ name }: { name: string }) {
  return <>
    <h1 className="join__title">Linked</h1>
    <p className="join__pitch">{name} is linked to your Mac. You are signed in to the same account, so the whole app works here.</p>
    <a className="btn btn--primary link-page__submit" href="/#settings/mac" data-testid="link-open-mac">Open Your Mac</a>
    <a className="btn btn--secondary link-page__submit" href="/">Go to Swarm</a>
  </>;
}

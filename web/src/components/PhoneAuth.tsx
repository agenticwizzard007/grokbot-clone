import { useEffect, useId, useState } from 'react';
import { Smartphone, AlertCircle } from 'lucide-react';
import { ApiError } from '../lib/api';
import { configApi, type MessagingStatus, type PhoneStart } from '../lib/configApi';
import { WhatsAppIcon } from './WhatsAppIcon';
import { AuthButton } from './AuthButton';
import '../styles/messaging.css';

const PHONE_FORMAT_ERROR = 'Enter your full number with country code, like +1 415 555 0123.';
const prettyNumber = (n: string) => n.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, '+1 ($1) $2-$3');
// "?&body=" opens Messages with the text filled in on both iOS and Android.
const smsLink = (n: string, body: string) => `sms:${n}?&body=${encodeURIComponent(body)}`;

/**
 * Continue with your phone number. A 6-digit code reaches the phone: texted right away when the number already
 * reaches Swarm, otherwise after the person texts the line (one tap opens Messages with the connect text).
 * The line can't text a number that connected but never wrote to it, so the page says which thread to text:
 * the one Swarm's contact card arrived in (Inkbox names that number when it refuses), never the router number.
 * mode 'signin': verifying signs in, or creates the account. mode 'attach': connects the number to this account.
 */
export function PhoneAuth({ mode, onAttached, reauth = false, onCodeStep, inviteCode, onOnboarding, google = false, merge = false, phoneInputId }: { google?: boolean; merge?: boolean; inviteCode?: string; onOnboarding?: (state: string) => void; onCodeStep?: (active: boolean) => void; mode: 'signin' | 'attach'; onAttached?: (s: MessagingStatus) => void; reauth?: boolean; phoneInputId?: string }) {
  const phoneHint = useId();
  const [phone, setPhone] = useState('');
  const [start, setStart] = useState<PhoneStart | null>(null);
  useEffect(() => { onCodeStep?.(!!start); }, [start, onCodeStep]);
  const [code, setCode] = useState('');
  const [activeDigit, setActiveDigit] = useState(0);
  const [resendIn, setResendIn] = useState(0);
  useEffect(() => { if (!resendIn) return; const timer = setTimeout(() => setResendIn(n => n - 1), 1000); return () => clearTimeout(timer); }, [resendIn]);
  const [invite, setInvite] = useState('');
  const [needInvite, setNeedInvite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Connecting a number that already has its own account: offer to sign in with it instead. */
  const [existing, setExisting] = useState(false);

  const begin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (phone.replace(/\D/g, '').length < 8) { setError(PHONE_FORMAT_ERROR); return; }
    setBusy(true); setError(null); setExisting(false);
    try { setStart(await (mode === 'signin' ? configApi.phoneStart(phone.trim(), inviteCode, google) : configApi.phoneAttachStart(phone.trim(), merge))); setCode(''); setResendIn(30); }
    catch (err) {
      setStart(null);
      setError((err as Error).message);
      if (mode === 'attach' && !merge && err instanceof ApiError && err.status === 409) setExisting(true);
    }
    finally { setBusy(false); }
  };

  const signInWithPhone = async () => {
    setBusy(true);
    try { await configApi.logout(); } catch { /* the session may already be gone */ }
    window.location.href = '/';
  };

  const verify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!start) return;
    if (code.replace(/\D/g, '').length !== 6) { setError('Enter the 6-digit code.'); return; }
    setBusy(true); setError(null);
    try {
      if (mode === 'signin') {
        const result = await configApi.phoneVerify(start.id, code, needInvite ? invite.trim() : inviteCode, google);
        window.location.href = result.redirect ?? (!reauth && result.created ? '/#first-run' : '/');
        return;
      }
      onAttached?.(await configApi.phoneAttachVerify(start.id, code, merge));
      setStart(null); setPhone(''); setCode('');
    } catch (err) {
      const msg = (err as Error).message;
      if (err instanceof ApiError && err.status === 403 && /invite/i.test(msg)) setNeedInvite(true);
      if (err instanceof ApiError && err.code?.startsWith('onboarding:')) onOnboarding?.(err.code.slice(11));
      setError(msg);
    } finally { setBusy(false); }
  };

  if (!start) {
    return (
      <form className="phone-auth" onSubmit={begin}>
        <label className="phone-auth__field">
          <span className="phone-auth__label">Phone number</span>
          <input id={phoneInputId} className="text-input phone-auth__input" type="tel" inputMode="tel" autoComplete="tel" placeholder="+356 9999 9999" value={phone} onChange={(e) => { setPhone(e.target.value); setError(null); }} aria-invalid={!!error} aria-describedby={phoneHint} />
        </label>
        <div className="phone-auth__input-hint" id={phoneHint}>Include your country code.</div>
        <AuthButton type="submit" disabled={busy} aria-busy={busy} icon={<Smartphone size={20} strokeWidth={1.75} />}>{busy ? 'Sending...' : mode === 'signin' && !google ? 'Continue with phone' : 'Send me a code'}</AuthButton>
        {/* Sign-in reserves the error row so a validation message does not shift the centred form. */}
        {mode === 'signin' ? <div className="phone-auth__error-slot">
          <div className="card__error phone-auth__error phone-auth__error-space" aria-hidden="true"><AlertCircle size={16} />{PHONE_FORMAT_ERROR}</div>
          {error && <div className="card__error phone-auth__error" role="alert"><AlertCircle size={16} aria-hidden />{error}</div>}
        </div>
          : error && <div className="card__error phone-auth__error" role="alert"><AlertCircle size={16} aria-hidden />{error}</div>}
        {existing && <button type="button" className="btn btn--secondary phone-auth__btn" disabled={busy} onClick={() => void signInWithPhone()}>Sign out and continue with this phone</button>}

      </form>
    );
  }

  return (
    <form className="phone-auth" onSubmit={verify}>
      {/* Announced for assistive technology; the Paper code step shows no extra visible label. */}
      <div className="sr-only phone-auth__title">Check your phone</div>
      {start.delivery === 'sent' && <p className="phone-auth__sent">Sent to {phone}.</p>}
      <div className={`phone-auth__otp${error ? ' is-error' : ''}`}>
        {Array.from({ length: 6 }, (_, index) => <span key={index} className={index === activeDigit ? 'is-active' : undefined} aria-hidden="true">{code[index] || ''}</span>)}
        {/* One native input preserves SMS autofill, paste and a single keyboard tab stop.
            Only the visible digit at its selection gets a focus indicator. */}
        <input className="phone-auth__code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code}
          onFocus={e => setActiveDigit(Math.min(e.currentTarget.selectionStart ?? code.length, 5))}
          onSelect={e => setActiveDigit(Math.min(e.currentTarget.selectionStart ?? code.length, 5))}
          onClick={e => {
            // The transparent input's text metrics do not match the visual boxes.
            // Map a click/tap to a box, selecting a filled digit for replacement.
            if (e.detail !== 1) return;
            const input = e.currentTarget;
            const boxes = Array.from(input.parentElement!.querySelectorAll('span'));
            const index = boxes.findIndex(box => e.clientX < box.getBoundingClientRect().right);
            const position = Math.min(index < 0 ? 5 : index, code.length);
            input.setSelectionRange(position, Math.min(position + 1, code.length));
            setActiveDigit(position);
          }}
          onPaste={e => {
            const digits = e.clipboardData.getData('text').replace(/[^\d]/g, '').slice(0, 6);
            if (digits) {
              e.preventDefault();
              e.currentTarget.setRangeText(digits, 0, e.currentTarget.value.length, 'end');
              setCode(digits); setActiveDigit(Math.min(digits.length, 5)); setError(null);
            }
          }}
          onChange={e => {
            const input = e.currentTarget;
            const digits = input.value.replace(/[^\d]/g, '');
            const position = input.value.slice(0, input.selectionStart ?? input.value.length).replace(/[^\d]/g, '').length;
            if (digits !== input.value) {
              input.value = digits;
              input.setSelectionRange(position, position);
            }
            setCode(digits); setActiveDigit(Math.min(position, 5)); setError(null);
          }}
          aria-label="6-digit code" aria-invalid={!!error} autoFocus />
      </div>
      {needInvite && (
        <input className="text-input phone-auth__input" placeholder="Invite code" value={invite} onChange={(e) => { setInvite(e.target.value.toUpperCase()); setError(null); }} aria-label="Invite code" />
      )}
      {error && <div className="card__error phone-auth__error phone-auth__code-error" role="alert"><AlertCircle size={14} aria-hidden />{error}</div>}
      <AuthButton type="submit" disabled={busy} aria-busy={busy}>{busy ? 'Checking...' : merge ? 'Verify and merge accounts' : google ? 'Verify and connect Google' : mode === 'signin' ? 'Verify' : 'Connect this number'}</AuthButton>
      {start.delivery === 'text-first' && start.textNumber && (
        <div className="phone-auth__help">
          <div>Text Swarm to get your code.</div>
          <a className="btn btn--secondary phone-auth__btn" href={smsLink(start.textNumber, 'hi')}>Open Messages</a>
          <div className="phone-auth__small">Send "hi" to {prettyNumber(start.textNumber)}.</div>
        </div>
      )}
      {start.delivery === 'text-first' && !start.textNumber && start.line && (
        <div className="phone-auth__help">
          <div>{start.line.direct ? 'Text Swarm to get your code.' : 'Send the connection text to get your code.'}</div>
          {start.line.whatsapp?.messageLink && <>
            <a className="btn btn--secondary phone-auth__btn phone-auth__btn--whatsapp" href={start.line.whatsapp.messageLink}><WhatsAppIcon /> Open WhatsApp</a>
            <div className="phone-auth__small">Send the filled-in WhatsApp message to get your code.</div>
          </>}
          <a className="btn btn--secondary phone-auth__btn" href={start.line.smsLink}>Open Messages</a>
          {start.line.direct ? <div className="phone-auth__small">Send “hi” to {prettyNumber(start.line.number)}.</div> :
          <div className="phone-auth__small">In Messages, send <code>{start.line.connectCommand}</code> to <code>{prettyNumber(start.line.number)}</code>. Swarm's contact card then arrives in a new thread: reply “hi” there to get your code.</div>}
        </div>
      )}
      <div className="phone-auth__links">
        {start.delivery === 'sent' && <button type="button" className="phone-auth__resend" disabled={busy || resendIn > 0} onClick={(e) => void begin(e)}>{resendIn > 0 ? `Resend code in 0:${String(resendIn).padStart(2, '0')}` : 'Resend code'}</button>}
        <button type="button" className="phone-auth__change" onClick={() => { setStart(null); setCode(''); setError(null); setNeedInvite(false); }}>Use a different number</button>
      </div>
    </form>
  );
}

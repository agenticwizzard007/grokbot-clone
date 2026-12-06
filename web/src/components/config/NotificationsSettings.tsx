import { useEffect, useRef, useState } from 'react';
import { Bell } from 'lucide-react';
import { api, type AccountPreferences } from '../../lib/api';
import { navigation } from '../../configStore';
import { useStore } from '../../store';
import { SettingRow } from './SettingRow';
import { setWorkContext } from './TaskCards';
import { Switch } from './ui';

/** Account choice for app alerts. Omitted when both notification rollout flags are off. */
export function NotificationsSettings() {
  const accountId = useStore(s => s.user?.id);
  const [preferences, setPreferences] = useState<AccountPreferences | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const mounted = useRef(false), locked = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    let active = true;
    setPreferences(null); setError('');
    api.preferences().then(p => { if (active) setPreferences(p); })
      .catch(() => { if (active) setError('Could not load notification settings.'); });
    return () => { active = false; };
  }, [accountId, reload]);
  const current = () => mounted.current && useStore.getState().user?.id === accountId;
  const change = async (needsYouNotifications: boolean) => {
    if (locked.current || !current()) return;
    locked.current = true; setSaving(true); setError('');
    try {
      const saved = await api.updatePreferences({ needsYouNotifications });
      if (current()) setPreferences(saved);
    } catch { if (current()) setError('Could not save notification settings. Try again.'); }
    finally { locked.current = false; if (current()) setSaving(false); }
  };
  const openPending = () => {
    setWorkContext({ filter: 'needs_input' });
    navigation.navigate({ kind: 'work', route: { tab: 'Tasks' } });
  };
  return <>
    {preferences?.needsYouNotifications !== undefined && <SettingRow icon={Bell} title="Notifications" sub={<>
      Needs-you alerts in the Mac and iOS apps. Your device must also allow notifications.<br />
      <button type="button" className="link-btn" onClick={openPending}>View items needing you</button>
    </>}>
      <Switch label="Needs-you notifications" on={preferences.needsYouNotifications} disabled={saving} onChange={value => void change(value)} />
    </SettingRow>}
    {error && <p className="cfg-error" role="alert">{error} {!preferences && <button type="button" className="link-btn" onClick={() => setReload(n => n + 1)}>Retry</button>}</p>}
  </>;
}

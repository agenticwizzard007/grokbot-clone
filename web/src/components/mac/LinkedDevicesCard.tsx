import { useCallback, useEffect, useState } from 'react';
import { ChevronRight, Smartphone, Laptop } from 'lucide-react';
import { Section, Card, Row } from '../layout';
import { SettingIcon } from '../config/SettingRow';
import { useConfigUI } from '../../configStore';
import { macApi, type ControlDevice } from '../../lib/macApi';
import { DeviceRow, RecentActivity } from './PhoneSection';

/** Settings > Computer (with the Mac selected): phones and browsers linked to control it, with Revoke and recent activity. */
export function LinkedDevicesCard() {
  const [devices, setDevices] = useState<ControlDevice[] | null>(null);
  const load = useCallback(() => macApi.devices().then(r => setDevices(r.devices)).catch(() => setDevices([])), []);
  useEffect(() => { void load(); }, [load]);
  const open = (section: 'phone' | 'mac') => useConfigUI.getState().openAppSettings(section);
  return <>
    <Section title="Phones that control this Mac">
      <Card variant="list" data-testid="computer-linked-devices">
        {devices === null ? <Row title={<span role="status">Loading</span>} /> : !devices.length ? <Row leading={<SettingIcon icon={Smartphone} />} title="No phones linked" /> : devices.map(d => <DeviceRow key={d.id} device={d} onRevoked={load} />)}
        <Row leading={<SettingIcon icon={Smartphone} />} title="Link a phone" subtitle={<span className="cfg-row__sub">Show a QR code and a short code.</span>}
          trailing={<button type="button" className="cfg-btn cfg-btn--secondary" aria-label="Open Phone settings" onClick={() => open('phone')}>Open <ChevronRight size={14} aria-hidden /></button>} />
        <Row leading={<SettingIcon icon={Laptop} />} title="Control from this device" subtitle={<span className="cfg-row__sub">Live screen, apps, agents and Stop.</span>}
          trailing={<button type="button" className="cfg-btn cfg-btn--secondary" aria-label="Open Your Mac" onClick={() => open('mac')}>Open <ChevronRight size={14} aria-hidden /></button>} />
      </Card>
      <div className="cfg-field__hint">Revoking a phone ends its control at once. Stop on the Mac always wins over a phone.</div>
    </Section>
    <RecentActivity limit={5} />
  </>;
}

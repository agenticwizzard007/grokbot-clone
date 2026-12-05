import { Download, ShieldCheck } from 'lucide-react';
import { Card, Row, Section } from '../layout';
import { SettingRow } from './SettingRow';
import { useEffect, useState } from 'react';
import { isNativeApp } from '../../lib/native';
import { isMacPlatform } from './settingsLogic';
import '../../styles/device-access.css';

/** Stable asset on the mac-latest prerelease, refreshed by .github/workflows/mac-build.yml. */
export const MAC_APP_DOWNLOAD_URL = 'https://github.com/agenticwizzard007/grokbot-clone/releases/download/mac-latest/Swarm-macOS.dmg';

/** Download link for the unsigned Mac test build. Hidden inside the native apps. */
export function MacAppDownload() {
  if (isNativeApp) return null;
  return (
    <div className="device-access-link mac-app-download" data-swarm-mac-download="">
      <a className="cfg-btn cfg-btn--secondary" href={MAC_APP_DOWNLOAD_URL}><Download size={14} aria-hidden />Download the Mac app</a>
      <span>Unsigned test build. To open it the first time, Control-click Swarm in Applications and choose Open (on macOS 15, click Open Anyway in System Settings, Privacy &amp; Security).</span>
    </div>
  );
}

/** Computer is the only device-permissions surface. Native consent stays in the shell. */
export function DeviceAccessSection() {
  const available = () => isNativeApp && document.documentElement.dataset.swarmMacControl === 'available';
  const [nativeControls, setNativeControls] = useState(available);
  useEffect(() => {
    const observer = new MutationObserver(() => setNativeControls(available()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-swarm-mac-control'] });
    setNativeControls(available());
    return () => observer.disconnect();
  }, []);

  if (nativeControls) return <section className="device-access-native" data-swarm-mac-control-slot="" aria-label="Device access approvals and macOS permissions" />;
  // The native permission controls apply only on macOS; PC pairing also supports Linux.
  if (!isNativeApp && !isMacPlatform()) return (
    <Section title="Linux and Mac computers" className="device-access-note" aria-label="Linux and Mac computers">
      <Card variant="list">
        <Row title="Linux" subtitle="Use Connect your PC when PC pairing is available. Run the connect command in a terminal on that PC with Node.js 22+ and keep it running. Browser access also needs Google Chrome." />
        <Row title="macOS" subtitle="Accessibility, Screen Recording, Full Disk Access and Automation permissions apply only on macOS. The Mac app is optional and requires macOS." />
      </Card>
      <MacAppDownload />
    </Section>
  );

  return (
    <Section title="Use your Mac (optional)" className="device-access" aria-label="Device access">
      <Card variant="list">
        <SettingRow icon={ShieldCheck} title="Use your Mac" sub="Open Swarm on your Mac and go to Settings → Computer to approve and connect." status={<div>Mac app required</div>} />
        <SettingRow icon={ShieldCheck} title="Bot access" sub="Terminal, Files, Browsers, and Desktop & apps require review in the Mac app." />
        <SettingRow icon={ShieldCheck} title="Accessibility" sub="Required for mouse and keyboard control." />
        <SettingRow icon={ShieldCheck} title="Screen Recording" sub="Required for screen access." />
        <SettingRow icon={ShieldCheck} title="Full Disk Access" sub="Optional, when a task needs protected folders." />
        <SettingRow icon={ShieldCheck} title="Automation" sub="macOS asks for access per app." />
      </Card>
      <MacAppDownload />
      <div className="access-callout"><strong>Connect in the Mac app</strong><p>Keep Swarm open while it’s connected. Stop keeps this Mac selected but offline. Disconnect revokes access and returns Bots to the server’s default computer.</p></div>
    </Section>
  );
}

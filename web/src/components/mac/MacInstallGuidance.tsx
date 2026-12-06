import { useEffect, useState } from 'react';
import { MAC_RELEASE_URL, readMacRelease, type MacReleaseKind } from '../../lib/macRelease';

/** Shared by the public download and Computer settings. Never assumes signing status. */
export function MacInstallGuidance() {
  const [kind, setKind] = useState<MacReleaseKind>('unknown');
  useEffect(() => {
    let mounted = true;
    void readMacRelease().then(value => { if (mounted) setKind(value); });
    return () => { mounted = false; };
  }, []);
  return <span className="mac-install-guidance" data-mac-release={kind}>
    macOS 14 or later. Open the DMG and drag Swarm into Applications.
    {kind === 'unsigned' && <> This build is unsigned. In Applications, Control-click Swarm and choose Open.
      On macOS 15 or later, try opening Swarm, then go to System Settings &gt; Privacy &amp; Security &gt; Open Anyway and confirm.</>}
    {' '}<a href={MAC_RELEASE_URL} target="_blank" rel="noreferrer">Installation details</a>
  </span>;
}

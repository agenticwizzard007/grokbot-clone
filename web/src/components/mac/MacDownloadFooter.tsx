import { Download } from 'lucide-react';
import { MAC_DOWNLOAD_URL } from '../../lib/macRelease';
import { MacInstallGuidance } from './MacInstallGuidance';

export default function MacDownloadFooter() {
  return <footer className="mac-download-footer" aria-label="Swarm for Mac">
    <a className="cfg-btn cfg-btn--primary" href={MAC_DOWNLOAD_URL}><Download size={16} aria-hidden />Download for Mac</a>
    <MacInstallGuidance />
  </footer>;
}

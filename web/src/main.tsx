import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { startCustomization } from './customization/runtime';
import { App } from './App';
import { PrivacyPolicyEntry } from './components/PrivacyPolicy';
import { MacDownloadEntry } from './components/mac/MacDownloadEntry';
import './styles/tokens.css';
import './styles/base.css';
import './styles/customization.css';
import './styles/config.css'; // Shared control geometry precedes lazy page overrides.
import './styles/scrollbars.css';
import './styles/skeletons.css'; // Loading placeholders never wait for lazy page CSS.
import './styles/mobile-readiness.css'; // Phone-only tap targets, contrast and pruning.
import './styles/inputs.css'; // One text input behaviour: no blue focus box, typing pulse, keyboard cue.
import { installTypingPulse } from './lib/typingPulse';
import './lib/native';
import { markFontsReady } from './lib/fonts';
import './configStore'; // Restore the saved theme before either entry surface renders.

markFontsReady();
startCustomization();
installTypingPulse();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <PrivacyPolicyEntry><MacDownloadEntry><App /></MacDownloadEntry></PrivacyPolicyEntry>
  </StrictMode>,
);

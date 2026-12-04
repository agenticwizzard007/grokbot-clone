import { useState } from 'react';
import { KeyRound, Terminal } from 'lucide-react';
import { Page, Section, Card, ButtonGroup } from './layout';
import { ProviderMark } from './ProviderMark';
import { useConfigUI } from '../configStore';
import '../styles/signin-brand.css';

const options = [
  { provider: 'claude', title: 'Claude plan', detail: 'Pro or Max plan', next: 'Next: sign in with Claude' },
  { provider: 'openai', title: 'ChatGPT plan', detail: 'Plus or Pro plan', next: 'Next: sign in with ChatGPT' },
  { provider: 'openrouter', title: 'OpenRouter key', detail: 'Pay per use', next: 'Next: add your key' },
] as const;

export function FirstRun() {
  const [choice, setChoice] = useState(0);
  const selected = options[choice];
  const continueSetup = () => {
    const ui = useConfigUI.getState();
    if (selected.provider === 'openrouter') ui.openAppSettings('keys');
    else { ui.openAppSettings('subscriptions'); useConfigUI.setState({ subscriptionProvider: selected.provider === 'claude' ? 'claude' : 'codex' }); }
  };
  // Paper order: progress, step label, title, radio cards, what happens next, actions.
  return <main className="first-run">
    <Page type="form">
      <div className="first-run__progress" aria-hidden="true"><span /><span /><span /></div>
      <header className="layout-page__header first-run__header"><p className="first-run__step">Step 2 of 3</p><h1>Connect a model</h1></header>
      <Section className="first-run__options">
        {options.map((option, index) => <Card key={option.provider} className={`first-run__card${choice === index ? ' first-run__selected' : ''}`}>
          <button type="button" className="first-run__option" aria-pressed={choice === index} onClick={() => setChoice(index)}>
            <ProviderMark provider={option.provider} /><span className="first-run__text"><strong>{option.title}</strong><small>{option.detail}</small></span><span className="first-run__radio" aria-hidden="true" />
          </button>
        </Card>)}
      </Section>
      <Card className="first-run__next">{choice === 2 ? <KeyRound size={18} aria-hidden /> : <Terminal size={18} aria-hidden />}<span>{selected.next}</span></Card>
      <ButtonGroup className="first-run__actions"><button type="button" className="btn btn--primary" onClick={continueSetup}>Continue</button></ButtonGroup>
    </Page>
  </main>;
}

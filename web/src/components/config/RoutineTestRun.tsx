import { useEffect, useRef, useState } from 'react';
import type { Routine } from '@shared/types';
import { configApi } from '../../lib/configApi';
import { deliverablesApi, type RunDetails, type TestRunDraft } from '../../lib/deliverablesApi';

const active = (status: string) => ['queued', 'running', 'waiting'].includes(status);
const statusText = { queued: 'Queued', running: 'Running', waiting: 'Waiting for reply', completed: 'Completed', failed: 'Failed', unknown: 'Needs verification', cancelled: 'Cancelled' };

export function TestRunDrafts({ drafts }: { drafts: TestRunDraft[] }) {
  return <div className="routine-test-drafts">
    <p>{`Test run: ${drafts.length} actions were saved as drafts, nothing was sent.`}</p>
    {drafts.map(draft => <details key={draft.id}>
      <summary>Draft: {draft.tool}</summary>
      <pre>{draft.args}</pre>
    </details>)}
  </div>;
}

export function RoutineTestRun({ routine, disabled, onStarted }: { routine: Routine; disabled: boolean; onStarted: () => void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [runId, setRunId] = useState<string>(), [result, setResult] = useState<RunDetails>();
  const [revision, setRevision] = useState(0);
  const mounted = useRef(false), starting = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const start = async () => {
    if (starting.current || disabled) return;
    starting.current = true; setBusy(true); setError('');
    try {
      const response = await configApi.testRunRoutine(routine.id);
      if (!mounted.current) return;
      setResult(undefined); setRunId(response.runId); onStarted();
    } catch (failure) { if (mounted.current) setError((failure as Error).message); }
    finally { starting.current = false; if (mounted.current) setBusy(false); }
  };
  useEffect(() => {
    if (!runId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const value = await deliverablesApi.run(runId, controller.signal);
        if (controller.signal.aborted) return;
        if (value.run.id !== runId || value.run.botId !== routine.botId || value.run.routineId !== routine.id || value.run.kind !== 'test') throw new Error('Could not load this routine test run.');
        setResult(value); setError('');
        if (active(value.run.status)) timer = setTimeout(() => void load(), 2000);
      } catch (failure) { if (!controller.signal.aborted) setError((failure as Error).message); }
    };
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [runId, routine.id, routine.botId, revision]);
  const running = !!runId && (!result || active(result.run.status));
  return <section className="routine-test-run" aria-label={`${routine.name} test run`}>
    <button type="button" className="cfg-btn cfg-btn--secondary" disabled={disabled || busy || running} onClick={() => void start()}>{busy ? 'Starting test run...' : 'Test run'}</button>
    <p className="cfg-field__hint">Preview this routine. Outbound actions are saved as drafts, nothing is sent. Its schedule stays the same.</p>
    {error && <p role="alert" className="cfg-error">{error} {runId && <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setRevision(value => value + 1)}>Retry test results</button>}</p>}
    {runId && <div aria-label="Test run results">
      <p role="status">{result ? `Test run: ${statusText[result.run.status]}` : 'Loading test run results...'}</p>
      {result?.run.error && <p className="cfg-error">{result.run.error}</p>}
      {result?.testDrafts && <TestRunDrafts drafts={result.testDrafts} />}
    </div>}
  </section>;
}

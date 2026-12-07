import { useEffect, useRef, useState } from 'react';
import { Download, Upload } from 'lucide-react';
import { Modal } from '../modals/Modal';
import { Row } from '../layout';
import { useStore } from '../../store';
import { useConfigUI } from '../../configStore';
import { downloadAgent, reviewAgentExport, uploadAgent, type AgentExportReview, type AgentImportSummary } from '../../lib/agentFileApi';
import './agent-file.css';

const counted = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

export function ExportAgent({ botId }: { botId: string }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [review, setReview] = useState<AgentExportReview | null>(null);
  const request = useRef(0);
  const open = async () => {
    const revision = ++request.current;
    setBusy(true); setError('');
    try { const value = await reviewAgentExport(botId); if (request.current === revision) setReview(value); }
    catch (e) { if (request.current === revision) setError((e as Error).message); }
    finally { if (request.current === revision) setBusy(false); }
  };
  const download = async () => {
    if (!review) return;
    setBusy(true); setError('');
    try { await downloadAgent(botId, review.reviewId); setReview(null); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return <div className="agent-file-export"><Row title="Export agent" subtitle="Download saved instructions, skills, routines, and memories." trailing={<button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void open()}><Download size={16} aria-hidden />{busy && !review ? 'Preparing...' : 'Export agent'}</button>} />{error && !review && <p role="alert" className="cfg-error">{error}</p>}
    {review && <Modal label="Review export" onClose={() => { if (!busy) setReview(null); }} className="agent-file-modal">
      <div className="agent-file-content"><h2>Review export</h2>
        <p>{review.name}: {counted(review.counts.skills, 'skill')}, {counted(review.counts.routines, 'routine')}, {review.counts.memories === 1 ? '1 memory' : `${review.counts.memories} memories`}, {counted(review.counts.connectors, 'app')} and {counted(review.counts.mcpServers, 'MCP server')}. No credentials, account details or connection ids are included.</p>
        <section aria-label="Redactions"><h3>{review.redacted === 0 ? 'Nothing was redacted' : `${review.redacted} ${review.redacted === 1 ? 'item was' : 'items were'} redacted`}</h3>
          {review.redacted === 0 ? <p>No secrets, contact details or private links were found in this agent's text.</p>
            : <><p>Values that look like secrets, private links or contact details are replaced with [redacted] in these fields:</p>
              <ul>{review.redactions.map(r => <li key={r.field}>{r.label}{r.count > 1 ? ` (${r.count})` : ''}</li>)}</ul></>}</section>
        {error && <p className="cfg-error" role="alert">{error}</p>}
        <div className="agent-file-actions"><button type="button" className="cfg-btn cfg-btn--primary" disabled={busy} onClick={() => void download()}>{busy ? 'Exporting...' : 'Download'}</button>
          <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => setReview(null)}>Cancel</button></div>
      </div></Modal>}
  </div>;
}
export function ImportAgentButton({ collapsed = false }: { collapsed?: boolean }) {
  const [open, setOpen] = useState(false);
  const account = useStore(s => s.user?.id);
  return <><button type="button" className="sidebar__create" aria-label="Import agent" title="Import agent" onClick={() => setOpen(true)}><Upload size={20} aria-hidden />{!collapsed && <span>Import agent</span>}</button>
    {open && account && <ImportAgent key={account} account={account} onClose={() => setOpen(false)} />}</>;
}
function Summary({ value, imported }: { value: AgentImportSummary; imported: boolean }) {
  return <>
    <h3>{value.name}</h3>
    <p>{counted(value.created.skills, 'skill')}, {value.created.memories === 1 ? '1 memory' : `${value.created.memories} memories`}, {counted(value.created.routines, 'routine')}, {counted(value.created.eventTriggers, 'event trigger')}.</p>
    <section><h3>Paused routines</h3><p>{imported ? 'All imported routines are paused. Review them before enabling.' : 'All routines will start paused. Nothing is scheduled by importing.'}</p>
      {value.pausedRoutines.length ? <ul>{value.pausedRoutines.map((name, i) => <li key={i}>{name}</li>)}</ul> : <p>No routines in this file.</p>}</section>
    {!!value.eventRoutinesToReconnect?.length && <section><h3>Event triggers to reconnect</h3><ul>{value.eventRoutinesToReconnect.map((r, i) => <li key={i}><strong>{r.routine}:</strong> {r.note}</li>)}</ul></section>}
    <section><h3>Connectors to connect</h3>{value.connectorsToConnect.length ? <ul>{value.connectorsToConnect.map((c, i) => <li key={i}>{c.display_name}{c.permissions.length ? `: ${c.permissions.join(', ')}` : ''}</li>)}</ul> : <p>No app connections requested.</p>}
      {!!value.mcpServersToConnect.length && <><h3>MCP servers to configure</h3><ul>{value.mcpServersToConnect.map((s, i) => <li key={i}>{s.name}, {s.transport}{s.host ? `, ${s.host}` : ''}</li>)}</ul></>}</section>
    {!!value.skipped.length && <section><h3>Review separately</h3><ul>{value.skipped.map((s, i) => <li key={i}><strong>{s.section}:</strong> {s.reason}</li>)}</ul></section>}
  </>;
}
function ImportAgent({ account, onClose }: { account: string; onClose: () => void }) {
  const [file, setFile] = useState<File | null>(null), [summary, setSummary] = useState<AgentImportSummary | null>(null);
  const [result, setResult] = useState<AgentImportSummary | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const request = useRef(0), heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (result) heading.current?.focus(); }, [result]);
  const select = async (next: File | undefined) => {
    const revision = ++request.current; setFile(next ?? null); setSummary(null); setError('');
    if (!next) return;
    setBusy(true);
    try { const value = await uploadAgent(next, account, true); if (request.current === revision) setSummary(value); }
    catch (e) { if (request.current === revision) setError((e as Error).message); }
    finally { if (request.current === revision) setBusy(false); }
  };
  const run = async () => {
    if (!file || !summary || busy) return;
    setBusy(true); setError('');
    try { const value = await uploadAgent(file, account, false); setResult(value); void useStore.getState().loadBots().catch(() => {}); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const review = async () => {
    if (!result?.botId) return;
    try { await useStore.getState().loadBots(); onClose(); useConfigUI.getState().openBotSettings(result.botId, 'routines'); }
    catch { setError('The agent was imported. Reload the Bots list to review its routines.'); }
  };
  return <Modal label={result ? 'Agent imported' : 'Import agent'} onClose={() => { if (!busy) onClose(); }} className="agent-file-modal">
    <div className="agent-file-content"><h2 ref={heading} tabIndex={-1}>{result ? 'Agent imported' : 'Import agent'}</h2>
    {!result && <><p>Choose a Swarm Agent File ZIP, JSON, or YAML, up to 2 MB. Review the content before importing.</p><label className="agent-file-picker">Agent file<input type="file" accept=".zip,.json,.yaml,.yml" disabled={busy} onChange={e => void select(e.target.files?.[0])} /></label></>}
    {busy && <p role="status">{summary ? 'Importing agent...' : 'Reading agent file...'}</p>}
    {error && <p className="cfg-error" role="alert">{error}</p>}
    {(result || summary) && <Summary value={(result || summary)!} imported={!!result} />}
    <div className="agent-file-actions">
      {result ? <><button type="button" className="cfg-btn cfg-btn--primary" onClick={() => void review()}>Review paused routines</button>
        <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => { onClose(); useConfigUI.getState().openAppSettings('apps'); }}>Connect apps</button>
        {!!result.mcpServersToConnect.length && <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => { onClose(); useConfigUI.getState().openAppSettings('mcp'); }}>Configure MCP</button>}
        <button type="button" className="cfg-btn cfg-btn--secondary" onClick={onClose}>Done</button></>
        : <><button type="button" className="cfg-btn cfg-btn--primary" disabled={!summary || busy} onClick={() => void run()}>Import</button><button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={onClose}>Cancel</button></>}
    </div></div>
  </Modal>;
}

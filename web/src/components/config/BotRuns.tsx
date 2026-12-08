import { useCallback, useEffect, useRef, useState } from 'react';
import type { BotRunsPage, BotRun } from '@shared/activity/bot-runs-types';
import { Section } from '../layout';
import { useStore } from '../../store';
import { useActivity } from '../../activity/store';

export function useBotRuns(botId:string) {
  const account=useStore(s=>s.user?.id), running=useStore(s=>s.live[botId]?.isRunning);
  const [state,setState]=useState<{key:string;runs:BotRun[];next:string|null;count?:number;error?:string}>({key:'',runs:[],next:null});
  const [busy,setBusy]=useState(false), [revision,setRevision]=useState(0);
  const pending=useRef<AbortController|null>(null), key=`${account}:${botId}`;
  const load=useCallback(async (cursor?:string)=>{
    pending.current?.abort(); const controller=new AbortController(); pending.current=controller; setBusy(true);
    try {
      const response=await fetch(`/api/bots/${encodeURIComponent(botId)}/runs?limit=20${cursor?`&cursor=${encodeURIComponent(cursor)}`:''}`,{credentials:'include',signal:controller.signal});
      if(!response.ok) throw new Error('Could not load runs.');
      const page=await response.json() as BotRunsPage;
      if (!Array.isArray(page.runs) || !Array.isArray(page.events)) throw new Error('Invalid runs response.');
      if(controller.signal.aborted||useStore.getState().user?.id!==account)return;
      setState(previous=>({key,runs:cursor&&previous.key===key?[...previous.runs,...page.runs]:page.runs,next:page.next,count:page.runsThisWeek}));
      useActivity.getState().receive(page.events);
    } catch { if(!controller.signal.aborted) setState(previous=>({...(previous.key===key?previous:{runs:[],next:null}),key,error:'Could not load runs.'})); }
    finally { if(!controller.signal.aborted)setBusy(false); }
  },[botId,account,key]);
  useEffect(()=>{void load();return()=>pending.current?.abort();},[load,running,revision]);
  const current=state.key===key?state:{runs:[],next:null,count:undefined,error:undefined};
  return {...current,busy,more:()=>void load(current.next??undefined),retry:()=>setRevision(n=>n+1)};
}
export function BotRuns({data}:{data:ReturnType<typeof useBotRuns>}) {
  return <Section title="Runs" className="bot-runs-section">
    {data.error&&<p role="alert">{data.error} <button type="button" onClick={data.retry}>Retry</button></p>}
    {!data.runs.length&&!data.error&&<p>{data.busy?'Loading runs...':'No runs yet.'}</p>}
    {!!data.runs.length && <ol className="bot-runs">{data.runs.map(run=><li key={run.id}>
      <strong>{run.name||run.trigger.replaceAll('-',' ')}</strong><span>{run.trigger} · {run.status}</span>
      <time dateTime={new Date(run.createdAt).toISOString()}>{new Date(run.createdAt).toLocaleString()}</time>
      {run.durationMs!==null&&<span>{(run.durationMs/1000).toFixed(1)} seconds</span>}{run.error&&<p className="flow-error">{run.error}</p>}
    </li>)}</ol>}
    {data.next&&<button type="button" className="cfg-btn cfg-btn--secondary" disabled={data.busy} onClick={data.more}>{data.busy?'Loading...':'Load older runs'}</button>}
  </Section>;
}

import { useEffect, useId, useRef, useState } from 'react';
import { ArrowDown, CornerDownLeft, GitBranch, Server, Circle } from 'lucide-react';
import type { FlowModel, FlowNode } from '@shared/flow/model-types';
import { Section, Card, Row } from '../components/layout';
import { Modal } from '../components/modals/Modal';
import { BotAvatar } from '../avatar/BotAvatar';
import { useStore } from '../store';
import { ToolkitLogo } from '../components/ToolkitLogo';
import { openFlowNode, restoreFlowFocus } from './api';
import './flow.css';

const stateLabel = {ok:'OK',running:'Running',error:'Error',paused:'Paused',attention:'Needs attention'};
const date = (value?:number|null) => value == null ? 'Not recorded' : new Date(value).toLocaleString(undefined,{timeZoneName:'short'});
export function FlowChart({model,onNode,showHeading=true}: {model:FlowModel;onNode?:(node:FlowNode)=>void;showHeading?:boolean}) {
  const bots=useStore(s=>s.bots), title=useId(), root=useRef<HTMLElement>(null);
  const [selected,setSelected]=useState<string|null>(null), [expanded,setExpanded]=useState<string[]>([]);
  const node=model.lanes.flatMap(l=>l.nodes).find(n=>n.id===selected);
  useEffect(()=>{setSelected(null);setExpanded([]);},[model.botId]);
  useEffect(()=>{
    const restore=()=>requestAnimationFrame(()=>restoreFlowFocus(model.botId,root.current));
    restore(); window.addEventListener('swarm:flow-location',restore);
    return ()=>window.removeEventListener('swarm:flow-location',restore);
  },[model.botId]);
  return <section className="flow-chart" ref={root} aria-labelledby={showHeading ? title : undefined} aria-label={showHeading ? undefined : "Agent flow"}>
    {showHeading && <h2 id={title}>Agent flow</h2>}
    {model.purpose && <p className="flow-purpose">{model.purpose}</p>}
    <p className="flow-hint">Configured behavior and recorded activity. Select a node for details.</p>
    <ol className="flow-lanes">{model.lanes.map((lane,index)=>{
      const open=expanded.includes(lane.id),shown=open?lane.nodes:lane.nodes.slice(0,5);
      return <li key={lane.id} className="flow-lane"><Section title={<><span className="flow-lane__number" aria-hidden>{index+1}</span>{lane.label}</>}>
        {lane.notes?.map(note=><p className="flow-empty" key={note}>{note}</p>)}
        <ol className="flow-nodes">{shown.map(n=><li key={n.id}><Card className={`flow-node flow-node--${n.state}`}>
          <button type="button" data-flow-node={n.id} data-kind={n.kind} onClick={()=>onNode?onNode(n):setSelected(n.id)} aria-haspopup="dialog">
            <span className="flow-node__logo" aria-hidden>{n.logo?.kind==='toolkit'?<ToolkitLogo slug={n.logo.id} name={n.label} size={20}/>:n.logo?.kind==='bot'?(()=>{const b=bots.find(b=>b.id===n.logo?.id);return b?<BotAvatar shape={b.avatarShape} color={b.avatarColor} size={20}/>:<GitBranch size={20}/>;})():n.kind==='mcp'?<Server size={20}/>:<Circle size={20}/>}</span>
            <span className="flow-node__text"><strong>{n.label}</strong>{n.detail&&<span>{n.detail}</span>}
              <small className="flow-badge">{stateLabel[n.state]}{n.badge?` · ${n.badge}`:''}</small>
              {n.lastRun!=null&&<span>Last: {date(n.lastRun)}</span>}{n.nextRun!=null&&<span>Next: {date(n.nextRun)}</span>}
              {n.lastUsed!=null&&<span>Used: {date(n.lastUsed)}</span>}{n.lastError&&<span className="flow-error">{n.lastError}</span>}
            </span>
          </button></Card></li>)}</ol>
        {!lane.nodes.length&&<p className="flow-empty">{lane.emptyText}</p>}
        {lane.more>0&&<p className="flow-empty flow-more-count">{lane.more} more not shown.</p>}
        {lane.nodes.length>5&&<button type="button" className="flow-more" aria-expanded={open} onClick={()=>setExpanded(current=>open?current.filter(id=>id!==lane.id):[...current,lane.id])}>{open?'Show fewer':`Show ${lane.nodes.length-5} more`}</button>}
      </Section>{index<model.lanes.length-1&&<span className="flow-arrow" aria-hidden><ArrowDown size={18}/></span>}</li>;
    })}</ol>
    <div className="flow-return"><Row leading={<CornerDownLeft size={18} aria-hidden/>} title={model.loopBack.label}/></div>
    {node&&<Modal className="flow-sheet" label={node.label} onClose={()=>setSelected(null)}><div className="flow-node-details">
      <h2>{node.label}</h2><p>{stateLabel[node.state]}{node.lastStatus?` · ${node.lastStatus}`:''}</p>{node.detail&&<p>{node.detail}</p>}
      <dl>{[['Last run',date(node.lastRun)],['Next run',node.nextRun==null?'Not scheduled':date(node.nextRun)],['Last error',node.lastError??'None recorded'],
        ...(node.lastWrite!=null?[['Last memory write',date(node.lastWrite)]]:[]),...(node.lastUsed!=null?[['Last used',date(node.lastUsed)]]:[]),...(node.lastEvent!=null?[['Last event',date(node.lastEvent)]]:[]),
        ...(node.lastIngest!=null?[['Last ingest',date(node.lastIngest)]]:[]),...(node.facts??[]).map(f=>[f.label,f.value])].map(([label,value],i)=><div key={i}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      <button type="button" className="cfg-btn cfg-btn--primary" onClick={()=>{setSelected(null);openFlowNode(model.botId,node);}}>Open related settings or activity</button>
    </div></Modal>}
  </section>;
}

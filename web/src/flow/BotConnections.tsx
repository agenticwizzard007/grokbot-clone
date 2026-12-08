import { useFlow } from './useFlow';
import { openFlowNode } from './api';

/** The server's usage derivation is shared with Flow. Account availability is not bot usage. */
export function BotConnections({botId}:{botId:string}) {
  const {model,loading,error,reload}=useFlow(botId);
  const lane=model?.lanes.find(l=>l.id==='inputs'), apps=lane?.nodes.filter(n=>n.kind==='app'||n.kind==='mcp')??[];
  return <section className="agent-config__section" aria-label="Apps this bot uses"><h2>Apps this bot uses</h2>
    {loading?<p>Loading app usage...</p>:error?<p role="alert">{error} <button type="button" onClick={reload}>Retry</button></p>:!apps.length?<p>No connected apps used yet.</p>:<ul>{apps.map(app=><li key={app.id}>
      <button type="button" onClick={()=>openFlowNode(botId,app)}>{app.label}</button> · {app.detail}
      {app.lastUsed!=null&&<span> · Last used {new Date(app.lastUsed).toLocaleString()}</span>}
    </li>)}</ul>}
    {!loading&&!error&&!!lane?.more&&<p>{lane.more} more connections not shown. Open the Flow tab for details.</p>}
  </section>;
}

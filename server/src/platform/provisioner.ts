import type {PoolClient} from 'pg';
import { InfrastructureMeter } from './meter-infrastructure.js';
import { pruneTenantMeter } from './meter.js';
import { tenantMeteringEnabled } from '../runtime/meter-contract.js';
import { tenantWorkerLog } from './tenant-logs.js';
import { Directory } from './directory.js';
import { FlyTenants } from './fly-tenants.js';
import { DockerTenants } from './docker-tenants.js';
import { TenantEnvelopes } from './envelopes.js';
import { pinnedImage } from '../runtime/container-policy.js';
import { BackupCatalog } from './backups.js';
import { S3BackupStorage } from './backup-storage.js';
import {LifecycleWorker} from './lifecycle-worker.js';
import {EnvironmentWorker} from './environment-operations.js';
import {tenantDriver} from './release-policy.js';
import {provisionerMode,qualificationScope,type LifecycleScope} from './qualification.js';
import {pruneSignupMetadata} from './signup.js';
import {pruneSessionMetadata} from './tenant-sessions.js';
import {startOperationsMetrics,OperationsActivity} from './operations-metrics.js';
import {pruneHostUsage} from './host-usage.js';
import {usageCollectionEnabled} from '../runtime/host-usage.js';
export {infrastructureGates} from './release-policy.js';
export function createTenantDriver() {
  return tenantDriver()==='docker' ? new DockerTenants() : new FlyTenants();
}
export async function startProvisioner() {
  usageCollectionEnabled(process.env.TENANT_USAGE_COLLECTION);
  const metering=tenantMeteringEnabled();
  const image=pinnedImage(process.env.TENANT_HOST_IMAGE??'');
  // Decide the start mode before constructing provider clients. Without full exact-image
  // qualification or an active bounded bootstrap for this image, this throws as before.
  const directory=new Directory();
  const mode=await provisionerMode(directory.pool,image).catch(async error=>{await directory.pool.end();throw error;});
  const fly=createTenantDriver(),envelopes=new TenantEnvelopes(directory);
  const backups=new BackupCatalog(directory,new S3BackupStorage());
  const concurrency=Number(process.env.PROVISIONER_CONCURRENCY??8);
  if(!Number.isSafeInteger(concurrency)||concurrency<1||concurrency>64)throw new Error('Invalid provisioner worker count.');
  console.log(JSON.stringify(mode.mode==='qualification'
    ?{event:'provisioner_mode',mode:'qualification',image,bootstrap:mode.bootstrap,expiresAt:mode.expiresAt,approvedBy:mode.approvedBy,decision:mode.decision,
      note:'Image is not fully qualified. Only internal qualification tenant jobs run; customer jobs stay queued until all five gates are approved.'}
    :{event:'provisioner_mode',mode:mode.mode,image}));
  // In qualification mode the scope is re-read in every claim transaction, so approving
  // the last gate switches to ordinary provisioning without a restart, and disabling or
  // expiry of the bootstrap narrows work to qualification tenant deletion only.
  let lastScope:LifecycleScope|undefined;
  const scope=mode.mode==='qualification'?async(client:Pick<PoolClient,'query'>)=>{
    const current=await qualificationScope(client,image);
    if(current!==lastScope){lastScope=current;console.log(JSON.stringify({event:'provisioner_scope',image,scope:current}));}
    return current;
  }:undefined;
  const worker=new LifecycleWorker(directory,{fly,envelopes,backups,image,metering,region:process.env.TENANT_REGION??'',scope});
  const environments=new EnvironmentWorker(directory,fly);
  // Restore/update operations belong to customer recovery paths; they wait for full qualification.
  const environmentsAllowed=async()=>!scope||await scope(directory.pool)==='all';
  const meters=metering?new InfrastructureMeter(directory,fly):undefined;
  const running=new Set<Promise<unknown>>();let closing=false;
  let tickFailures=0,retentionFailures=0,retentionLastSuccess=0;
  const activity=new OperationsActivity();
  const metrics=await startOperationsMetrics(directory,'provisioner',{state:()=>({
    ready:!closing,tickFailures,retentionFailures,retentionLastSuccess,oldestTickSeconds:activity.oldestSeconds(),
  })}).catch(async error=>{await directory.pool.end();throw error;});
  const interval=setInterval(()=>{
    if(closing)return;
    for(let slot=running.size;slot<concurrency;slot++){
      const task=activity.run(()=>tenantWorkerLog('lifecycle',()=>worker.tick()).then(async result=>result==='idle'&&await environmentsAllowed()?tenantWorkerLog('environment',()=>environments.tick()):result)).catch(()=>{tickFailures++;}).finally(()=>running.delete(task));running.add(task);
    }
  },1000);
  let meteringTask:Promise<unknown>|undefined;
  const meterTimer=meters?setInterval(()=>{
    if(closing||meteringTask)return;
    meteringTask=meters.tick().catch(()=>{tickFailures++;}).finally(()=>{meteringTask=undefined;});
  },1000):undefined;
  let pruning:Promise<unknown>|undefined;
  const retention=setInterval(()=>{if(pruning||closing)return;pruning=Promise.allSettled([backups.prune(),environments.pruneRetiredVolumes(),pruneSignupMetadata(directory),pruneSessionMetadata(directory),pruneHostUsage(directory),pruneTenantMeter(directory)])
    .then(results=>{const failures=results.filter(result=>result.status==='rejected').length;retentionFailures+=failures;if(!failures)retentionLastSuccess=Date.now()/1000;})
    .finally(()=>{pruning=undefined;});},60000);
  return {close:async()=>{closing=true;clearInterval(interval);clearInterval(retention);clearInterval(meterTimer);await Promise.allSettled([...running,...(meteringTask?[meteringTask]:[]),...(pruning?[pruning]:[]),...(metrics?[metrics.close()]:[])]);},directory};
}

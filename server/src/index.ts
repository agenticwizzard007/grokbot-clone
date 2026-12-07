import { installShutdown } from './lifecycle/shutdown.js';
installShutdown();
import { deploymentRole, validateDeployment } from './deployment.js';
validateDeployment();
switch (deploymentRole) {
  case 'standalone':
  case 'tenant': await import('./tenant-app.js'); break;
  case 'platform': await (await import('./platform/server.js')).startPlatform(); break;
  case 'composio-gateway': await (await import('./platform/composio-gateway.js')).startComposioGateway(); break;
  case 'provisioner': await (await import('./platform/provisioner.js')).startProvisioner(); break;
}
if (deploymentRole === 'standalone' || deploymentRole === 'tenant') (await import('./handoffs/reconcile.js')).recoverHandoffs();
// PAR-35: log why this process started. Extra servers sharing a database (SWARM_NO_SCHEDULER=1) leave the heartbeat alone.
if ((deploymentRole === 'standalone' || deploymentRole === 'tenant') && process.env.SWARM_NO_SCHEDULER !== '1') (await import('./lib/boot-reason.js')).recordBoot();

// Local operator socket reads this serving process, never a second DB-only process.
if (deploymentRole === 'standalone' || deploymentRole === 'tenant') await (await import('./ops/activation-server.js')).startActivationOperator();

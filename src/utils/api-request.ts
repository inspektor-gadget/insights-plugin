import type { IGDeploymentStatus } from '@inspektor-gadget/ig-desktop/frontend';
import { checkIGDeployment } from '../deploy/ig-deploy';
import { type IGTarget, requestTarget } from './shared-connection';

export async function checkDeploymentStatus(target: IGTarget): Promise<IGDeploymentStatus> {
  if (import.meta.env.VITE_TRANSPORT === 'wasm') {
    return checkIGDeployment(target.cluster, target.namespace);
  }
  return requestTarget(target, { cmd: 'checkIGDeployment' });
}

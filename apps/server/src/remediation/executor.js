import { setTimeout as sleep } from 'node:timers/promises';
import { ACTIONS, PlanError } from './catalog.js';
import { previousRevision, rolloutDone } from './deployment.js';

export { PlanError };

const ROLLOUT_TIMEOUT_MS = 4 * 60_000;

/**
 * Plans and runs catalog actions against the monitored namespace. Planning only reads (with
 * OpsPilot's reader credentials); running patches the Deployment as the opspilot-executor
 * service account and nothing else.
 */
export function createExecutor({ reader, executor, namespace }) {
  // What every action in the catalog works with
  const cluster = {
    namespace,
    executor,

    async deployment(service) {
      const deployment = await reader.apps.readNamespacedDeployment({ name: service, namespace }).catch(() => null);
      if (!deployment) throw new PlanError(`there is no deployment called ${service}`);
      return deployment;
    },

    async previousOf(deployment) {
      const replicaSets = await reader.apps.listNamespacedReplicaSet({
        namespace,
        labelSelector: `app.kubernetes.io/name=${deployment.metadata.name}`,
      });
      return previousRevision(deployment, replicaSets.items);
    },
  };

  // Works out what an action would do right now. The plan is shown to the approver, and
  // checked again just before running, in case the Deployment changed in between.
  function plan({ type, params }) {
    return ACTIONS[type].plan(params, cluster);
  }

  // Applies an approved action. `cause` ends up in the rollout history, so `kubectl rollout
  // history` shows why this revision exists.
  function run({ type, params }, { cause }) {
    return ACTIONS[type].run(params, cluster, { cause });
  }

  async function waitForRollout(service, { onProgress } = {}) {
    const deadline = Date.now() + ROLLOUT_TIMEOUT_MS;
    for (;;) {
      const deployment = await executor.apps.readNamespacedDeployment({ name: service, namespace });
      if (rolloutDone(deployment)) return;

      const progressing = deployment.status?.conditions?.find((condition) => condition.type === 'Progressing');
      if (progressing?.reason === 'ProgressDeadlineExceeded')
        throw new Error(`the rollout stalled: ${progressing.message}`);
      if (Date.now() > deadline) throw new Error('the rollout did not finish within 4 minutes');

      await onProgress?.({
        updated: deployment.status?.updatedReplicas ?? 0,
        available: deployment.status?.availableReplicas ?? 0,
        wanted: deployment.spec?.replicas ?? 1,
      });
      await sleep(2000);
    }
  }

  async function replicasOf(service) {
    return (await cluster.deployment(service)).spec.replicas ?? 1;
  }

  return { enabled: Boolean(executor), plan, run, waitForRollout, replicasOf };
}

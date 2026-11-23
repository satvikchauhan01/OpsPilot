import { z } from 'zod';
import { PatchStrategy, setHeaderOptions } from '@kubernetes/client-node';
import { revisionOf, templateToRestore, versionOf } from './deployment.js';

export const MAX_REPLICAS = 6;

// The action can't be carried out on the cluster as it is right now (the API answers 422).
export class PlanError extends Error {}

const serviceName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'service must be a Deployment name like checkout');

/*
 * The only things OpsPilot can do to the cluster. A proposal from the model or from a person
 * that isn't one of these, with valid parameters, is refused before anything runs.
 *
 * Every action is one object:
 *   schema                            its parameters, nothing more allowed
 *   label, doneLabel                  "Roll back checkout …", "Rolled back checkout …"
 *   suggestion                        the investigator's name for it (findings.js)
 *   paramsFor(hypothesis, context)    its parameters for a root cause, or null if it wouldn't help
 *   plan(params, cluster)             what it would do right now, only reading the cluster
 *   run(params, cluster, { cause })   does it; `cause` lands in the rollout history
 *
 * `cluster` comes from the executor (executor.js): `deployment(service)`, `previousOf(deployment)`,
 * the executor's own client, and the namespace.
 */

const rollback = {
  label: 'Roll back',
  doneLabel: 'Rolled back',
  suggestion: 'rollback',
  schema: z.object({ service: serviceName }).strict(),
  paramsFor: (hypothesis) => ({ service: hypothesis.service }),

  async plan({ service }, cluster) {
    const deployment = await cluster.deployment(service);
    const target = await cluster.previousOf(deployment);
    if (!target) throw new PlanError(`${service} has no earlier revision to roll back to`);
    const from = { revision: revisionOf(deployment), version: versionOf(deployment.spec.template) };
    const to = { revision: revisionOf(target), version: versionOf(target.spec.template) };
    return {
      service,
      from,
      to,
      replicas: deployment.spec.replicas ?? 1,
      summary: `${service} ${from.version} → ${to.version} (revision ${from.revision} → ${to.revision})`,
    };
  },

  async run({ service }, cluster, { cause }) {
    const target = await cluster.previousOf(await cluster.deployment(service));
    if (!target) throw new Error(`${service} has no earlier revision to roll back to`);
    await cluster.executor.apps.patchNamespacedDeployment(
      {
        name: service,
        namespace: cluster.namespace,
        body: [
          { op: 'replace', path: '/spec/template', value: templateToRestore(target) },
          { op: 'add', path: '/metadata/annotations/kubernetes.io~1change-cause', value: cause },
        ],
      },
      setHeaderOptions('Content-Type', PatchStrategy.JsonPatch),
    );
  },
};

const restart = {
  label: 'Restart',
  doneLabel: 'Restarted',
  suggestion: 'restart',
  schema: z.object({ service: serviceName }).strict(),
  paramsFor: (hypothesis) => ({ service: hypothesis.service }),

  async plan({ service }, cluster) {
    const deployment = await cluster.deployment(service);
    const replicas = deployment.spec.replicas ?? 1;
    const version = versionOf(deployment.spec.template);
    return { service, version, replicas, summary: `${service} (${replicas} pods, ${version})` };
  },

  async run({ service }, cluster, { cause }) {
    await cluster.executor.apps.patchNamespacedDeployment(
      {
        name: service,
        namespace: cluster.namespace,
        body: {
          metadata: { annotations: { 'kubernetes.io/change-cause': cause } },
          spec: {
            template: {
              metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': new Date().toISOString() } },
            },
          },
        },
      },
      setHeaderOptions('Content-Type', PatchStrategy.StrategicMergePatch),
    );
  },
};

const scale = {
  label: 'Scale',
  doneLabel: 'Scaled',
  suggestion: 'scale_up',
  schema: z
    .object({
      service: serviceName,
      replicas: z
        .number()
        .int()
        .min(1, 'scale to at least 1 replica')
        .max(MAX_REPLICAS, `scale to ${MAX_REPLICAS} replicas at most`),
    })
    .strict(),

  // The model's own number when it sized a scale-up, otherwise twice as many, capped. Null
  // when that wouldn't add a replica.
  paramsFor(hypothesis, { currentReplicas }) {
    const suggested = hypothesis.suggestedAction === 'scale_up' ? hypothesis.replicas : undefined;
    const replicas = suggested > currentReplicas ? suggested : Math.min(MAX_REPLICAS, currentReplicas * 2);
    if (!(replicas > currentReplicas)) return null;
    return { service: hypothesis.service, replicas: Math.min(MAX_REPLICAS, replicas) };
  },

  async plan({ service, replicas }, cluster) {
    const current = (await cluster.deployment(service)).spec.replicas ?? 1;
    if (replicas === current) throw new PlanError(`${service} already runs ${current} replicas`);
    return {
      service,
      from: { replicas: current },
      to: { replicas },
      summary: `${service} ${current} → ${replicas} replicas`,
    };
  },

  async run({ service, replicas }, cluster) {
    await cluster.executor.apps.patchNamespacedDeploymentScale(
      { name: service, namespace: cluster.namespace, body: { spec: { replicas } } },
      setHeaderOptions('Content-Type', PatchStrategy.MergePatch),
    );
  },
};

export const ACTIONS = { rollback, restart, scale };
export const ACTION_TYPES = Object.keys(ACTIONS);

const actionSchema = z.discriminatedUnion(
  'type',
  Object.entries(ACTIONS).map(([type, action]) => z.object({ type: z.literal(type), params: action.schema })),
);

// { ok: true, action: { type, params } } or { ok: false, error } with a readable reason.
export function parseAction(input) {
  const parsed = actionSchema.safeParse(input);
  if (parsed.success) return { ok: true, action: parsed.data };
  return { ok: false, error: parsed.error.issues.map((issue) => issue.message).join('; ') };
}

// "Roll back checkout 1.4.2 → 1.4.1 (revision 38 → 37)"
export function describeAction({ type, plan }) {
  return `${ACTIONS[type].label} ${plan.summary}`;
}

// "Rolled back checkout 1.4.2 → 1.4.1 (revision 38 → 37)"
export function describeDone({ type, plan }) {
  return `${ACTIONS[type].doneLabel} ${plan.summary}`;
}

import { imageVersion } from '../changes/diff.js';

// Reading Deployments and their ReplicaSets the way the actions in catalog.js need them.

export function revisionOf(object) {
  return Number(object?.metadata?.annotations?.['deployment.kubernetes.io/revision']) || 0;
}

export function versionOf(template) {
  const image = template?.spec?.containers?.[0]?.image;
  return image ? imageVersion(image) : 'unknown';
}

// The ReplicaSet holding the revision before the one the Deployment runs now, or null when
// there is nothing to go back to.
export function previousRevision(deployment, replicaSets) {
  const current = revisionOf(deployment);
  return (
    replicaSets
      .filter((rs) => rs.metadata?.ownerReferences?.some((owner) => owner.uid === deployment.metadata.uid))
      .filter((rs) => revisionOf(rs) > 0 && revisionOf(rs) < current)
      .sort((a, b) => revisionOf(b) - revisionOf(a))[0] ?? null
  );
}

// An old ReplicaSet's pod template, ready to put back on its Deployment. The pod-template-hash
// label belongs to the ReplicaSet and is added again by Kubernetes, the way kubectl rollout
// undo does it.
export function templateToRestore(replicaSet) {
  const template = structuredClone(replicaSet.spec.template);
  if (template.metadata?.labels) delete template.metadata.labels['pod-template-hash'];
  return template;
}

// Whether a Deployment has finished rolling out: the controller has seen the latest spec, and
// every replica is updated, available, and no old pod is left.
export function rolloutDone(deployment) {
  const wanted = deployment.spec?.replicas ?? 1;
  const status = deployment.status ?? {};
  return (
    (status.observedGeneration ?? 0) >= (deployment.metadata?.generation ?? 0) &&
    (status.updatedReplicas ?? 0) === wanted &&
    (status.replicas ?? 0) === wanted &&
    (status.availableReplicas ?? 0) === wanted
  );
}

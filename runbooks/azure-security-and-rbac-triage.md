---
owner: Platform security team
services: [gateway, checkout, inventory, payments]
alerts: [UnexpectedContainerRestartSpike, FrequentRestarts]
causes: [unauthorized_access, config_change]
actions:
  rollback: Restore last known good config
---

# Unexpected restarts, RBAC and Azure security triage

Rapid container restarts or Azure security alerts can indicate either a misconfigured deployment or unauthorized runtime tampering inside the cluster.

## Check Kubernetes events and RBAC boundaries

Inspect recent pod termination reasons, Kubernetes warnings, and recent Deployment revisions. Verify that `opspilot-executor` remains scoped only to Deployment patches in `shop`.

```sh
kubectl -n opspilot auth can-i --list --as=system:serviceaccount:opspilot:opspilot-executor
```

Run `/api/audit/verify` to confirm no OpsPilot audit records were altered, and verify the latest archive in Azure Blob Storage (`audit-archives`).

## Inspect Azure host and Key Vault audit logs

Check Azure Monitor alerts and Log Analytics for unexpected SSH logins, Key Vault secret fetches, or VM CPU spikes from unknown processes.

Confirm the VM Managed Identity only holds `Key Vault Secrets User`, `Storage Blob Data Contributor`, and `AcrPull` role assignments.

## Restore last known good config

If restarts started immediately after a bad image or config change, roll back to the previous ReplicaSet revision.

Confirm pods stabilize with zero new restarts over three minutes, and document any missing alert signals in `docs/DETECTION_GAPS.md`.

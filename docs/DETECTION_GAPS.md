# Detection Gaps, Threat Hunting & Security Playbooks

This document tracks security and infrastructure detection gaps identified in OpsPilot, the hunting hypotheses tested against Prometheus, Loki, and Azure Log Analytics, and the controls added to close them.

## Detection Gap Matrix

| Gap Identified | Risk / Exposure | Hypothesis Tested | Control & Playbook Added | Measurable KPI / Outcome |
| :--- | :--- | :--- | :--- | :--- |
| **No alerting on auth failures (`401`/`403`) or path probing (`404`)** | Credential stuffing, token replay, or automated scanner enumeration could run without opening an incident. | Spikes in `401`/`403` and `404` on `gateway`/`shop` services separate malicious probing from normal client traffic. | Added `AuthBruteForceSpike` & `SuspiciousTrafficProbe` in `alerts.yml`; added `runbooks/auth-brute-force.md` & `runbooks/suspicious-traffic-probe.md`; added `auth_abuse` cause type. | 100% alert-to-playbook coverage verified by `scripts/hunt_and_audit.py`. |
| **Workload pods could reach cloud IMDS (`169.254.169.254`)** | An SSRF vulnerability in a `shop` or `loadgen` container could request VM Managed Identity tokens. | Only `opspilot-server` requires Azure IMDS access; isolating `shop`/`loadgen` egress blocks lateral token theft. | Added namespace-scoped Kubernetes `NetworkPolicy` manifests (`deploy/k8s/base/network-policies.yaml`) blocking IMDS from `shop`, `loadgen`, and `observability`. | Zero non-control-plane pods permitted to reach `169.254.169.254/32` or external internet. |
| **Audit logs & postmortems lived only in MongoDB Atlas** | Local/DB tampering or VM loss could erase incident evidence. | Exporting SHA-256 hash-chained audit logs and finalized postmortems to a separate Azure Storage boundary preserves tamper evidence. | Added `apps/server/src/azure/blob.js`, `POST /api/audit/archive`, and automated postmortem archival on `finalize()`. | Audit integrity verifiable via `/api/audit/verify` + versioned out-of-band `audit-archives` blobs. |
| **Secrets & Azure host/control-plane telemetry outside cluster visibility** | VM SSH brute-force, Key Vault reads, or VM saturation wouldn't enter OpsPilot's incident timeline. | Routing Azure Monitor alerts into OpsPilot creates one unified timeline across Azure infrastructure and Kubernetes workloads. | Provisioned Key Vault + Diagnostic Settings -> Log Analytics + Azure Monitor Action Group in `infra/azure/main.bicep`; added `POST /api/webhooks/azure-monitor`. | Unified MTTD/MTTR KPIs tracked via `/api/insights` and `scripts/hunt_and_audit.py`. |

## Threat-Hunting Queries (KQL, PromQL, LogQL)

### 1. Azure Key Vault Secret Access Anomalies (KQL)
```kusto
AzureDiagnostics
| where TimeGenerated > ago(24h)
| where ResourceProvider == "MICROSOFT.KEYVAULT" and OperationName has "Secret"
| summarize Attempts = count(), DistinctIPs = dcount(CallerIPAddress) by OperationName, ResultSignature, CallerIPAddress
| order by Attempts desc
```

### 2. VM SSH Brute-Force Attempts (KQL)
```kusto
Syslog
| where TimeGenerated > ago(24h)
| where Facility == "authpriv" and SyslogMessage has_any ("Failed password", "Invalid user")
| summarize Failures = count() by Computer, bin(TimeGenerated, 15m)
| order by TimeGenerated desc
```

### 3. Application 401/403 Brute-Force & 404 Probing (PromQL)
```promql
sum by (service, route, status_code) (rate(http_requests_total{namespace="shop", status_code=~"401|403|404"}[5m]))
```

## Automated Hunting & Posture Verification

* **Cluster & Playbook Audit (Python):** `python scripts/hunt_and_audit.py --dry-run` (or live with `--opspilot-url`, `--prometheus-url`, `--loki-url`)
* **Azure Posture & KQL Hunts (PowerShell):** `.\scripts\azure-ops.ps1 -Action AuditPosture -ResourceGroup rg-opspilot` and `-Action HuntKql -WorkspaceId <id>`

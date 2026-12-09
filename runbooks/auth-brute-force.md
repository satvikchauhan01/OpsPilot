---
owner: Security operations team
services: [gateway, checkout, payments, inventory]
alerts: [AuthBruteForceSpike]
causes: [auth_abuse, unauthorized_access]
actions:
  restart: Isolate and verify service state
---

# Auth brute force and access abuse

A sudden jump in 401 and 403 responses usually means credential stuffing, token replay, or a client probing protected endpoints without valid credentials.

## Confirm whether traffic is malicious or misconfigured

Check whether the 401 and 403 failures target specific routes or come immediately after a config or token-secret change.

```promql
sum by (service, route, status_code) (rate(http_requests_total{namespace="shop", status_code=~"401|403"}[5m]))
```

Query Loki for client patterns, repeated failed tokens, and correlation with recent deployments or config updates before concluding a breach.

```logql
{namespace="shop"} |= "401" or "403"
```

## Correlate with Azure Monitor and Key Vault telemetry

If the spike coincides with Azure alerts on the host or Key Vault, run a KQL hunt in the Azure Log Analytics Workspace to check for concurrent SSH failures or unexpected secret reads.

```kusto
AzureDiagnostics
| where ResourceProvider == "MICROSOFT.KEYVAULT" and OperationName == "SecretGet"
| summarize Count = count() by CallerIPAddress, identity_claim_oid_g, ResultSignature
```

## Contain the source and close detection gaps

Block offending source CIDRs in the Azure NSG (`opspilot-nsg`) and confirm Kubernetes NetworkPolicies isolate the `shop` namespace from `opspilot` and IMDS (`169.254.169.254`).

If failed auth came from a leaked secret or stale JWKS config rather than an external attacker, rotate the secret in Azure Key Vault and run a rolling restart so pods pick up clean state.

## Isolate and verify service state

Approve a rolling restart only if a service's auth cache or secret mount is stale after rotation. Verify that 401/403 ratios drop below baseline within three minutes and verify the audit log chain at `/api/audit/verify`.

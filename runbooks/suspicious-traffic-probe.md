---
owner: Security operations team
services: [gateway, checkout]
alerts: [SuspiciousTrafficProbe]
causes: [auth_abuse, traffic_surge]
actions:
  scale: Scale gateway during probe load
---

# Suspicious 404 scanning and route probing

Automated scanners generate rapid bursts of 404 responses while enumerating hidden admin paths, APIs, or leaked files. Left unchecked, high-volume probing degrades legitimate traffic.

## Separate scanners from broken client releases

Compare 404 rates across routes and versions. A broken frontend release usually hits one route repeatedly, while vulnerability scanners hit many non-existent paths in rapid succession.

```promql
topk(10, sum by (route, version) (rate(http_requests_total{namespace="shop", status_code="404"}[5m])))
```

Check `list_changes` to rule out a recent `bad_deploy` or `config_change` on the gateway before treating the spike as hostile scanning.

## Inspect Azure NSG and ingress telemetry

Check Traefik ingress logs in Loki and Azure Log Analytics for concentrated source IPs, user agents, and denied connections at the VNet Network Security Group.

Confirm that `DenyExternalClusterAndMonitoringPorts` in `opspilot-nsg` continues to drop direct internet probes against ports 3000, 3100, 6443, and 9090.

## Scale gateway during probe load

If scanning traffic causes legitimate request queueing or latency on `gateway`, approve **Scale** to absorb load while applying edge rate limits or NSG IP blocks.

Confirm that 404 rates return to baseline, gateway p95 latency stays under 1 second, and no internal routes were exposed.

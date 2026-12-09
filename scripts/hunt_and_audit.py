#!/usr/bin/env python3
"""
OpsPilot Threat-Hunting, Detection-Gap & KPI Verification Script.

Uses Python standard library only so it runs cleanly in CI, on Azure VMs,
or on local developer machines without extra package installs.

Examples:
  python scripts/hunt_and_audit.py --dry-run
  python scripts/hunt_and_audit.py --prometheus-url http://localhost:19090 --loki-url http://localhost:13100
  python scripts/hunt_and_audit.py --opspilot-url https://opspilot-main.duckdns.org --session-cookie "<cookie>" --out report.json
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_ALERTS_FILE = ROOT / "deploy" / "k8s" / "base" / "observability" / "prometheus" / "alerts.yml"
DEFAULT_RUNBOOKS_DIR = ROOT / "runbooks"


def parse_alerts_yaml(path: Path) -> list[dict]:
    """Extract alert rule names, groups, and severities from alerts.yml using stdlib."""
    if not path.exists():
        return []
    alerts: list[dict] = []
    current_group = "default"
    current_alert: dict | None = None
    in_labels = False

    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.rstrip()
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        group_match = re.match(r"^\s*-\s*name:\s*(.+)$", line)
        if group_match:
            current_group = group_match.group(1).strip().strip("\"'")
            in_labels = False
            continue
        alert_match = re.match(r"^\s*-\s*alert:\s*(.+)$", line)
        if alert_match:
            if current_alert:
                alerts.append(current_alert)
            current_alert = {
                "name": alert_match.group(1).strip().strip("\"'"),
                "group": current_group,
                "severity": "unknown",
            }
            in_labels = False
            continue
        if current_alert is None:
            continue
        if re.match(r"^\s+labels:\s*$", line):
            in_labels = True
            continue
        if re.match(r"^\s+(expr|annotations|for):\s*", line):
            in_labels = False
            continue
        if in_labels:
            sev_match = re.match(r"^\s+severity:\s*(.+)$", line)
            if sev_match:
                current_alert["severity"] = sev_match.group(1).strip().strip("\"'")

    if current_alert:
        alerts.append(current_alert)
    return alerts


def parse_runbook_frontmatter(path: Path) -> dict:
    """Parse YAML-subset frontmatter from a Markdown runbook."""
    text = path.read_text(encoding="utf-8").replace("\r\n", "\n")
    match = re.match(r"^---\n(.*?)\n---\n", text, flags=re.DOTALL)
    meta = {"slug": path.stem, "alerts": [], "causes": [], "services": [], "owner": ""}
    if not match:
        return meta

    for line in match.group(1).splitlines():
        stripped = line.strip()
        if stripped.startswith("owner:"):
            meta["owner"] = stripped.split(":", 1)[1].strip().strip("\"'")
        for key in ("alerts", "causes", "services"):
            inline = re.match(rf"^{key}:\s*\[(.*)\]\s*$", stripped)
            if inline:
                items = [x.strip().strip("\"'") for x in inline.group(1).split(",") if x.strip()]
                meta[key] = items
    return meta


def analyze_detection_coverage(alerts_file: Path, runbooks_dir: Path) -> dict:
    """Compare configured Prometheus alerts against indexed response playbooks."""
    alerts = parse_alerts_yaml(alerts_file)
    runbooks = [parse_runbook_frontmatter(p) for p in sorted(runbooks_dir.glob("*.md"))]

    covered_alerts: dict[str, list[str]] = {}
    for rb in runbooks:
        for alert in rb["alerts"]:
            covered_alerts.setdefault(alert, []).append(rb["slug"])

    uncovered = [a["name"] for a in alerts if a["name"] not in covered_alerts]
    security_alerts = [a["name"] for a in alerts if "security" in a["group"].lower()]
    coverage_pct = round((len(alerts) - len(uncovered)) / len(alerts) * 100, 1) if alerts else 0.0

    return {
        "total_alert_rules": len(alerts),
        "security_alert_rules": security_alerts,
        "total_runbooks": len(runbooks),
        "covered_alert_count": len(alerts) - len(uncovered),
        "playbook_coverage_pct": coverage_pct,
        "uncovered_alerts": uncovered,
        "alert_to_runbooks": covered_alerts,
    }


def http_json(url: str, headers: dict[str, str] | None = None, timeout: float = 8.0) -> tuple[int, dict | list | None, str | None]:
    req = urllib.request.Request(url, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(body), None
    except urllib.error.HTTPError as exc:
        return exc.code, None, f"HTTP {exc.code}: {exc.reason}"
    except Exception as exc:
        return 0, None, str(exc)


def hunt_prometheus(prom_url: str) -> dict:
    """Run proactive PromQL threat-hunting queries for unalerted security signals."""
    queries = {
        "auth_401_403_rps": 'sum by (service, route, status_code) (rate(http_requests_total{namespace="shop", status_code=~"401|403"}[5m]))',
        "probe_404_rps": 'sum by (service, route) (rate(http_requests_total{namespace="shop", status_code="404"}[5m]))',
        "server_5xx_rps": 'sum by (service) (rate(http_requests_total{namespace="shop", status_code=~"5.."}[5m]))',
        "restarts_15m": 'sum by (container) (increase(kube_pod_container_status_restarts_total{namespace="shop"}[15m]))',
    }
    results: dict[str, dict] = {}
    base = prom_url.rstrip("/")
    for name, expr in queries.items():
        qs = urllib.parse.urlencode({"query": expr})
        status, payload, err = http_json(f"{base}/api/v1/query?{qs}")
        if err or not isinstance(payload, dict) or payload.get("status") != "success":
            results[name] = {"ok": False, "error": err or "invalid Prometheus response", "findings": []}
            continue
        series = payload.get("data", {}).get("result", [])
        nonzero = []
        for item in series:
            val = float(item.get("value", [0, 0])[1])
            if val > 0:
                nonzero.append({"labels": item.get("metric", {}), "value": round(val, 4)})
        results[name] = {"ok": True, "status": status, "findings": nonzero}
    return results


def hunt_loki(loki_url: str) -> dict:
    """Query Loki for recent 401/403/unauthorized/error log patterns."""
    base = loki_url.rstrip("/")
    expr = '{namespace="shop"} |~ "(?i)(401|403|unauthorized|forbidden|token|invalid)"'
    qs = urllib.parse.urlencode({"query": expr, "limit": "25"})
    status, payload, err = http_json(f"{base}/loki/api/v1/query_range?{qs}")
    if err or not isinstance(payload, dict) or payload.get("status") != "success":
        return {"ok": False, "error": err or "invalid Loki response", "matches": 0}
    streams = payload.get("data", {}).get("result", [])
    matches = sum(len(s.get("values", [])) for s in streams)
    return {"ok": True, "status": status, "matches": matches}


def check_opspilot(opspilot_url: str, session_cookie: str | None) -> dict:
    """Verify SHA-256 audit log chain integrity and fetch KPIs from OpsPilot API."""
    base = opspilot_url.rstrip("/")
    headers = {"Cookie": session_cookie} if session_cookie else {}
    _, health, health_err = http_json(f"{base}/api/health", headers=headers)
    _, audit, audit_err = http_json(f"{base}/api/audit/verify", headers=headers)
    _, insights, insights_err = http_json(f"{base}/api/insights", headers=headers)

    kpis = None
    if isinstance(insights, dict):
        timing = insights.get("timing", {})
        delivery = insights.get("delivery", {})
        kpis = {
            "total_incidents": insights.get("totals", {}).get("incidents"),
            "open_incidents": insights.get("totals", {}).get("open"),
            "median_to_root_cause_ms": timing.get("toRootCause", {}).get("median"),
            "median_to_fix_ms": timing.get("toFix", {}).get("median"),
            "median_to_resolve_ms": timing.get("toResolve", {}).get("median"),
            "change_failure_rate": delivery.get("changeFailureRate"),
        }

    return {
        "health": health if not health_err else {"error": health_err},
        "audit_chain": audit if not audit_err else {"error": audit_err},
        "kpis": kpis if not insights_err else {"error": insights_err},
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="OpsPilot Threat-Hunting & Detection-Gap Audit")
    parser.add_argument("--alerts-file", type=Path, default=DEFAULT_ALERTS_FILE)
    parser.add_argument("--runbooks-dir", type=Path, default=DEFAULT_RUNBOOKS_DIR)
    parser.add_argument("--opspilot-url", default="", help="OpsPilot base URL (e.g. http://localhost:4000)")
    parser.add_argument("--session-cookie", default="", help="Authenticated Cookie header value for OpsPilot API")
    parser.add_argument("--prometheus-url", default="", help="Prometheus base URL (e.g. http://localhost:19090)")
    parser.add_argument("--loki-url", default="", help="Loki base URL (e.g. http://localhost:13100)")
    parser.add_argument("--dry-run", action="store_true", help="Run offline static detection-gap & playbook audit only")
    parser.add_argument("--out", type=Path, default=None, help="Optional JSON report output file")
    args = parser.parse_args()

    coverage = analyze_detection_coverage(args.alerts_file, args.runbooks_dir)
    report: dict = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "mode": "dry-run" if args.dry_run or not (args.opspilot_url or args.prometheus_url or args.loki_url) else "live",
        "detectionCoverage": coverage,
    }

    if not args.dry_run:
        if args.prometheus_url:
            report["prometheusHunt"] = hunt_prometheus(args.prometheus_url)
        if args.loki_url:
            report["lokiHunt"] = hunt_loki(args.loki_url)
        if args.opspilot_url:
            report["opspilotApi"] = check_opspilot(args.opspilot_url, args.session_cookie or None)

    rendered = json.dumps(report, indent=2)
    print(rendered)
    if args.out:
        args.out.write_text(rendered + "\n", encoding="utf-8")

    # Fail non-zero if any Prometheus alert has no response playbook (detection/response gap)
    if coverage["uncovered_alerts"]:
        print(
            f"\n[GAP] Uncovered alert rules without response playbooks: {', '.join(coverage['uncovered_alerts'])}",
            file=sys.stderr,
        )
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

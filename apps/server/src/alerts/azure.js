import { createHash } from 'node:crypto';
import { z } from 'zod';

const timestamp = z.string().refine((value) => !Number.isNaN(Date.parse(value)), 'not a valid timestamp');

const essentialsSchema = z.object({
  alertId: z.string().min(1),
  alertRule: z.string().min(1),
  severity: z.string().default('Sev2'),
  monitorCondition: z.enum(['Fired', 'Resolved']),
  firedDateTime: timestamp,
  resolvedDateTime: timestamp.optional(),
  alertTargetIDs: z.array(z.string()).default([]),
  description: z.string().default(''),
  monitoringService: z.string().default('Azure Monitor'),
});

// Azure Monitor Common Alert Schema:
// https://learn.microsoft.com/azure/azure-monitor/alerts/alerts-common-schema
export const azureMonitorPayload = z.object({
  schemaId: z.literal('azureMonitorCommonAlertSchema'),
  data: z.object({
    essentials: essentialsSchema,
  }),
});

const SEVERITY_MAP = {
  Sev0: 'critical',
  Sev1: 'critical',
  Sev2: 'warning',
  Sev3: 'info',
  Sev4: 'info',
};

function targetService(targetIds) {
  const first = targetIds[0];
  if (!first) return 'azure-infra';
  const tail = first.split('/').filter(Boolean).at(-1) ?? 'azure-infra';
  const clean = tail.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  return clean || 'azure-infra';
}

// Translates an Azure Monitor webhook payload into the normalized alert array shape expected
// by incidents.ingest(), preserving alertId + firedDateTime so Resolved matches Fired.
export function azureToAlertmanagerPayload(payload) {
  const essentials = payload.data.essentials;
  const status = essentials.monitorCondition === 'Resolved' ? 'resolved' : 'firing';
  const service = targetService(essentials.alertTargetIDs);
  const fingerprint = `az-${createHash('sha256').update(essentials.alertId).digest('hex').slice(0, 16)}`;

  return {
    status,
    alerts: [
      {
        status,
        fingerprint,
        startsAt: essentials.firedDateTime,
        ...(status === 'resolved' ? { endsAt: essentials.resolvedDateTime ?? new Date().toISOString() } : {}),
        labels: {
          alertname: essentials.alertRule,
          service,
          severity: SEVERITY_MAP[essentials.severity] ?? 'warning',
          source: 'azure-monitor',
          monitoringService: essentials.monitoringService,
        },
        annotations: {
          summary: essentials.description || `${essentials.alertRule} (${essentials.monitoringService}) on ${service}`,
        },
      },
    ],
  };
}

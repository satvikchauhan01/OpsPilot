import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { azureMonitorPayload, azureToAlertmanagerPayload } from '../src/alerts/azure.js';
import { normalizeAlert } from '../src/alerts/normalize.js';
import { getManagedIdentityToken } from '../src/azure/auth.js';
import { createBlobArchiver } from '../src/azure/blob.js';
import { createKeyVaultClient } from '../src/azure/keyvault.js';

function commonAlert(overrides = {}) {
  return {
    schemaId: 'azureMonitorCommonAlertSchema',
    data: {
      essentials: {
        alertId:
          '/subscriptions/000/resourceGroups/rg-opspilot/providers/Microsoft.Insights/metricAlerts/opspilot-vm-cpu-high',
        alertRule: 'opspilot-vm-cpu-high',
        severity: 'Sev1',
        monitorCondition: 'Fired',
        firedDateTime: '2026-12-09T10:15:00Z',
        alertTargetIDs: [
          '/subscriptions/000/resourceGroups/rg-opspilot/providers/Microsoft.Compute/virtualMachines/opspilot-k3s-vm',
        ],
        description: 'CPU stayed above 85% for 5 minutes.',
        monitoringService: 'Platform',
        ...overrides,
      },
    },
  };
}

describe('Azure Monitor Common Alert Schema adapter', () => {
  it('normalizes Fired and Resolved payloads with matching fingerprint and startsAt', () => {
    const fired = azureToAlertmanagerPayload(azureMonitorPayload.parse(commonAlert()));
    const resolved = azureToAlertmanagerPayload(
      azureMonitorPayload.parse(
        commonAlert({ monitorCondition: 'Resolved', resolvedDateTime: '2026-12-09T10:25:00Z', severity: 'Sev3' }),
      ),
    );

    const a = normalizeAlert(fired.alerts[0]);
    const b = normalizeAlert(resolved.alerts[0]);

    assert.equal(a.name, 'opspilot-vm-cpu-high');
    assert.equal(a.service, 'opspilot-k3s-vm');
    assert.equal(a.severity, 'critical');
    assert.equal(a.status, 'firing');
    assert.equal(b.status, 'resolved');
    assert.equal(b.severity, 'info');
    assert.equal(a.fingerprint, b.fingerprint);
    assert.equal(a.startsAt.toISOString(), b.startsAt.toISOString());
    assert.equal(b.endsAt.toISOString(), '2026-12-09T10:25:00.000Z');
  });

  it('rejects non-Azure payloads', () => {
    assert.equal(azureMonitorPayload.safeParse({ schemaId: 'other', data: {} }).success, false);
  });
});

describe('Azure Managed Identity & Key Vault clients', () => {
  it('requests IMDS tokens with Metadata: true header', async () => {
    let seen = null;
    const token = await getManagedIdentityToken('https://vault.azure.net', {
      fetchImpl: async (url, init) => {
        seen = { url, init };
        return new Response(JSON.stringify({ access_token: 'imds-token-123' }), { status: 200 });
      },
    });
    assert.equal(token, 'imds-token-123');
    assert.match(seen.url, /169\.254\.169\.254/);
    assert.equal(seen.init.headers.Metadata, 'true');
  });

  it('loads secrets from Key Vault and skips missing 404 entries', async () => {
    const kv = createKeyVaultClient({
      vaultUrl: 'https://opspilot-kv.vault.azure.net/',
      getToken: async () => 'kv-bearer-token',
      fetchImpl: async (url, init) => {
        assert.equal(init.headers.Authorization, 'Bearer kv-bearer-token');
        if (url.includes('/secrets/mongodb-uri')) {
          return new Response(JSON.stringify({ value: 'mongodb+srv://cluster' }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: { code: 'SecretNotFound' } }), { status: 404 });
      },
    });

    const loaded = await kv.loadSecrets({ MONGODB_URI: 'mongodb-uri', OPTIONAL: 'missing-secret' });
    assert.deepEqual(loaded, { MONGODB_URI: 'mongodb+srv://cluster' });
  });
});

describe('Azure Blob archiver', () => {
  it('skips cleanly when AZURE_STORAGE_ACCOUNT_URL is unset', async () => {
    const archiver = createBlobArchiver({});
    assert.equal(archiver.enabled, false);
    const res = await archiver.archivePostmortem({ incidentNumber: 1, markdown: '# test' });
    assert.equal(res.skipped, true);
  });

  it('uploads finalized postmortems and SHA-256 audit snapshots with BlockBlob headers', async () => {
    const calls = [];
    const archiver = createBlobArchiver({
      accountUrl: 'https://opspilotstore.blob.core.windows.net/',
      getToken: async () => 'storage-token',
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return new Response('', { status: 201, headers: { etag: '"0x123"' } });
      },
    });

    const pm = await archiver.archivePostmortem({
      incidentNumber: 7,
      markdown: '# Postmortem: INC-007',
      finalizedBy: 'Satvik',
      finalizedAt: '2026-12-09T12:00:00Z',
    });
    const auditRes = await archiver.archiveAuditSnapshot({
      verification: { intact: true, records: 4, head: 'abc123' },
      records: [{ seq: 1, hash: 'abc123' }],
    });

    assert.equal(pm.skipped, false);
    assert.equal(pm.container, 'postmortems');
    assert.match(calls[0].url, /\/postmortems\/INC-007-2026-12-09T12-00-00-000Z\.md$/);
    assert.equal(calls[0].init.method, 'PUT');
    assert.equal(calls[0].init.headers['x-ms-blob-type'], 'BlockBlob');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer storage-token');

    assert.equal(auditRes.skipped, false);
    assert.equal(auditRes.container, 'audit-archives');
    assert.match(calls[1].url, /\/audit-archives\/audit-chain-.*-seq-4\.json$/);
  });
});

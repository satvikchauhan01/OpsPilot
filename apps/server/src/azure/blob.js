import { getManagedIdentityToken } from './auth.js';

const STORAGE_RESOURCE = 'https://storage.azure.com/';
const STORAGE_API_VERSION = '2023-11-03';

// Archives finalized postmortems and verified SHA-256 audit snapshots to Azure Blob Storage
// using Managed Identity (or an optional SAS token). No-ops cleanly when unconfigured.
export function createBlobArchiver({
  accountUrl,
  sasToken,
  postmortemContainer = 'postmortems',
  auditContainer = 'audit-archives',
  getToken = () => getManagedIdentityToken(STORAGE_RESOURCE),
  fetchImpl = fetch,
} = {}) {
  if (!accountUrl) {
    return {
      enabled: false,
      async archivePostmortem() {
        return { skipped: true, reason: 'AZURE_STORAGE_ACCOUNT_URL not configured' };
      },
      async archiveAuditSnapshot() {
        return { skipped: true, reason: 'AZURE_STORAGE_ACCOUNT_URL not configured' };
      },
    };
  }

  const baseUrl = accountUrl.replace(/\/+$/, '');
  const cleanSas = sasToken ? sasToken.replace(/^\?/, '') : '';

  async function putBlob({ container, blobName, body, contentType, metadata = {} }) {
    const query = cleanSas ? `?${cleanSas}` : '';
    const url = `${baseUrl}/${encodeURIComponent(container)}/${blobName}${query}`;
    const headers = {
      'x-ms-blob-type': 'BlockBlob',
      'x-ms-version': STORAGE_API_VERSION,
      'x-ms-date': new Date().toUTCString(),
      'Content-Type': contentType,
      ...Object.fromEntries(Object.entries(metadata).map(([k, v]) => [`x-ms-meta-${k.toLowerCase()}`, String(v)])),
    };
    if (!cleanSas) {
      headers.Authorization = `Bearer ${await getToken()}`;
    }

    const res = await fetchImpl(url, {
      method: 'PUT',
      headers,
      body,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Azure Blob upload failed (${container}/${blobName}): HTTP ${res.status} ${detail}`.trim());
    }
    return {
      skipped: false,
      container,
      blobName,
      url: `${baseUrl}/${encodeURIComponent(container)}/${blobName}`,
      etag: res.headers?.get?.('etag') ?? null,
    };
  }

  async function archivePostmortem({ incidentNumber, markdown, finalizedBy, finalizedAt }) {
    const id = String(incidentNumber).padStart(3, '0');
    const stamp = isoSlug(finalizedAt ?? new Date());
    return putBlob({
      container: postmortemContainer,
      blobName: `INC-${id}-${stamp}.md`,
      body: markdown,
      contentType: 'text/markdown; charset=utf-8',
      metadata: {
        incident: `INC-${id}`,
        finalizedby: sanitizeHeader(finalizedBy ?? 'unknown'),
      },
    });
  }

  async function archiveAuditSnapshot({ verification, records }) {
    const stamp = isoSlug(new Date());
    const payload = {
      archivedAt: new Date().toISOString(),
      verification,
      recordCount: records.length,
      records,
    };
    return putBlob({
      container: auditContainer,
      blobName: `audit-chain-${stamp}-seq-${verification.records}.json`,
      body: JSON.stringify(payload, null, 2),
      contentType: 'application/json; charset=utf-8',
      metadata: {
        intact: String(verification.intact),
        records: String(verification.records),
      },
    });
  }

  return { enabled: true, archivePostmortem, archiveAuditSnapshot };
}

function isoSlug(date) {
  return new Date(date).toISOString().replace(/[:.]/g, '-');
}

function sanitizeHeader(value) {
  return String(value)
    .replace(/[^ -~]/g, '')
    .slice(0, 80);
}

const IMDS_URL = 'http://169.254.169.254/metadata/identity/oauth2/token';
const IMDS_API_VERSION = '2018-02-01';

// Fetches an OAuth2 bearer token from Azure Instance Metadata Service (IMDS) using
// the VM's System-Assigned Managed Identity. No credentials are stored on disk.
export async function getManagedIdentityToken(resource, { fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  const url = `${IMDS_URL}?api-version=${IMDS_API_VERSION}&resource=${encodeURIComponent(resource)}`;
  const res = await fetchImpl(url, {
    headers: { Metadata: 'true' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.access_token) {
    const detail = body?.error_description ?? `HTTP ${res.status}`;
    throw new Error(`Azure IMDS token request failed for ${resource}: ${detail}`);
  }
  return body.access_token;
}

import { getManagedIdentityToken } from './auth.js';

const KEY_VAULT_RESOURCE = 'https://vault.azure.net';
const KEY_VAULT_API_VERSION = '7.4';

// Lightweight Azure Key Vault REST client authenticated via Managed Identity (IMDS).
export function createKeyVaultClient({
  vaultUrl,
  getToken = () => getManagedIdentityToken(KEY_VAULT_RESOURCE),
  fetchImpl = fetch,
} = {}) {
  if (!vaultUrl) {
    return {
      enabled: false,
      async getSecret() {
        return null;
      },
      async loadSecrets() {
        return {};
      },
    };
  }

  const baseUrl = vaultUrl.replace(/\/+$/, '');

  async function getSecret(name) {
    const token = await getToken();
    const url = `${baseUrl}/secrets/${encodeURIComponent(name)}?api-version=${KEY_VAULT_API_VERSION}`;
    const res = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404) return null;
    const body = await res.json().catch(() => null);
    if (!res.ok || typeof body?.value !== 'string') {
      throw new Error(`Azure Key Vault getSecret(${name}) failed: ${body?.error?.message ?? `HTTP ${res.status}`}`);
    }
    return body.value;
  }

  async function loadSecrets(mapping) {
    const entries = await Promise.all(
      Object.entries(mapping).map(async ([envKey, secretName]) => [envKey, await getSecret(secretName)]),
    );
    return Object.fromEntries(entries.filter(([, value]) => value !== null));
  }

  return { enabled: true, getSecret, loadSecrets };
}

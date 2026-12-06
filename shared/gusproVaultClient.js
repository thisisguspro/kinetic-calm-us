import crypto from 'node:crypto';

/**
 * Universal GusPro Cross-Store Shared % Discount Vault Client (`shared/gusproVaultClient.js`)
 *
 * Deployed identically across all 6 GusPro boutiques so a customer signed in with the
 * SAME Google account shares ONE atomic % Discount Vault across every store:
 * - If `localHubOps` is injected (on the Hub store itself, e.g. La Petite Lune), executes directly in-process.
 * - Else if `GUSPRO_VAULT_HUB_URL` + `GUSPRO_VAULT_SECRET` are configured, signs every request with HMAC-SHA256.
 * - Fails closed on spend (`reserve`) when strict cross-store mode is active (`GUSPRO_VAULT_STRICT=1`),
 *   preventing double-spend during network partitions.
 */

function isRealSecret(v) {
  const s = String(v || '').trim();
  return s.length >= 16 && !/placeholder|replace_me|example|changeme|your_/i.test(s);
}

export function normalizeSharedEmail(raw) {
  const s = String(raw || '').normalize('NFKC').trim().toLowerCase().slice(0, 128);
  if (!s || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return '';
  return s;
}

export function createGusProVaultClient({ storeSlug, localHubOps = null }) {
  const slug = String(storeSlug || '').trim().toLowerCase();

  function getRemoteConfig() {
    const hubUrl = String(process.env.GUSPRO_VAULT_HUB_URL || '').trim().replace(/\/+$/, '');
    const secret = String(process.env.GUSPRO_VAULT_SECRET || '').trim();
    const strict = process.env.GUSPRO_VAULT_STRICT === '1';
    const ready = Boolean(hubUrl && /^https?:\/\//i.test(hubUrl) && isRealSecret(secret));
    return { hubUrl, secret, strict, ready };
  }

  async function callHub(endpoint, payload, localMethod) {
    if (localHubOps && typeof localHubOps[localMethod] === 'function') {
      return localHubOps[localMethod]({ ...payload, storeSlug: slug });
    }
    const { hubUrl, secret, strict, ready } = getRemoteConfig();
    if (!ready) {
      return { ok: false, fallback_local: true, reason: 'HUB_NOT_CONFIGURED' };
    }
    const ts = String(Math.floor(Date.now() / 1000));
    const rawBody = JSON.stringify(payload || {});
    const sig = `v1=${crypto.createHmac('sha256', secret).update(`${ts}.${slug}.${rawBody}`, 'utf8').digest('hex')}`;
    try {
      const r = await fetch(`${hubUrl}/api/guspro-vault/${endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-guspro-vault-store': slug,
          'x-guspro-vault-ts': ts,
          'x-guspro-vault-sig': sig
        },
        body: rawBody,
        signal: AbortSignal.timeout(6500)
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok) return { ...data, ok: true, remote: true };
      return { ...data, ok: false, status: r.status, remote: true };
    } catch (err) {
      if (strict) {
        return { ok: false, status: 503, error: 'GusPro Shared Vault temporarily unreachable; please retry in a moment.' };
      }
      return { ok: false, fallback_local: true, reason: err?.message || 'NETWORK_ERR' };
    }
  }

  return {
    isConfigured() {
      return Boolean(localHubOps) || getRemoteConfig().ready;
    },
    getStatus() {
      const cfg = getRemoteConfig();
      return {
        mode: localHubOps ? 'LOCAL_HUB_AUTHORITATIVE' : cfg.ready ? 'REMOTE_HMAC_SYNC' : 'STANDALONE_LOCAL',
        store_slug: slug,
        hub_configured: Boolean(localHubOps) || cfg.ready
      };
    },
    async getBalance({ email, name = '', seedPct = 0 }) {
      const clean = normalizeSharedEmail(email);
      if (!clean) return { ok: false, fallback_local: true };
      return callHub('balance', { email: clean, name, seedPct }, 'getBalance');
    },
    async reserve({ email, orderId, pct }) {
      const clean = normalizeSharedEmail(email);
      if (!clean || !orderId || !pct) return { ok: false, fallback_local: true };
      return callHub('reserve', { email: clean, orderId, pct }, 'reserve');
    },
    async commit({ email, orderId, pct }) {
      const clean = normalizeSharedEmail(email);
      if (!clean || !orderId) return { ok: false, fallback_local: true };
      return callHub('commit', { email: clean, orderId, pct }, 'commit');
    },
    async release({ email, orderId }) {
      const clean = normalizeSharedEmail(email);
      if (!clean || !orderId) return { ok: false, fallback_local: true };
      return callHub('release', { email: clean, orderId }, 'release');
    },
    async earn({ email, eventId, pct, reason, orderId = '' }) {
      const clean = normalizeSharedEmail(email);
      if (!clean || !eventId || !pct) return { ok: false, fallback_local: true };
      return callHub('earn', { email: clean, eventId, pct, reason, orderId }, 'earn');
    },
    async resolveReferralCode({ referralCode }) {
      if (!referralCode) return { ok: false, fallback_local: true };
      return callHub('resolve-referral', { referralCode }, 'resolveReferralCode');
    },
    async deleteUser({ email }) {
      const clean = normalizeSharedEmail(email);
      if (!clean) return { ok: false, fallback_local: true };
      return callHub('delete-user', { email: clean }, 'deleteUser');
    }
  };
}

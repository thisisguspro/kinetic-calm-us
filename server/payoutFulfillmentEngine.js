import crypto from 'node:crypto';

/**
 * Payout-Settled Auto-Fulfillment Engine (La Petite Lune)
 *
 * Security & Settlement Hardening:
 * 1. Customer pays via Stripe -> order enters `AWAITING_STRIPE_SETTLEMENT` (3–5 business day hold).
 * 2. Any cancel/refund/dispute before payout settles locks `ABORTED_BEFORE_DISPATCH` -> R$ 0 fronted.
 * 3. When Stripe fires `payout.paid`, engine queries `/v1/balance_transactions` (paginated, strictly charge/payment)
 *    and ONLY settles orders explicitly confirmed in that paid payout (FAIL-CLOSED — never dispatches unsettled orders!).
 * 4. Dispatches via CJ Wallet API (if `CJ_ACCESS_TOKEN` + `cj_variant_id`), OR HMAC-signed ERP Webhook
 *    (requires `SUPPLIER_ERP_HMAC_SECRET`, strict SSRF/IPv6/redirect guard), OR `SETTLED_READY_FOR_DISPATCH` Admin Alert Queue.
 */

export const SETTLEMENT_HOLD_BUSINESS_DAYS = 5;

export function addBusinessDaysIso(fromDate = new Date(), businessDays = SETTLEMENT_HOLD_BUSINESS_DAYS) {
  const d = new Date(fromDate.getTime());
  let added = 0;
  while (added < businessDays) {
    d.setUTCDate(d.getUTCDate() + 1);
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) added += 1;
  }
  return d.toISOString();
}

function isRealCred(v) {
  const s = String(v || '').trim();
  if (!s || s.length < 6) return false;
  if (/placeholder|replace_me|example|changeme|your_/i.test(s)) return false;
  return true;
}

function isPrivateOrLoopbackHost(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    /^fe[89ab][0-9a-f]:/i.test(host) ||
    /^f[cd][0-9a-f]{2}:/i.test(host) ||
    host.startsWith('::ffff:')
  ) {
    return true;
  }
  return false;
}

function isSafeHttpsWebhookUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    const allowLocalTest = process.env.ALLOW_LOCAL_ERP_TEST_WEBHOOK === '1';
    if (allowLocalTest && u.protocol === 'http:' && u.hostname === '127.0.0.1') {
      return true;
    }
    if (u.protocol !== 'https:') return false;
    if (isPrivateOrLoopbackHost(u.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

let cjTokenCache = {
  apiKeyHash: '',
  accessToken: '',
  refreshToken: '',
  expiresAtMs: 0,
};

let cjWalletCache = {
  fetchedAtMs: 0,
  data: null,
};

export async function getCjAccessToken({ forceRefresh = false } = {}) {
  const apiKey = isRealCred(process.env.CJ_API_KEY) ? process.env.CJ_API_KEY.trim() : '';
  const staticToken = isRealCred(process.env.CJ_ACCESS_TOKEN) ? process.env.CJ_ACCESS_TOKEN.trim() : '';

  if (apiKey) {
    const keyHash = crypto.createHash('sha256').update(apiKey, 'utf8').digest('hex').slice(0, 16);
    const nowMs = Date.now();
    // Reuse cached token if valid for at least 1 hour more
    if (
      !forceRefresh &&
      cjTokenCache.apiKeyHash === keyHash &&
      cjTokenCache.accessToken &&
      cjTokenCache.expiresAtMs - nowMs > 60 * 60 * 1000
    ) {
      return cjTokenCache.accessToken;
    }

    // Try refreshToken first when available
    if (!forceRefresh && cjTokenCache.apiKeyHash === keyHash && cjTokenCache.refreshToken) {
      try {
        const rr = await fetch('https://developers.cjdropshipping.com/api2.0/v1/authentication/refreshAccessToken', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: cjTokenCache.refreshToken }),
          redirect: 'error',
          signal: AbortSignal.timeout(12000),
        });
        const rd = await rr.json().catch(() => ({}));
        if (rr.ok && rd?.result && rd?.data?.accessToken) {
          const expMs = Date.parse(rd.data.accessTokenExpiryDate || '') || nowMs + 14 * 24 * 60 * 60 * 1000;
          cjTokenCache = {
            apiKeyHash: keyHash,
            accessToken: String(rd.data.accessToken),
            refreshToken: String(rd.data.refreshToken || cjTokenCache.refreshToken),
            expiresAtMs: expMs,
          };
          return cjTokenCache.accessToken;
        }
      } catch {
        // Fall through to fresh getAccessToken
      }
    }

    try {
      const r = await fetch('https://developers.cjdropshipping.com/api2.0/v1/authentication/getAccessToken', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey }),
        redirect: 'error',
        signal: AbortSignal.timeout(12000),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d?.result && d?.data?.accessToken) {
        const expMs = Date.parse(d.data.accessTokenExpiryDate || '') || nowMs + 14 * 24 * 60 * 60 * 1000;
        cjTokenCache = {
          apiKeyHash: keyHash,
          accessToken: String(d.data.accessToken),
          refreshToken: String(d.data.refreshToken || ''),
          expiresAtMs: expMs,
        };
        return cjTokenCache.accessToken;
      }
    } catch {
      // Fall through to static token if any
    }
  }

  return staticToken || '';
}

export async function getCjWalletBalance({ force = false } = {}) {
  const nowMs = Date.now();
  if (!force && cjWalletCache.data && nowMs - cjWalletCache.fetchedAtMs < 60 * 1000) {
    return cjWalletCache.data;
  }
  const token = await getCjAccessToken();
  if (!token) return { ok: false, configured: false, amount_usd: 0, freeze_usd: 0 };
  try {
    const r = await fetch('https://developers.cjdropshipping.com/api2.0/v1/shopping/pay/getBalance', {
      headers: { 'CJ-Access-Token': token },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    const d = await r.json().catch(() => ({}));
    if (r.ok && d?.result && d?.data) {
      const out = {
        ok: true,
        configured: true,
        amount_usd: Number(d.data.amount || 0),
        freeze_usd: Number(d.data.freezeAmount || 0),
      };
      cjWalletCache = { fetchedAtMs: nowMs, data: out };
      return out;
    }
    return { ok: false, configured: true, error: String(d?.message || `HTTP ${r.status}`), amount_usd: 0, freeze_usd: 0 };
  } catch (err) {
    return { ok: false, configured: true, error: String(err?.message || 'network_error'), amount_usd: 0, freeze_usd: 0 };
  }
}

async function calculateCjBestLogistics(token, { startCountryCode = 'CN', endCountryCode = 'BR', zip = '', products = [] }) {
  try {
    const r = await fetch('https://developers.cjdropshipping.com/api2.0/v1/logistic/freightCalculate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CJ-Access-Token': token,
      },
      body: JSON.stringify({
        startCountryCode,
        endCountryCode,
        zip: String(zip || '').trim(),
        products: products.map((p) => ({ vid: p.vid, quantity: p.quantity })),
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    });
    const d = await r.json().catch(() => ({}));
    const list = Array.isArray(d?.data) ? d.data : [];
    const valid = list
      .filter((x) => x?.logisticName && Number(x.logisticPrice || 0) > 0)
      .sort((a, b) => Number(a.logisticPrice) - Number(b.logisticPrice));
    return valid[0] || null;
  } catch {
    return null;
  }
}

export function getSupplierConnectorsStatus() {
  const stripeWebhookReady = isRealCred(process.env.STRIPE_WEBHOOK_SECRET);
  const stripeApiReady = isRealCred(process.env.STRIPE_SECRET_KEY);
  const printfulReady = isRealCred(process.env.PRINTFUL_API_TOKEN);
  const cjWalletReady = isRealCred(process.env.CJ_ACCESS_TOKEN) || isRealCred(process.env.CJ_API_KEY);
  const erpWebhookUrl = String(process.env.SUPPLIER_ERP_WEBHOOK_URL || '').trim();
  const erpHmacReady = isRealCred(process.env.SUPPLIER_ERP_HMAC_SECRET);
  const erpWebhookReady = Boolean(erpWebhookUrl && isSafeHttpsWebhookUrl(erpWebhookUrl) && erpHmacReady);

  return {
    stripe_payout_webhook_ready: stripeWebhookReady,
    stripe_api_reconcile_ready: stripeApiReady,
    printful_autopilot_ready: printfulReady,
    cj_dropshipping_wallet_ready: cjWalletReady,
    erp_webhook_ready: erpWebhookReady,
    erp_hmac_signed: erpHmacReady,
    auto_dispatch_mode: printfulReady
      ? 'PRINTFUL_AUTOPILOT_API'
      : cjWalletReady
        ? 'CJ_WALLET_API'
        : erpWebhookReady
          ? 'SIGNED_ERP_WEBHOOK'
          : 'SETTLED_ADMIN_ALERT_QUEUE',
    settlement_hold_window_days: '3-5',
  };
}

export function getOrderIdSafe(order) {
  return String(order?.order_id || order?.id || '').trim();
}

export function markOrderAwaitingStripeSettlement(order, { locale = 'pt-BR', now = new Date() } = {}) {
  if (!order || typeof order !== 'object') return order;
  const nowIso = now.toISOString();
  const isPt = locale === 'pt-BR';
  const estIso = addBusinessDaysIso(now, SETTLEMENT_HOLD_BUSINESS_DAYS);

  order.settlement_status = 'AWAITING_STRIPE_SETTLEMENT';
  order.settlement_hold_started_at = order.settlement_hold_started_at || nowIso;
  order.estimated_settlement_at = order.estimated_settlement_at || estIso;
  order.auto_dispatch_blocked = false;
  order.stripe_payout_id = order.stripe_payout_id || null;
  order.stripe_payout_settled_at = order.stripe_payout_settled_at || null;
  order.supplier_dispatch_attempts = Number(order.supplier_dispatch_attempts || 0);
  order.supplier_order_id = order.supplier_order_id || null;
  order.supplier_provider = order.supplier_provider || null;

  order.fulfillment_status = 'AWAITING_STRIPE_SETTLEMENT';
  if (isPt) {
    order.fulfillment_status_label_pt =
      'Pagamento Confirmado — Aguardando Compensação Stripe (3 a 5 dias úteis) antes do Despacho Automático';
  } else {
    order.fulfillment_status_label =
      'Payment Confirmed — Awaiting Stripe Settlement (3–5 Business Days) Prior to Automated Dispatch';
  }

  if (Array.isArray(order.fulfillment_dispatches)) {
    order.fulfillment_dispatches = order.fulfillment_dispatches.map((d) => ({
      ...d,
      status: 'HELD_AWAITING_STRIPE_SETTLEMENT',
    }));
  }
  order.updated_at = nowIso;
  return order;
}

export function abortOrderBeforeDispatch(order, reason = 'REFUND_OR_DISPUTE', { locale = 'pt-BR', now = new Date() } = {}) {
  if (!order || typeof order !== 'object') return false;
  const alreadyDispatched =
    order.settlement_status === 'SETTLED_AUTO_DISPATCHED' ||
    order.fulfillment_status === 'AUTO_DISPATCHED_TO_SUPPLIER' ||
    order.fulfillment_status === 'SHIPPED' ||
    order.fulfillment_status === 'DELIVERED';

  const nowIso = now.toISOString();
  const isPt = locale === 'pt-BR';
  order.auto_dispatch_blocked = true;
  order.abort_reason = String(reason || 'REFUND_OR_DISPUTE').slice(0, 120);
  order.aborted_at = nowIso;

  if (!alreadyDispatched) {
    order.settlement_status = 'ABORTED_BEFORE_DISPATCH';
    order.fulfillment_status = 'ABORTED_BEFORE_DISPATCH';
    if (isPt) {
      order.fulfillment_status_label_pt =
        'Cancelado/Estornado antes do Despacho ao Fornecedor (R$ 0,00 em custo de produto)';
    } else {
      order.fulfillment_status_label =
        'Cancelled/Disputed Before Supplier Dispatch ($0 Product Cost Fronted)';
    }
    if (Array.isArray(order.fulfillment_dispatches)) {
      order.fulfillment_dispatches = order.fulfillment_dispatches.map((d) => ({
        ...d,
        status: 'ABORTED_BEFORE_DISPATCH',
      }));
    }
  }
  order.updated_at = nowIso;
  return !alreadyDispatched;
}

function buildSupplierPayload(order, brandConfig) {
  const orderId = getOrderIdSafe(order);
  const ship = order.shipping_address || order.shipping_details || {};
  const items = Array.isArray(order.items) ? order.items : [];
  return {
    event: 'guspro.order.payout_settled_dispatch',
    store_slug: brandConfig.slug,
    store_name: brandConfig.brand,
    locale: brandConfig.locale,
    currency: brandConfig.currency,
    order_id: orderId,
    stripe_payment_intent_id: order.stripe_payment_intent_id || null,
    stripe_payout_id: order.stripe_payout_id || null,
    stripe_payout_settled_at: order.stripe_payout_settled_at || null,
    customer_email: order.customer_email || order.buyer_email || '',
    shipping_address: {
      full_name: ship.full_name || ship.name || '',
      phone: ship.phone || '',
      street: ship.street || ship.line1 || '',
      number: ship.number || '',
      complement: ship.complement || ship.line2 || '',
      neighborhood: ship.neighborhood || '',
      city: ship.city || '',
      state: ship.state || '',
      postal_code: ship.cep || ship.zip || ship.postal_code || '',
      cpf: String(ship.cpf || ship.tax_id || '').replace(/\D/g, '').slice(0, 14),
      country: ship.country || (brandConfig.locale === 'pt-BR' ? 'BR' : 'US'),
    },
    items: items.map((it) => ({
      product_id: it.product_id || it.id || '',
      sku: it.sku || it.product_id || it.id || '',
      printful_variant_id: it.printful_variant_id ? Number(it.printful_variant_id) : null,
      printful_files: Array.isArray(it.printful_files) ? it.printful_files : null,
      printful_options: Array.isArray(it.printful_options) ? it.printful_options : null,
      cj_variant_id: it.cj_variant_id || it.supplier_vid || null,
      title: it.product_name || it.name || it.title || '',
      quantity: Math.max(1, Number(it.quantity || it.qty || 1)),
      verified_source_url: it.verified_source_url || it.supplier_url || null,
    })),
    tracking_callback_path: '/api/webhooks/supplier-tracking',
    dispatched_at: new Date().toISOString(),
  };
}

export async function dispatchSettledOrderToSupplier(order, { brandConfig, emailService, now = new Date() } = {}) {
  const isPt = brandConfig?.locale === 'pt-BR';
  const nowIso = now.toISOString();
  const orderId = getOrderIdSafe(order);

  // Hard guard: NEVER dispatch refunded, disputed, cancelled, or already-dispatched orders!
  if (
    order.auto_dispatch_blocked ||
    order.status === 'REFUNDED_CLAWBACK' ||
    order.status === 'DISPUTED_CHARGEBACK' ||
    order.status === 'CANCELLED' ||
    order.settlement_status === 'ABORTED_BEFORE_DISPATCH'
  ) {
    return { ok: false, skipped: true, reason: 'order_aborted_or_refunded' };
  }
  if (order.settlement_status === 'SETTLED_AUTO_DISPATCHED' && order.supplier_order_id) {
    return { ok: true, already_dispatched: true, supplier_order_id: order.supplier_order_id };
  }

  order.supplier_dispatch_attempts = Number(order.supplier_dispatch_attempts || 0) + 1;
  order.last_dispatch_attempt_at = nowIso;

  const payload = buildSupplierPayload(order, brandConfig);

  // Split-Supplier Mixed Cart Orchestrator: if a single customer cart combines Printful Atelier + CJ Dropshipping items,
  // cleanly dispatch the Printful subset via Printful Autopilot AND the CJ subset via CJ API v2 without dropping either!
  const pfTokenPre = isRealCred(process.env.PRINTFUL_API_TOKEN) ? process.env.PRINTFUL_API_TOKEN.trim() : '';
  const cjConfiguredPre = isRealCred(process.env.CJ_API_KEY) || isRealCred(process.env.CJ_ACCESS_TOKEN);
  const rawItems = Array.isArray(order.items) ? order.items : [];
  const rawPfItems = rawItems.filter((it) => Number(it.printful_variant_id) > 0 && Array.isArray(it.printful_files) && it.printful_files.length > 0);
  const rawCjItems = rawItems.filter((it) => Boolean(it.cj_variant_id) && !(Number(it.printful_variant_id) > 0));
  if (
    !order._is_split_suborder &&
    rawPfItems.length > 0 &&
    rawCjItems.length > 0 &&
    rawPfItems.length + rawCjItems.length === rawItems.length &&
    (pfTokenPre || cjConfiguredPre)
  ) {
    const pfSub = { ...order, order_id: `${orderId}-PF`, items: rawPfItems, _is_split_suborder: true };
    const cjSub = { ...order, order_id: `${orderId}-CJ`, items: rawCjItems, _is_split_suborder: true };
    const [pfRes, cjRes] = await Promise.all([
      pfTokenPre ? dispatchSettledOrderToSupplier(pfSub, { brandConfig, emailService, now }) : Promise.resolve({ ok: false, error: 'printful_unconfigured' }),
      cjConfiguredPre ? dispatchSettledOrderToSupplier(cjSub, { brandConfig, emailService, now }) : Promise.resolve({ ok: false, error: 'cj_unconfigured' }),
    ]);
    order.split_dispatches = {
      printful: { ok: Boolean(pfRes?.ok), supplier_order_id: pfSub.supplier_order_id || null, error: pfRes?.error || null },
      cj: { ok: Boolean(cjRes?.ok), supplier_order_id: cjSub.supplier_order_id || null, error: cjRes?.error || null },
    };
    if (pfSub.printful_order_numeric_id) order.printful_order_numeric_id = pfSub.printful_order_numeric_id;
    const ids = [pfSub.supplier_order_id, cjSub.supplier_order_id].filter(Boolean);
    order.supplier_order_id = ids.join(' + ') || null;
    order.supplier_provider = 'MIXED_PRINTFUL_AND_CJ_API';
    order.supplier_dispatched_at = nowIso;
    if (pfRes?.ok && cjRes?.ok) {
      const anyManualCj = Boolean(cjRes?.awaiting_cj_card_payment);
      order.settlement_status = anyManualCj ? 'SETTLED_READY_FOR_DISPATCH' : 'SETTLED_AUTO_DISPATCHED';
      order.fulfillment_status = anyManualCj ? 'CJ_ORDER_CREATED_AWAITING_CARD_PAY' : 'AUTO_DISPATCHED_TO_SUPPLIER';
      order.supplier_dispatch_error = null;
      order.fulfillment_status_label_pt = anyManualCj
        ? `Compensado — Atelier Printful Enviado + Pedido CJ Criado (${order.supplier_order_id})`
        : `Compensado & Despachado Automaticamente (${order.supplier_order_id})`;
      order.updated_at = nowIso;
      return { ok: true, provider: 'MIXED_PRINTFUL_AND_CJ_API', supplier_order_id: order.supplier_order_id, split: order.split_dispatches };
    }
    order.supplier_dispatch_error = [pfRes?.error, cjRes?.error].filter(Boolean).join(' | ').slice(0, 220) || 'split_dispatch_partial_failure';
    order.settlement_status = 'SETTLED_DISPATCH_RETRY';
    order.fulfillment_status = 'SETTLED_DISPATCH_RETRY';
    order.updated_at = nowIso;
    return { ok: false, provider: 'MIXED_PRINTFUL_AND_CJ_API', error: order.supplier_dispatch_error, split: order.split_dispatches };
  }

  // Adapter 0: Printful 100% Autopilot API (POST /orders?confirm=1 -> auto-charges saved Primary Billing Method card after Stripe payout!)
  const pfToken = isRealCred(process.env.PRINTFUL_API_TOKEN) ? process.env.PRINTFUL_API_TOKEN.trim() : '';
  const pfItems = payload.items.filter((it) => Number(it.printful_variant_id) > 0 && Array.isArray(it.printful_files) && it.printful_files.length > 0);
  if (pfToken && pfItems.length === payload.items.length && pfItems.length > 0) {
    try {
      const countryCode = String(payload.shipping_address.country || 'BR').toUpperCase();
      const rawCpf = String(payload.shipping_address.cpf || '').replace(/\D/g, '');
      const formattedCpf =
        rawCpf.length === 11
          ? `${rawCpf.slice(0, 3)}.${rawCpf.slice(3, 6)}.${rawCpf.slice(6, 9)}-${rawCpf.slice(9)}`
          : rawCpf;
      const rawPhone = String(payload.shipping_address.phone || '').replace(/\D/g, '');
      const formattedPhone =
        countryCode === 'BR' && rawPhone && !rawPhone.startsWith('55') ? `+55${rawPhone}` : rawPhone ? `+${rawPhone}` : '';

      const pfBody = {
        external_id: orderId,
        recipient: {
          name: payload.shipping_address.full_name,
          address1: [payload.shipping_address.street, payload.shipping_address.number].filter(Boolean).join(', '),
          ...(payload.shipping_address.neighborhood || payload.shipping_address.complement
            ? {
                address2: [payload.shipping_address.neighborhood, payload.shipping_address.complement]
                  .filter(Boolean)
                  .join(' - '),
              }
            : {}),
          city: payload.shipping_address.city,
          state_code: payload.shipping_address.state,
          country_code: countryCode,
          zip: payload.shipping_address.postal_code,
          phone: formattedPhone,
          email: payload.customer_email,
          ...(formattedCpf ? { tax_number: formattedCpf } : {}),
        },
        items: pfItems.map((it) => ({
          variant_id: Number(it.printful_variant_id),
          quantity: it.quantity,
          name: it.title,
          ...(Array.isArray(it.printful_options) && it.printful_options.length ? { options: it.printful_options } : {}),
          files: it.printful_files.map((f) => ({
            type: f.type || f.placement || 'default',
            url: f.url || f.image_url,
          })),
        })),
        confirm: true,
      };

      const pfHeaders = {
        Authorization: `Bearer ${pfToken}`,
        'Content-Type': 'application/json',
      };
      const pfStoreId = isRealCred(process.env.PRINTFUL_STORE_ID) ? process.env.PRINTFUL_STORE_ID.trim() : '';
      if (pfStoreId) pfHeaders['X-PF-Store-Id'] = pfStoreId;

      const r = await fetch('https://api.printful.com/orders?confirm=1', {
        method: 'POST',
        headers: pfHeaders,
        body: JSON.stringify(pfBody),
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
      const data = await r.json().catch(() => ({}));
      const pfOrderId = data?.result?.id;
      if (r.ok && pfOrderId) {
        order.settlement_status = 'SETTLED_AUTO_DISPATCHED';
        order.fulfillment_status = 'AUTO_DISPATCHED_TO_SUPPLIER';
        order.supplier_provider = 'PRINTFUL_AUTOPILOT_API';
        order.supplier_order_id = `PF-${pfOrderId}`;
        order.printful_order_numeric_id = Number(pfOrderId);
        order.supplier_dispatched_at = nowIso;
        order.supplier_dispatch_error = null;
        if (isPt) {
          order.fulfillment_status_label_pt = `Compensado & Em Produção Automática no Atelier Printful (${order.supplier_order_id})`;
        } else {
          order.fulfillment_status_label = `Payout Settled & Auto-Dispatched to Printful (${order.supplier_order_id})`;
        }
        order.updated_at = nowIso;
        return {
          ok: true,
          provider: 'PRINTFUL_AUTOPILOT_API',
          supplier_order_id: order.supplier_order_id,
          printful_status: data?.result?.status || 'pending',
        };
      }
      order.supplier_dispatch_error = String(data?.error?.message || data?.result || `Printful API HTTP ${r.status}`).slice(0, 220);
      order.settlement_status = 'SETTLED_DISPATCH_RETRY';
      order.fulfillment_status = 'SETTLED_DISPATCH_RETRY';
      order.updated_at = nowIso;
      return { ok: false, provider: 'PRINTFUL_AUTOPILOT_API', error: order.supplier_dispatch_error };
    } catch (err) {
      order.supplier_dispatch_error = String(err?.message || 'printful_network_error').slice(0, 220);
      order.settlement_status = 'SETTLED_DISPATCH_RETRY';
      order.fulfillment_status = 'SETTLED_DISPATCH_RETRY';
      order.updated_at = nowIso;
      return { ok: false, provider: 'PRINTFUL_AUTOPILOT_API', error: order.supplier_dispatch_error };
    }
  }

  // Adapter 1: Official CJ Dropshipping REST API v2
  // Smart Auto-Mode:
  //   - If CJ Wallet balance covers order -> payType=2 (100% hands-free automatic Wallet payment & dispatch!)
  //   - If CJ Wallet balance is $0 / insufficient -> payType=3 (auto-creates exact CJ order with customer address,
  //     CPF & shipping line in CJ Awaiting Payment, then emails founder a 1-click Card/PayPal/Pix payment link!)
  const cjItems = payload.items.filter((it) => Boolean(it.cj_variant_id));
  const cjConfigured = isRealCred(process.env.CJ_API_KEY) || isRealCred(process.env.CJ_ACCESS_TOKEN);
  if (cjConfigured && cjItems.length === payload.items.length && cjItems.length > 0) {
    try {
      let cjToken = await getCjAccessToken();
      if (!cjToken) {
        throw new Error('CJ_API_KEY authentication returned empty accessToken');
      }
      const countryCode = String(payload.shipping_address.country || 'BR').toUpperCase();
      const countryName = countryCode === 'BR' ? 'Brazil' : countryCode === 'US' ? 'United States' : countryCode;
      const cjProducts = cjItems.map((it) => ({ vid: it.cj_variant_id, quantity: it.quantity }));
      const bestLogistic = await calculateCjBestLogistics(cjToken, {
        startCountryCode: 'CN',
        endCountryCode: countryCode,
        zip: payload.shipping_address.postal_code,
        products: cjProducts,
      });

      const walletCheck = await getCjWalletBalance({ force: true });
      const preferWalletPay = Boolean(walletCheck?.ok && Number(walletCheck.amount_usd || 0) >= 5);

      const baseCjBody = {
        orderNumber: orderId,
        shippingZip: payload.shipping_address.postal_code,
        shippingCountryCode: countryCode,
        shippingCountry: countryName,
        shippingProvince: payload.shipping_address.state,
        shippingCity: payload.shipping_address.city,
        shippingAddress: [
          payload.shipping_address.street,
          payload.shipping_address.number,
          payload.shipping_address.neighborhood,
          payload.shipping_address.complement,
        ]
          .filter(Boolean)
          .join(', '),
        shippingCustomerName: payload.shipping_address.full_name,
        shippingPhone: payload.shipping_address.phone,
        email: payload.customer_email,
        fromCountryCode: 'CN',
        ...(bestLogistic?.logisticName ? { logisticName: bestLogistic.logisticName } : {}),
        ...(payload.shipping_address.cpf ? { taxId: payload.shipping_address.cpf } : {}),
        products: cjProducts,
      };

      const submitToCj = async (tok, payType) =>
        fetch('https://developers.cjdropshipping.com/api2.0/v1/shopping/order/createOrderV2', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'CJ-Access-Token': tok,
          },
          body: JSON.stringify({ ...baseCjBody, payType }),
          redirect: 'error',
          signal: AbortSignal.timeout(15000),
        });

      let usedPayType = preferWalletPay ? 2 : 3;
      let r = await submitToCj(cjToken, usedPayType);
      let data = await r.json().catch(() => ({}));
      // Retry once with force-refreshed token if CJ reports 401/1600001 token expiry
      if (r.status === 401 || Number(data?.code) === 1600001) {
        cjToken = await getCjAccessToken({ forceRefresh: true });
        if (cjToken) {
          r = await submitToCj(cjToken, usedPayType);
          data = await r.json().catch(() => ({}));
        }
      }
      // If Wallet auto-pay (payType=2) failed due to insufficient CJ Wallet balance, seamlessly create unpaid CJ order (payType=3)
      // so founder can click Pay with Credit Card / PayPal / Pix in 1 click without losing the order!
      if (
        usedPayType === 2 &&
        !(r.ok && data?.result && data?.data?.orderId) &&
        /balance|wallet|insufficient|fund|pay/i.test(String(data?.message || ''))
      ) {
        usedPayType = 3;
        r = await submitToCj(cjToken, 3);
        data = await r.json().catch(() => ({}));
      }

      if (r.ok && data?.result && data?.data?.orderId) {
        order.supplier_order_id = String(data.data.orderId);
        order.supplier_logistic_name = bestLogistic?.logisticName || null;
        order.supplier_dispatched_at = nowIso;
        order.supplier_dispatch_error = null;
        if (usedPayType === 2) {
          order.settlement_status = 'SETTLED_AUTO_DISPATCHED';
          order.fulfillment_status = 'AUTO_DISPATCHED_TO_SUPPLIER';
          order.supplier_provider = 'CJ_DROPSHIPPING_WALLET_API';
          if (isPt) {
            order.fulfillment_status_label_pt = `Compensado & Pago Automaticamente via CJ Wallet (${order.supplier_order_id})`;
          } else {
            order.fulfillment_status_label = `Payout Settled & Auto-Paid via CJ Wallet (${order.supplier_order_id})`;
          }
          order.updated_at = nowIso;
          return {
            ok: true,
            provider: 'CJ_DROPSHIPPING_WALLET_API',
            supplier_order_id: order.supplier_order_id,
            logistic_name: order.supplier_logistic_name,
          };
        }

        // payType === 3: Order created in CJ with customer address, CPF & product — awaiting 1-click Card/PayPal/Pix payment in CJ
        order.settlement_status = 'SETTLED_READY_FOR_DISPATCH';
        order.fulfillment_status = 'CJ_ORDER_CREATED_AWAITING_CARD_PAY';
        order.supplier_provider = 'CJ_DROPSHIPPING_CARD_PAY_QUEUE';
        if (isPt) {
          order.fulfillment_status_label_pt = `Compensado — Pedido CJ #${order.supplier_order_id} Criado (1 clique para pagar com Cartão/PayPal no CJ)`;
        } else {
          order.fulfillment_status_label = `Payout Settled — CJ Order #${order.supplier_order_id} Created (1-Click Card/PayPal Pay in CJ)`;
        }
        order.updated_at = nowIso;
        if (emailService && typeof emailService.sendPayoutSettledAdminAlert === 'function') {
          emailService.sendPayoutSettledAdminAlert(order, payload).catch(() => {});
        }
        return {
          ok: true,
          provider: 'CJ_DROPSHIPPING_CARD_PAY_QUEUE',
          supplier_order_id: order.supplier_order_id,
          logistic_name: order.supplier_logistic_name,
          awaiting_cj_card_payment: true,
        };
      }
      order.supplier_dispatch_error = String(data?.message || `CJ API HTTP ${r.status}`).slice(0, 220);
      order.settlement_status = 'SETTLED_DISPATCH_RETRY';
      order.fulfillment_status = 'SETTLED_DISPATCH_RETRY';
      order.updated_at = nowIso;
      return { ok: false, provider: 'CJ_DROPSHIPPING_WALLET_API', error: order.supplier_dispatch_error };
    } catch (err) {
      order.supplier_dispatch_error = String(err?.message || 'cj_network_error').slice(0, 220);
      order.settlement_status = 'SETTLED_DISPATCH_RETRY';
      order.fulfillment_status = 'SETTLED_DISPATCH_RETRY';
      order.updated_at = nowIso;
      return { ok: false, provider: 'CJ_DROPSHIPPING_WALLET_API', error: order.supplier_dispatch_error };
    }
  }

  // Adapter 2: Official Signed ERP / Dropship Wallet Webhook (MANDATORY HMAC signature)
  const erpUrl = String(process.env.SUPPLIER_ERP_WEBHOOK_URL || '').trim();
  const hmacSecret = isRealCred(process.env.SUPPLIER_ERP_HMAC_SECRET)
    ? process.env.SUPPLIER_ERP_HMAC_SECRET.trim()
    : '';
  if (erpUrl && isSafeHttpsWebhookUrl(erpUrl) && hmacSecret) {
    try {
      const bodyStr = JSON.stringify(payload);
      const ts = Math.floor(Date.now() / 1000);
      const sig = crypto.createHmac('sha256', hmacSecret).update(`${ts}.${bodyStr}`, 'utf8').digest('hex');
      const headers = {
        'Content-Type': 'application/json',
        'X-GusPro-Timestamp': String(ts),
        'X-GusPro-Signature': `t=${ts},v1=${sig}`,
      };
      const r = await fetch(erpUrl, {
        method: 'POST',
        headers,
        body: bodyStr,
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok) {
        order.settlement_status = 'SETTLED_AUTO_DISPATCHED';
        order.fulfillment_status = 'AUTO_DISPATCHED_TO_SUPPLIER';
        order.supplier_provider = 'SIGNED_ERP_WEBHOOK';
        order.supplier_order_id = String(data?.supplier_order_id || data?.order_id || `ERP-${orderId}`);
        order.supplier_dispatched_at = nowIso;
        order.supplier_dispatch_error = null;
        if (isPt) {
          order.fulfillment_status_label_pt = `Compensado & Despachado via ERP/Fornecedor (${order.supplier_order_id})`;
        } else {
          order.fulfillment_status_label = `Payout Settled & Auto-Dispatched via ERP (${order.supplier_order_id})`;
        }
        order.updated_at = nowIso;
        return { ok: true, provider: 'SIGNED_ERP_WEBHOOK', supplier_order_id: order.supplier_order_id };
      }
      order.supplier_dispatch_error = String(data?.error || `ERP webhook HTTP ${r.status}`).slice(0, 220);
      order.settlement_status = 'SETTLED_DISPATCH_RETRY';
      order.fulfillment_status = 'SETTLED_DISPATCH_RETRY';
      order.updated_at = nowIso;
      return { ok: false, provider: 'SIGNED_ERP_WEBHOOK', error: order.supplier_dispatch_error };
    } catch (err) {
      order.supplier_dispatch_error = String(err?.message || 'erp_webhook_error').slice(0, 220);
      order.settlement_status = 'SETTLED_DISPATCH_RETRY';
      order.fulfillment_status = 'SETTLED_DISPATCH_RETRY';
      order.updated_at = nowIso;
      return { ok: false, provider: 'SIGNED_ERP_WEBHOOK', error: order.supplier_dispatch_error };
    }
  }

  // Adapter 3 (Fail-Safe Ready Queue): Payout HAS cleared in Stripe, but no automated supplier API key is configured yet.
  order.settlement_status = 'SETTLED_READY_FOR_DISPATCH';
  order.fulfillment_status = 'SETTLED_READY_FOR_DISPATCH';
  order.supplier_provider = 'SETTLED_ADMIN_QUEUE';
  order.supplier_dispatch_error = null;
  if (isPt) {
    order.fulfillment_status_label_pt =
      'Compensação Stripe Confirmada — Saldo Liberado e Pronto para Despacho (Conecte ERP/CJ para envio 100% automático)';
  } else {
    order.fulfillment_status_label =
      'Stripe Payout Cleared — Funds Settled & Ready for Dispatch (Connect CJ/ERP API for 100% Hands-Free Purchase)';
  }
  order.updated_at = nowIso;

  if (emailService && typeof emailService.sendPayoutSettledAdminAlert === 'function') {
    emailService.sendPayoutSettledAdminAlert(order, payload).catch(() => {});
  }

  return { ok: true, provider: 'SETTLED_ADMIN_QUEUE', awaiting_api_connector: true };
}

async function fetchSettledPaymentIntentsForPayout(payoutId, stripeKey) {
  const piSet = new Set();
  if (!payoutId || !stripeKey) return { ok: false, piSet };
  try {
    let startingAfter = '';
    for (let page = 0; page < 10; page += 1) {
      const url =
        `https://api.stripe.com/v1/balance_transactions?payout=${encodeURIComponent(payoutId)}&limit=100&expand[]=data.source` +
        (startingAfter ? `&starting_after=${encodeURIComponent(startingAfter)}` : '');
      const r = await fetch(url, {
        headers: { Authorization: `Bearer ${stripeKey}` },
        signal: AbortSignal.timeout(12000),
      });
      if (!r.ok) return { ok: false, piSet };
      const data = await r.json().catch(() => ({}));
      const rows = Array.isArray(data?.data) ? data.data : [];
      for (const tx of rows) {
        const txType = String(tx?.type || '').toLowerCase();
        // Only settle real charges/payments — never match refunds or disputes!
        if (txType !== 'charge' && txType !== 'payment') continue;
        const src = tx?.source;
        if (typeof src === 'object' && src) {
          if (src.payment_intent) piSet.add(String(src.payment_intent));
          if (src.id) piSet.add(String(src.id));
          if (src.metadata?.order_id) piSet.add(`ORDER:${src.metadata.order_id}`);
        }
      }
      if (!data?.has_more || rows.length === 0) break;
      startingAfter = String(rows[rows.length - 1]?.id || '');
      if (!startingAfter) break;
    }
    return { ok: true, piSet };
  } catch {
    return { ok: false, piSet };
  }
}

export async function reconcileStripePayoutAndAutoDispatch({
  orders = [],
  payoutObj = null,
  brandConfig,
  emailService,
  now = new Date(),
} = {}) {
  const nowIso = now.toISOString();
  const payoutId = String(payoutObj?.id || '').trim();
  if (!payoutId) {
    return { payout_id: null, reconciled_count: 0, results: [] };
  }
  const stripeKey = isRealCred(process.env.STRIPE_SECRET_KEY) ? process.env.STRIPE_SECRET_KEY.trim() : '';

  // FAIL-CLOSED: when STRIPE_SECRET_KEY is configured, we MUST confirm exact charge PIs from Stripe balance_transactions.
  // Never fall back to `paidAtMs <= arrivalCutoffMs` (which would prematurely dispatch unsettled orders!).
  let matchedPis = new Set();
  let allowExplicitTestOrders = false;

  if (stripeKey && !payoutObj?._local_test_override) {
    const fetchRes = await fetchSettledPaymentIntentsForPayout(payoutId, stripeKey);
    if (!fetchRes.ok || fetchRes.piSet.size === 0) {
      return {
        payout_id: payoutId,
        reconciled_count: 0,
        results: [],
        skipped_reason: fetchRes.ok ? 'no_matching_charge_transactions_in_payout' : 'stripe_balance_tx_lookup_failed',
      };
    }
    matchedPis = fetchRes.piSet;
  } else if (Array.isArray(payoutObj?.matched_order_ids) && process.env.ALLOW_LOCAL_ERP_TEST_WEBHOOK === '1') {
    for (const oid of payoutObj.matched_order_ids) matchedPis.add(`ORDER:${oid}`);
    allowExplicitTestOrders = true;
  } else if (!stripeKey) {
    return { payout_id: payoutId, reconciled_count: 0, results: [], skipped_reason: 'stripe_key_not_configured' };
  }

  const results = [];
  for (const order of Array.isArray(orders) ? orders : []) {
    if (!order || order.auto_dispatch_blocked) continue;
    if (
      order.status === 'REFUNDED_CLAWBACK' ||
      order.status === 'DISPUTED_CHARGEBACK' ||
      order.status === 'CANCELLED'
    ) {
      continue;
    }
    const isHeld =
      order.settlement_status === 'AWAITING_STRIPE_SETTLEMENT' ||
      order.settlement_status === 'SETTLED_DISPATCH_RETRY';
    if (!isHeld) continue;

    const oid = getOrderIdSafe(order);
    const pi = String(order.stripe_payment_intent_id || '').trim();
    const matchesExactPayout =
      (pi && matchedPis.has(pi)) ||
      (oid && matchedPis.has(`ORDER:${oid}`));

    if (!matchesExactPayout && !allowExplicitTestOrders) continue;
    if (allowExplicitTestOrders && !matchesExactPayout) continue;

    order.stripe_payout_id = payoutId;
    order.stripe_payout_settled_at = nowIso;
    const res = await dispatchSettledOrderToSupplier(order, { brandConfig, emailService, now });
    results.push({ order_id: oid, ...res });
  }

  return {
    payout_id: payoutId,
    reconciled_count: results.length,
    results,
  };
}

export function verifySupplierTrackingWebhookSignature(rawBuf, sigHeader, tsHeader, secret) {
  if (!isRealCred(secret)) return { ok: false, status: 401, error: 'SUPPLIER_ERP_HMAC_SECRET not configured.' };
  if (!Buffer.isBuffer(rawBuf) || !rawBuf.length || !sigHeader) {
    return { ok: false, status: 400, error: 'Missing raw webhook body or X-GusPro-Signature header.' };
  }
  const headerTs = tsHeader ? Number(tsHeader) : 0;
  let sigTs = 0;
  const v1Sigs = [];
  for (const part of String(sigHeader).split(',')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't' && !sigTs) sigTs = Number(v);
    if (k === 'v1' && v) v1Sigs.push(v);
  }
  if (headerTs > 0 && sigTs > 0 && headerTs !== sigTs) {
    return { ok: false, status: 400, error: 'Mismatched supplier webhook timestamp headers.' };
  }
  const ts = sigTs || headerTs;
  const ageSec = Math.abs(Math.floor(Date.now() / 1000) - ts);
  if (!Number.isFinite(ts) || ts <= 0 || ageSec > 300 || v1Sigs.length === 0) {
    return { ok: false, status: 400, error: 'Invalid or expired supplier webhook signature timestamp.' };
  }
  const expected = crypto.createHmac('sha256', secret.trim()).update(`${ts}.${rawBuf.toString('utf8')}`, 'utf8').digest('hex');
  const expBuf = Buffer.from(expected, 'utf8');
  const valid = v1Sigs.some((s) => {
    const sb = Buffer.from(s, 'utf8');
    return sb.length === expBuf.length && crypto.timingSafeEqual(sb, expBuf);
  });
  if (!valid) {
    return { ok: false, status: 400, error: 'Invalid supplier webhook HMAC signature.' };
  }
  return { ok: true, timestamp: ts };
}

export async function syncCjTrackingForOrders({ orders = [], emailService = null, locale = 'pt-BR', now = new Date() } = {}) {
  const token = await getCjAccessToken();
  if (!token) return { checked: 0, updated_orders: [] };
  const isPt = String(locale || 'pt-BR').toLowerCase().startsWith('pt');

  const candidates = (Array.isArray(orders) ? orders : []).filter(
    (o) =>
      o &&
      !o.auto_dispatch_blocked &&
      ['CJ_DROPSHIPPING_WALLET_API', 'CJ_DROPSHIPPING_CARD_PAY_QUEUE'].includes(String(o.supplier_provider || '')) &&
      o.supplier_order_id &&
      !o.tracking_code &&
      !['REFUNDED_CLAWBACK', 'CANCELLED', 'DELIVERED'].includes(String(o.status || ''))
  );
  const updatedOrders = [];
  const nowIso = now.toISOString();

  for (const order of candidates.slice(0, 25)) {
    try {
      const url = `https://developers.cjdropshipping.com/api2.0/v1/shopping/order/getOrderDetail?orderId=${encodeURIComponent(
        order.supplier_order_id
      )}`;
      const r = await fetch(url, {
        headers: { 'CJ-Access-Token': token },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      const d = await r.json().catch(() => ({}));
      const trackNum = String(d?.data?.trackNumber || d?.data?.trackingNumber || '').trim();
      const logistic = String(
        d?.data?.logisticName || order.supplier_logistic_name || (isPt ? 'CJ Packet Rastreado' : 'CJ Tracked Express')
      ).trim();
      if (r.ok && d?.result && trackNum) {
        order.tracking_code = trackNum;
        order.carrier_tracking_code = trackNum;
        order.carrier = logistic;
        order.tracking_url = isPt
          ? `https://t.17track.net/pt#nums=${encodeURIComponent(trackNum)}`
          : `https://t.17track.net/en#nums=${encodeURIComponent(trackNum)}`;
        order.shipping_status = 'IN_TRANSIT';
        order.status = 'SHIPPED';
        order.fulfillment_status = 'SHIPPED';
        if (isPt) {
          order.fulfillment_status_label_pt = `Enviado com Rastreio (${trackNum})`;
        } else {
          order.fulfillment_status_label = `Shipped with Tracking (${trackNum})`;
        }
        order.shipped_at = order.shipped_at || nowIso;
        order.updated_at = nowIso;
        updatedOrders.push({ order_id: getOrderIdSafe(order), tracking_code: trackNum, carrier: logistic });
        if (emailService && typeof emailService.sendShippingUpdate === 'function') {
          emailService
            .sendShippingUpdate(order, {
              trackingCode: trackNum,
              carrier: logistic,
              trackingUrl: order.tracking_url,
            })
            .catch(() => {});
        }
      }
    } catch {
      // Non-fatal per-order tracking poll error
    }
  }
  return { checked: candidates.length, updated_orders: updatedOrders };
}

export async function syncPrintfulTrackingForOrders({ orders = [], emailService = null, now = new Date() } = {}) {
  const pfToken = isRealCred(process.env.PRINTFUL_API_TOKEN) ? process.env.PRINTFUL_API_TOKEN.trim() : '';
  if (!pfToken) return { checked: 0, updated_orders: [] };

  const pfHeaders = { Authorization: `Bearer ${pfToken}` };
  const pfStoreId = isRealCred(process.env.PRINTFUL_STORE_ID) ? process.env.PRINTFUL_STORE_ID.trim() : '';
  if (pfStoreId) pfHeaders['X-PF-Store-Id'] = pfStoreId;

  const candidates = (Array.isArray(orders) ? orders : []).filter(
    (o) =>
      o &&
      !o.auto_dispatch_blocked &&
      o.supplier_provider === 'PRINTFUL_AUTOPILOT_API' &&
      (o.printful_order_numeric_id || o.supplier_order_id) &&
      !o.tracking_code &&
      !['REFUNDED_CLAWBACK', 'CANCELLED', 'DELIVERED'].includes(String(o.status || ''))
  );
  const updatedOrders = [];
  const nowIso = now.toISOString();

  for (const order of candidates.slice(0, 25)) {
    try {
      const pfId = order.printful_order_numeric_id || String(order.supplier_order_id || '').replace(/^PF-/i, '');
      if (!pfId) continue;
      const r = await fetch(`https://api.printful.com/orders/${encodeURIComponent(pfId)}`, {
        headers: pfHeaders,
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      const d = await r.json().catch(() => ({}));
      const shipments = Array.isArray(d?.result?.shipments) ? d.result.shipments : [];
      const ship = shipments.find((s) => s?.tracking_number) || shipments[0];
      const trackNum = String(ship?.tracking_number || '').trim();
      const carrier = String(ship?.carrier || ship?.service || 'Printful International Tracked').trim();
      const trackUrl =
        String(ship?.tracking_url || '').trim() ||
        (trackNum ? `https://t.17track.net/pt#nums=${encodeURIComponent(trackNum)}` : '');
      if (r.ok && trackNum) {
        order.tracking_code = trackNum;
        order.carrier_tracking_code = trackNum;
        order.carrier = carrier;
        order.tracking_url = trackUrl;
        order.shipping_status = 'IN_TRANSIT';
        order.status = 'SHIPPED';
        order.fulfillment_status = 'SHIPPED';
        order.fulfillment_status_label_pt = `Enviado com Rastreio (${trackNum})`;
        order.shipped_at = order.shipped_at || nowIso;
        order.updated_at = nowIso;
        updatedOrders.push({ order_id: getOrderIdSafe(order), tracking_code: trackNum, carrier });
        if (emailService && typeof emailService.sendShippingUpdate === 'function') {
          emailService
            .sendShippingUpdate(order, {
              trackingCode: trackNum,
              carrier,
              trackingUrl: trackUrl,
            })
            .catch(() => {});
        }
      }
    } catch {
      // Non-fatal per-order tracking poll error
    }
  }
  return { checked: candidates.length, updated_orders: updatedOrders };
}

export function summarizePayoutFulfillmentQueue(orders = []) {
  const realOrders = (Array.isArray(orders) ? orders : []).filter((o) => o && o.payment_verified !== false);
  const awaiting = [];
  const autoDispatched = [];
  const readyManual = [];
  const aborted = [];
  const retry = [];

  for (const o of realOrders) {
    const st = String(o.settlement_status || '');
    if (st === 'AWAITING_STRIPE_SETTLEMENT') awaiting.push(o);
    else if (st === 'SETTLED_AUTO_DISPATCHED') autoDispatched.push(o);
    else if (st === 'SETTLED_READY_FOR_DISPATCH') readyManual.push(o);
    else if (st === 'ABORTED_BEFORE_DISPATCH') aborted.push(o);
    else if (st === 'SETTLED_DISPATCH_RETRY') retry.push(o);
  }

  return {
    connectors: getSupplierConnectorsStatus(),
    counts: {
      awaiting_settlement: awaiting.length,
      auto_dispatched: autoDispatched.length,
      settled_ready_manual: readyManual.length,
      dispatch_retry: retry.length,
      aborted_before_dispatch: aborted.length,
    },
    queue: [...retry, ...readyManual, ...awaiting, ...autoDispatched, ...aborted].slice(0, 60).map((o) => ({
      order_id: getOrderIdSafe(o),
      customer_email: o.customer_email || o.buyer_email || '',
      total_amount: Number(o.total_charged_brl ?? o.total_paid ?? o.total ?? o.total_brl ?? o.total_usd ?? 0),
      settlement_status: o.settlement_status || 'LEGACY',
      fulfillment_status: o.fulfillment_status || o.status || '',
      estimated_settlement_at: o.estimated_settlement_at || null,
      stripe_payout_id: o.stripe_payout_id || null,
      stripe_payout_settled_at: o.stripe_payout_settled_at || null,
      supplier_provider: o.supplier_provider || null,
      supplier_order_id: o.supplier_order_id || null,
      supplier_dispatch_error: o.supplier_dispatch_error || null,
      tracking_code: o.tracking_code || o.carrier_tracking_code || null,
      created_at: o.created_at || o.paid_at || null,
    })),
  };
}

import crypto from 'node:crypto';

/**
 * Payout-Settled Auto-Fulfillment Engine (Shared Across All 6 GusPro Boutiques — Excluded: AU)
 *
 * Flow:
 * 1. Customer pays via Stripe -> order enters `AWAITING_STRIPE_SETTLEMENT` (3–5 business day hold).
 *    Zero upfront card spend; zero supplier purchase triggered yet.
 * 2. If customer cancels or disputes before Stripe payout clears (`charge.refunded` / `charge.dispute.created` / pre-ship RMA),
 *    order locks to `ABORTED_BEFORE_DISPATCH` (`auto_dispatch_blocked = true`) -> $0 product cost lost.
 * 3. When Stripe fires `payout.paid` (real money settled into merchant bank/wallet),
 *    engine reconciles covered orders and automatically triggers the configured official supplier REST API
 *    (CJ Dropshipping Wallet API or Signed Bling/Tiny/ERP/Zendrop Webhook), or flags `SETTLED_READY_FOR_DISPATCH`
 *    and sends a "Payout Cleared — Safe to Fulfill" admin alert if no API credential is configured for that SKU.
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

function isSafeHttpsWebhookUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:' && !(process.env.ALLOW_LOCAL_ERP_TEST_WEBHOOK === '1' && u.protocol === 'http:' && u.hostname === '127.0.0.1')) {
      return false;
    }
    if (process.env.ALLOW_LOCAL_ERP_TEST_WEBHOOK !== '1') {
      const host = u.hostname.toLowerCase();
      if (
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '::1' ||
        host.startsWith('10.') ||
        host.startsWith('192.168.') ||
        host.startsWith('169.254.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(host)
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function getSupplierConnectorsStatus() {
  const stripeWebhookReady = isRealCred(process.env.STRIPE_WEBHOOK_SECRET);
  const stripeApiReady = isRealCred(process.env.STRIPE_SECRET_KEY);
  const cjWalletReady = isRealCred(process.env.CJ_ACCESS_TOKEN) || isRealCred(process.env.CJ_API_KEY);
  const erpWebhookUrl = String(process.env.SUPPLIER_ERP_WEBHOOK_URL || '').trim();
  const erpWebhookReady = Boolean(erpWebhookUrl && isSafeHttpsWebhookUrl(erpWebhookUrl));
  const erpHmacReady = isRealCred(process.env.SUPPLIER_ERP_HMAC_SECRET);

  return {
    stripe_payout_webhook_ready: stripeWebhookReady,
    stripe_api_reconcile_ready: stripeApiReady,
    cj_dropshipping_wallet_ready: cjWalletReady,
    erp_webhook_ready: erpWebhookReady,
    erp_hmac_signed: erpHmacReady,
    auto_dispatch_mode: cjWalletReady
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
        'Cancelado/Estornado antes do Despacho ao Fornecedor (R$ 0 em custo de produto)';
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
      country: ship.country || (brandConfig.locale === 'pt-BR' ? 'BR' : 'US'),
    },
    items: items.map((it) => ({
      product_id: it.product_id || it.id || '',
      sku: it.sku || it.product_id || it.id || '',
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

  // Adapter 1: Official CJ Dropshipping REST API v2 (auto-pays from pre-funded CJ Wallet via payType=2)
  const cjToken = isRealCred(process.env.CJ_ACCESS_TOKEN) ? process.env.CJ_ACCESS_TOKEN.trim() : '';
  const cjItems = payload.items.filter((it) => Boolean(it.cj_variant_id));
  if (cjToken && cjItems.length === payload.items.length && cjItems.length > 0) {
    try {
      const cjBody = {
        orderNumber: orderId,
        shippingZip: payload.shipping_address.postal_code,
        shippingCountryCode: payload.shipping_address.country,
        shippingCountry: payload.shipping_address.country,
        shippingProvince: payload.shipping_address.state,
        shippingCity: payload.shipping_address.city,
        shippingAddress: [payload.shipping_address.street, payload.shipping_address.number, payload.shipping_address.complement].filter(Boolean).join(', '),
        shippingCustomerName: payload.shipping_address.full_name,
        shippingPhone: payload.shipping_address.phone,
        email: payload.customer_email,
        payType: 2, // Auto-pay from pre-funded CJ Wallet balance
        products: cjItems.map((it) => ({ vid: it.cj_variant_id, quantity: it.quantity })),
      };
      const r = await fetch('https://developers.cjdropshipping.com/api2.0/v1/shopping/order/createOrderV2', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'CJ-Access-Token': cjToken,
        },
        body: JSON.stringify(cjBody),
        signal: AbortSignal.timeout(15000),
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok && data?.result && data?.data?.orderId) {
        order.settlement_status = 'SETTLED_AUTO_DISPATCHED';
        order.fulfillment_status = 'AUTO_DISPATCHED_TO_SUPPLIER';
        order.supplier_provider = 'CJ_DROPSHIPPING_WALLET_API';
        order.supplier_order_id = String(data.data.orderId);
        order.supplier_dispatched_at = nowIso;
        order.supplier_dispatch_error = null;
        if (isPt) {
          order.fulfillment_status_label_pt = `Compensado & Pedido Enviado Automaticamente ao Fornecedor (${order.supplier_order_id})`;
        } else {
          order.fulfillment_status_label = `Payout Settled & Auto-Dispatched to Supplier (${order.supplier_order_id})`;
        }
        order.updated_at = nowIso;
        return { ok: true, provider: 'CJ_DROPSHIPPING_WALLET_API', supplier_order_id: order.supplier_order_id };
      }
      order.supplier_dispatch_error = String(data?.message || `CJ API HTTP ${r.status}`).slice(0, 220);
    } catch (err) {
      order.supplier_dispatch_error = String(err?.message || 'cj_network_error').slice(0, 220);
    }
  }

  // Adapter 2: Official Signed ERP / Dropship Wallet Webhook (Bling ERP, Tiny ERP, Zendrop, Supliful, Make/n8n)
  const erpUrl = String(process.env.SUPPLIER_ERP_WEBHOOK_URL || '').trim();
  if (erpUrl && isSafeHttpsWebhookUrl(erpUrl)) {
    try {
      const bodyStr = JSON.stringify(payload);
      const headers = { 'Content-Type': 'application/json' };
      const hmacSecret = isRealCred(process.env.SUPPLIER_ERP_HMAC_SECRET)
        ? process.env.SUPPLIER_ERP_HMAC_SECRET.trim()
        : '';
      if (hmacSecret) {
        const ts = Math.floor(Date.now() / 1000);
        const sig = crypto.createHmac('sha256', hmacSecret).update(`${ts}.${bodyStr}`, 'utf8').digest('hex');
        headers['X-GusPro-Timestamp'] = String(ts);
        headers['X-GusPro-Signature'] = `t=${ts},v1=${sig}`;
      }
      const r = await fetch(erpUrl, {
        method: 'POST',
        headers,
        body: bodyStr,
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

  // Adapter 3 (Fail-Safe Ready Queue): Payout HAS cleared in Stripe, but no automated supplier API key is set yet.
  // Never invent fake tracking — flip to SETTLED_READY_FOR_DISPATCH & email founder immediately so funds are 100% cleared first.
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
  if (!payoutId || !stripeKey) return piSet;
  try {
    const url = `https://api.stripe.com/v1/balance_transactions?payout=${encodeURIComponent(payoutId)}&limit=100&expand[]=data.source`;
    const r = await fetch(url, {
      headers: { Authorization: `Bearer ${stripeKey}` },
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) return piSet;
    const data = await r.json().catch(() => ({}));
    for (const tx of Array.isArray(data?.data) ? data.data : []) {
      const src = tx?.source;
      if (typeof src === 'object' && src) {
        if (src.payment_intent) piSet.add(String(src.payment_intent));
        if (src.id) piSet.add(String(src.id));
        if (src.metadata?.order_id) piSet.add(`ORDER:${src.metadata.order_id}`);
      }
    }
  } catch {
    // Non-fatal fallback uses payout arrival cutoff
  }
  return piSet;
}

export async function reconcileStripePayoutAndAutoDispatch({
  orders = [],
  payoutObj = null,
  brandConfig,
  emailService,
  now = new Date(),
} = {}) {
  const nowIso = now.toISOString();
  const payoutId = String(payoutObj?.id || `po_sync_${Date.now()}`);
  const arrivalUnix = Number(payoutObj?.arrival_date || 0);
  const arrivalCutoffMs = arrivalUnix > 0 ? arrivalUnix * 1000 : now.getTime();
  const stripeKey = isRealCred(process.env.STRIPE_SECRET_KEY) ? process.env.STRIPE_SECRET_KEY.trim() : '';

  const matchedPis = payoutObj?.id && stripeKey
    ? await fetchSettledPaymentIntentsForPayout(payoutObj.id, stripeKey)
    : new Set();

  const results = [];
  for (const order of Array.isArray(orders) ? orders : []) {
    if (!order || order.auto_dispatch_blocked) continue;
    if (order.status === 'REFUNDED_CLAWBACK' || order.status === 'CANCELLED') continue;
    const isHeld =
      order.settlement_status === 'AWAITING_STRIPE_SETTLEMENT' ||
      order.settlement_status === 'SETTLED_DISPATCH_RETRY';
    if (!isHeld) continue;

    const oid = getOrderIdSafe(order);
    const pi = String(order.stripe_payment_intent_id || '').trim();
    const paidAtMs = Date.parse(order.payment_verified_at || order.paid_at || order.created_at || '');
    const estMs = Date.parse(order.estimated_settlement_at || '');

    const matchesExactPayout =
      (pi && matchedPis.has(pi)) ||
      (oid && matchedPis.has(`ORDER:${oid}`));

    // If Stripe API returned exact balance transactions for this payout, match strictly against them.
    // Otherwise (e.g., webhook arrival without live key or manual sync), settle orders whose payout arrival/window elapsed.
    const matchesByCutoff =
      matchedPis.size === 0 &&
      ((Number.isFinite(paidAtMs) && paidAtMs <= arrivalCutoffMs) ||
        (Number.isFinite(estMs) && estMs <= now.getTime()));

    if (!matchesExactPayout && !matchesByCutoff) continue;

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
  let ts = Number(tsHeader || 0);
  const v1Sigs = [];
  for (const part of String(sigHeader).split(',')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't' && !ts) ts = Number(v);
    if (k === 'v1' && v) v1Sigs.push(v);
  }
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
  return { ok: true };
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
      total_amount: Number(o.total_paid ?? o.total ?? o.total_brl ?? o.total_usd ?? 0),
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

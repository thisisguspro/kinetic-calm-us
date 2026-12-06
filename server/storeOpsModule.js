import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  reconcileStripePayoutAndAutoDispatch,
  dispatchSettledOrderToSupplier,
  abortOrderBeforeDispatch,
  getCjWalletBalance,
  summarizePayoutFulfillmentQueue,
  syncCjTrackingForOrders,
  syncPrintfulTrackingForOrders,
  verifySupplierTrackingWebhookSignature,
} from './payoutFulfillmentEngine.js';

const PROFILE = {
  "slug": "sensory-haven-us",
  "brand": "Kinetic Calm",
  "locale": "en-US",
  "currency": "USD",
  "return_days": 30,
  "carrier_default": "CJPacket US Tracked / USPS Ground",
  "shipping_estimate": "3–5 business days Stripe settlement + 7–15 business days tracked US delivery",
  "free_shipping_note": "Tracked US delivery with protective packaging and 30-day FTC satisfaction guarantee.",
  "customs_note": "Direct items follow CPSIA & ASTM F963 general-wellness material standards and ship tracked to your US address.",
  "returns_note": "30-Day US satisfaction return or exchange under FTC guidelines. Defective hardware sliders or torn silicone tools are replaced at zero cost.",
  "faqs": [
    {
      "id": "f-track",
      "category": "Orders & Tracking",
      "q": "How do I look up my shipment without signing in?",
      "a": "Orders confirm strictly after Stripe payment succeeds. We observe a transparent 3–5 business day Stripe settlement & order verification window prior to automated supplier dispatch, after which carrier tracking is emailed immediately."
    },
    {
      "id": "f-cancel",
      "category": "Returns & Pre-Ship Cancel",
      "q": "How do cancellations and 30-day returns work?",
      "a": "Orders not yet shipped can be cancelled directly for an instant Stripe refund. Delivered items qualify for a 30-day return or exchange RMA."
    },
    {
      "id": "f-safety",
      "category": "Safety & General Wellness",
      "q": "Are Kinetic Calm products medical devices?",
      "a": "No. Kinetic Calm instruments are general-wellness tactile focus tools engineered to ASTM F963/CPSIA material standards for ages 14+ unless labeled."
    }
  ]
};

function normalizeEmailSafe(raw) {
  return String(raw || '').normalize('NFKC').trim().toLowerCase().slice(0, 128);
}

function isValidEmail(raw) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalizeEmailSafe(raw));
}

function timingSafeTokenMatch(provided, expected) {
  const a = String(provided || '').trim();
  const b = String(expected || '').trim();
  if (!a || !b || b.length < 16) return false;
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

function endOfDayBrazilMs(isoDateStr, addDays = 0) {
  const ts = Date.parse(isoDateStr);
  if (Number.isNaN(ts)) return NaN;
  // Convert to BRT (UTC-3), compute end of calendar day (23:59:59.999 BRT = 02:59:59.999 UTC next day)
  const brtDate = new Date(ts - 3 * 3600 * 1000);
  const endUtc = Date.UTC(
    brtDate.getUTCFullYear(),
    brtDate.getUTCMonth(),
    brtDate.getUTCDate() + addDays,
    26,
    59,
    59,
    999
  );
  return endUtc;
}

function defaultOpsState() {
  return {
    rmas: [],
    support_tickets: [],
    alerts: [],
    reviews: [],
    wishlists: {},
  };
}

export function registerStoreOpsRoutes(app, deps) {
  const {
    dataDir,
    requireAuth,
    requireAdmin,
    requireStaff = requireAdmin,
    isAdminUser = () => false,
    getCatalog,
    emailService,
    getOrdersList,
    findOrderById,
    saveOrderMutation,
    refundOrderWithClawback,
    getOrderStatusMeta,
    checkUserDeliveredProduct,
  } = deps;

  const isPt = PROFILE.locale === 'pt-BR';
  const opsPath = path.join(dataDir, 'store_ops.json');
  fs.mkdirSync(dataDir, { recursive: true });

  const MAX_RATE_KEYS = 5000;
  const opsRateBuckets = new Map();
  const recipientCooldowns = new Map();
  const seenSupplierWebhooks = new Map();

  setInterval(() => {
    const now = Date.now();
    for (const [k, rec] of opsRateBuckets.entries()) {
      if (now - rec.start > 120_000) opsRateBuckets.delete(k);
    }
    for (const [k, ts] of recipientCooldowns.entries()) {
      if (now - ts > 15 * 60_000) recipientCooldowns.delete(k);
    }
    for (const [k, ts] of seenSupplierWebhooks.entries()) {
      if (now - ts > 600_000) seenSupplierWebhooks.delete(k);
    }
  }, 60_000).unref();

  function opsRateLimiter(maxRequests = 40, windowMs = 60000) {
    return (req, res, next) => {
      const ip = req.ip || req.socket?.remoteAddress || '127.0.0.1';
      const routeKey = String(req.route?.path || req.baseUrl || req.path || '').slice(0, 80);
      const key = `${routeKey}:${ip}`;
      const now = Date.now();
      if (opsRateBuckets.size >= MAX_RATE_KEYS && !opsRateBuckets.has(key)) {
        const oldestKey = opsRateBuckets.keys().next().value;
        if (oldestKey) opsRateBuckets.delete(oldestKey);
      }
      const rec = opsRateBuckets.get(key);
      if (!rec || now - rec.start >= windowMs) {
        opsRateBuckets.set(key, { start: now, count: 1 });
        return next();
      }
      rec.count += 1;
      if (rec.count > maxRequests) {
        return res.status(429).json({
          error: isPt
            ? 'Muitas solicitações seguidas. Aguarde alguns segundos.'
            : 'Too many requests in a short window. Please wait a few seconds.',
        });
      }
      return next();
    };
  }

  function checkRecipientCooldown(action, email, cooldownMs = 5 * 60_000) {
    const key = `${action}:${normalizeEmailSafe(email)}`;
    const now = Date.now();
    const prev = recipientCooldowns.get(key) || 0;
    if (now - prev < cooldownMs) return false;
    if (recipientCooldowns.size >= 2000) {
      const oldestKey = recipientCooldowns.keys().next().value;
      if (oldestKey) recipientCooldowns.delete(oldestKey);
    }
    recipientCooldowns.set(key, now);
    return true;
  }

  function readOps() {
    try {
      if (!fs.existsSync(opsPath)) return defaultOpsState();
      const parsed = JSON.parse(fs.readFileSync(opsPath, 'utf8'));
      return {
        rmas: Array.isArray(parsed.rmas) ? parsed.rmas : [],
        support_tickets: Array.isArray(parsed.support_tickets) ? parsed.support_tickets : [],
        alerts: Array.isArray(parsed.alerts) ? parsed.alerts : [],
        reviews: Array.isArray(parsed.reviews) ? parsed.reviews : [],
        wishlists: parsed.wishlists && typeof parsed.wishlists === 'object' ? parsed.wishlists : {},
      };
    } catch {
      return defaultOpsState();
    }
  }

  function writeOps(state) {
    fs.mkdirSync(dataDir, { recursive: true });
    const payload = JSON.stringify(state, null, 2);
    const tmp = `${opsPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    fs.writeFileSync(tmp, payload, 'utf8');
    try {
      fs.renameSync(tmp, opsPath);
    } catch {
      fs.writeFileSync(opsPath, payload, 'utf8');
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  function formatMoney(amount) {
    const num = Number(amount || 0);
    return PROFILE.currency === 'BRL' ? `R$ ${num.toFixed(2).replace('.', ',')}` : `$${num.toFixed(2)}`;
  }

  function buildOrderTimeline(meta) {
    const steps = [
      {
        key: 'PAID',
        label: isPt ? 'Pagamento Confirmado no Stripe' : 'Payment Verified',
        done: Boolean(meta.isPaid),
        timestamp: meta.paidAt || meta.createdAt || null,
      },
      {
        key: 'SETTLEMENT',
        label: isPt ? 'Compensação Bancária (3–5 dias úteis) & Liberação Logística' : 'Settlement & Fulfillment Dispatch',
        done: Boolean(meta.isSettledOrDispatched || meta.isShipped || meta.isDelivered),
        timestamp: meta.settledAt || meta.dispatchedAt || null,
      },
      {
        key: 'SHIPPED',
        label: isPt ? 'Despachado / Em Trânsito' : 'Shipped / In Transit',
        done: Boolean(meta.isShipped || meta.isDelivered),
        timestamp: meta.shippedAt || null,
      },
      {
        key: 'DELIVERED',
        label: isPt ? 'Entregue ao Destinatário' : 'Delivered',
        done: Boolean(meta.isDelivered),
        timestamp: meta.deliveredAt || null,
      },
    ];
    if (meta.isCancelledOrRefunded) {
      steps.push({
        key: 'CLOSED',
        label: isPt ? 'Cancelado / Reembolsado' : 'Cancelled / Refunded',
        done: true,
        timestamp: meta.refundedAt || meta.updatedAt || null,
      });
    }
    return steps;
  }

  function buildCarrierTrackingUrl(carrier, code, existingUrl = null) {
    if (existingUrl && /^https:\/\//i.test(String(existingUrl))) return String(existingUrl);
    const c = String(code || '').trim();
    if (!c) return null;
    const lc = String(carrier || '').toLowerCase();
    if (lc.includes('ups')) return `https://www.ups.com/track?tracknum=${encodeURIComponent(c)}`;
    if (lc.includes('fedex')) return `https://www.fedex.com/fedextrack/?trknbr=${encodeURIComponent(c)}`;
    if (lc.includes('usps')) return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${encodeURIComponent(c)}`;
    if (lc.includes('correios')) return `https://rastreamento.correios.com.br/app/index.php?objetos=${encodeURIComponent(c)}`;
    return null;
  }

  function isAuthorizedForOrderAction(req, order, meta, suppliedEmail, suppliedToken) {
    const authedUser = req.isAuthenticated?.() && req.user?.id ? req.user : null;
    if (authedUser) {
      if (isAdminUser(authedUser)) return true;
      if (order.user_id && order.user_id === authedUser.id) return true;
      // If a user later logged in with the exact Google email used on their guest checkout order
      if (order.is_guest_order && normalizeEmailSafe(authedUser.email) === meta.buyerEmail) return true;
    }
    // Guest order action requires matching email + cryptographic order_access_token
    if (order.is_guest_order && order.guest_access_token) {
      return Boolean(
        suppliedEmail &&
          suppliedEmail === meta.buyerEmail &&
          timingSafeTokenMatch(suppliedToken, order.guest_access_token)
      );
    }
    return false;
  }

  // 1. Public Categorized Help Center, Searchable FAQ & Shipping Policy
  app.get('/api/store-ops/help-content', (_req, res) => {
    res.json({
      ok: true,
      brand: PROFILE.brand,
      locale: PROFILE.locale,
      currency: PROFILE.currency,
      return_window_days: PROFILE.return_days,
      shipping_policy: {
        carrier_default: PROFILE.carrier_default,
        estimated_delivery: PROFILE.shipping_estimate,
        shipping_protection: PROFILE.free_shipping_note,
        customs_and_duties: PROFILE.customs_note,
        returns_guarantee: PROFILE.returns_note,
      },
      faqs: PROFILE.faqs,
    });
  });

  // 2. Public Self-Service Order Tracking (Confirmed Orders Only — Uniform 404 on mismatch)
  app.post('/api/orders/track', opsRateLimiter(30, 60000), (req, res) => {
    const orderId = String(req.body?.order_id || '').trim().slice(0, 64);
    const email = normalizeEmailSafe(req.body?.email);
    if (!orderId || !isValidEmail(email)) {
      return res.status(400).json({
        error: isPt
          ? 'Informe um código de pedido e e-mail válidos.'
          : 'Please provide both a valid Order ID and email address.',
      });
    }

    const order = findOrderById(orderId);
    if (!order) {
      return res.status(404).json({
        error: isPt
          ? 'Pedido confirmado não encontrado para este código e e-mail.'
          : 'No confirmed order matched that Order ID and email.',
      });
    }

    const meta = getOrderStatusMeta(order);
    if (meta.isUnpaidDraft || !meta.buyerEmail || meta.buyerEmail !== email) {
      return res.status(404).json({
        error: isPt
          ? 'Pedido confirmado não encontrado para este código e e-mail.'
          : 'No confirmed order matched that Order ID and email.',
      });
    }

    const ops = readOps();
    const orderRmas = ops.rmas
      .filter((r) => r.order_id === meta.orderId)
      .map((r) => ({
        rma_id: r.rma_id,
        type: r.type,
        status: r.status,
        created_at: r.created_at,
        updated_at: r.updated_at,
      }));

    return res.json({
      ok: true,
      order: {
        order_id: meta.orderId,
        status: meta.status,
        status_label: meta.statusLabel,
        carrier: meta.carrier || PROFILE.carrier_default,
        tracking_code: meta.trackingCode || null,
        tracking_url: buildCarrierTrackingUrl(meta.carrier, meta.trackingCode, order.tracking_url),
        shipping_estimate: PROFILE.shipping_estimate,
        estimated_window_days: PROFILE.return_days,
        created_at: meta.createdAt,
        shipped_at: meta.shippedAt,
        delivered_at: meta.deliveredAt,
        can_cancel_pre_ship: Boolean(meta.isPreShipment && !meta.isCancelledOrRefunded),
        can_request_return: Boolean((meta.isShipped || meta.isDelivered) && !meta.isCancelledOrRefunded),
        items: meta.items,
        total_amount: meta.totalAmount,
        total_formatted: formatMoney(meta.totalAmount),
        gift_options: meta.giftOptions || null,
        shipping_city_region: meta.shippingCityRegion || null,
        timeline: buildOrderTimeline(meta),
        rmas: orderRmas,
      },
    });
  });

  // 3. Self-Service Returns / Cancel / Warranty (Strict Owner or Guest Access Token)
  app.get('/api/orders/rma', opsRateLimiter(30, 60000), requireAuth, (req, res) => {
    const orderId = String(req.query?.order_id || '').trim().slice(0, 64);
    const ops = readOps();
    const mine = ops.rmas.filter(
      (r) =>
        (r.user_id && r.user_id === req.currentUser.id) ||
        r.email === normalizeEmailSafe(req.currentUser.email)
    );
    return res.json({ ok: true, rmas: orderId ? mine.filter((r) => r.order_id === orderId) : mine });
  });

  app.post('/api/orders/rma', opsRateLimiter(20, 60000), async (req, res, next) => {
    try {
      const orderId = String(req.body?.order_id || '').trim().slice(0, 64);
      const suppliedEmail = normalizeEmailSafe(req.body?.email || req.user?.email || '');
      const suppliedToken = String(req.body?.order_access_token || '').trim().slice(0, 128);
      const rmaType = String(req.body?.type || 'RETURN').trim().toUpperCase();
      const reason = String(req.body?.reason || '').trim().slice(0, 800);
      const preferredResolution = String(
        req.body?.preferred_resolution || (rmaType === 'EXCHANGE' ? 'EXCHANGE_ITEM' : 'ORIGINAL_PAYMENT_REFUND')
      )
        .trim()
        .slice(0, 64);
      const exchangeVariant = String(req.body?.exchange_variant || '').trim().slice(0, 140);

      if (!orderId || !['CANCEL', 'RETURN', 'EXCHANGE', 'WARRANTY_DEFECT'].includes(rmaType) || reason.length < 3) {
        return res.status(400).json({
          error: isPt
            ? 'Informe código do pedido, tipo válido de solicitação e o motivo detalhado.'
            : 'Provide order_id, valid type, and detailed reason.',
        });
      }

      const order = findOrderById(orderId);
      const meta = order ? getOrderStatusMeta(order) : null;
      const authorized = order && meta && !meta.isUnpaidDraft && isAuthorizedForOrderAction(req, order, meta, suppliedEmail, suppliedToken);

      // Uniform 404 prevents Order ID existence oracle
      if (!authorized) {
        return res.status(404).json({
          error: isPt
            ? 'Pedido confirmado não encontrado ou sessão não autorizada. Se comprou com Google, entre na conta; se comprou como visitante, informe o código de segurança enviado no e-mail do pedido.'
            : 'Confirmed order not found or unauthorized.',
        });
      }

      if (meta.isCancelledOrRefunded) {
        return res.status(400).json({
          error: isPt ? 'Este pedido já foi cancelado ou estornado.' : 'This order has already been cancelled or refunded.',
        });
      }

      const ops = readOps();
      const duplicate = ops.rmas.find(
        (r) => r.order_id === meta.orderId && ['PENDING_REVIEW', 'APPROVED', 'REFUNDED_IMMEDIATELY'].includes(r.status)
      );
      if (duplicate) {
        return res.status(409).json({
          error: isPt
            ? `Já existe uma solicitação ativa (${duplicate.rma_id}) para este pedido.`
            : `An active request (${duplicate.rma_id}) already exists for this order.`,
        });
      }

      const now = new Date();
      const nowIso = now.toISOString();
      const rmaId = `RMA-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

      if (rmaType === 'CANCEL') {
        if (!meta.isPreShipment) {
          return res.status(400).json({
            error: isPt
              ? 'Este pedido já foi enviado ao fornecedor ou entrou em transporte; solicite Devolução ou Troca após o recebimento.'
              : 'This order has already been dispatched; please request a Return or Exchange instead.',
          });
        }
        const refundRes = await refundOrderWithClawback(order, nowIso);
        if (!refundRes.ok) {
          return res.status(502).json({
            error: refundRes.error || (isPt ? 'Falha ao processar estorno automático no Stripe.' : 'Unable to execute Stripe refund right now.'),
          });
        }
        // Only lock ABORTED_BEFORE_DISPATCH AFTER refund succeeds (fixes ReferenceError + prevents permanent lock on 502)
        saveOrderMutation(meta.orderId, (o) => {
          abortOrderBeforeDispatch(o, 'CUSTOMER_PRE_SHIP_CANCEL', { locale: PROFILE.locale });
        });

        const rmaRecord = {
          rma_id: rmaId,
          order_id: meta.orderId,
          user_id: order.user_id || req.user?.id || null,
          email: meta.buyerEmail,
          type: 'CANCEL',
          status: 'REFUNDED_IMMEDIATELY',
          reason,
          preferred_resolution: 'ORIGINAL_PAYMENT_REFUND',
          exchange_variant: null,
          refund_amount: meta.totalAmount,
          stripe_refund_id: refundRes.stripeRefundId || null,
          resolution_note: isPt
            ? 'Cancelamento pré-envio aprovado imediatamente com estorno integral pelo Stripe e restauração de saldo.'
            : 'Pre-shipment cancellation approved immediately with refund & loyalty balance restoration.',
          created_at: nowIso,
          updated_at: nowIso,
        };
        ops.rmas.unshift(rmaRecord);
        writeOps(ops);
        emailService.sendRmaStatusEmail(rmaRecord, order, { to: meta.buyerEmail }).catch(() => {});
        return res.status(201).json({ ok: true, rma: rmaRecord, refund: refundRes });
      }

      // CDC Arts. 18 & 26: WARRANTY_DEFECT honors 30d (non-durable) / 90d (durable) without brittle regex gating
      const isDefectWarranty = rmaType === 'WARRANTY_DEFECT';
      if (meta.deliveredAt && !isDefectWarranty) {
        const deadlineMs = endOfDayBrazilMs(meta.deliveredAt, PROFILE.return_days);
        if (!Number.isNaN(deadlineMs) && now.getTime() > deadlineMs) {
          return res.status(400).json({
            error: isPt
              ? `O prazo de arrependimento (${PROFILE.return_days} dias corridos) foi encerrado. Para defeito, vazamento ou avaria (CDC Arts. 18/26), selecione "Garantia Legal por Defeito ou Avaria".`
              : `The ${PROFILE.return_days}-day return window has closed. For defects, select Legal Warranty.`,
          });
        }
      }
      if (meta.deliveredAt && isDefectWarranty) {
        const hasDurable = (meta.items || []).some((it) => /bolsa|carteira|gua sha|acess/i.test(String(it.name || '')));
        const warrantyDays = hasDurable ? 90 : 30;
        const warrantyDeadlineMs = endOfDayBrazilMs(meta.deliveredAt, warrantyDays);
        if (!Number.isNaN(warrantyDeadlineMs) && now.getTime() > warrantyDeadlineMs) {
          return res.status(400).json({
            error: isPt
              ? `O prazo legal de garantia (${warrantyDays} dias) foi ultrapassado. Caso haja vício oculto (Art. 26, §3º CDC), abra um chamado em Fale Conosco.`
              : `Statutory warranty window (${warrantyDays} days) exceeded.`,
          });
        }
      }

      // Freeze 7-day Club Lune escrow immediately when any Return/Exchange/Warranty request is opened!
      saveOrderMutation(meta.orderId, (o) => {
        if (o.status !== 'REFUNDED_CLAWBACK' && o.status !== 'REFUNDED') {
          o.rma_status = 'PENDING_REVIEW';
          o.rma_id = rmaId;
          o.return_requested_at = o.return_requested_at || nowIso;
          o.return_reason = reason;
          o.updated_at = nowIso;
        }
      });

      const rmaRecord = {
        rma_id: rmaId,
        order_id: meta.orderId,
        user_id: order.user_id || req.user?.id || null,
        email: meta.buyerEmail,
        type: rmaType,
        status: 'PENDING_REVIEW',
        reason,
        preferred_resolution: preferredResolution,
        exchange_variant: exchangeVariant || null,
        refund_amount: null,
        stripe_refund_id: null,
        resolution_note: isPt
          ? 'Solicitação recebida pela equipe de atendimento para emissão de etiqueta de logística reversa gratuita (CDC).'
          : 'Request logged with concierge for return/exchange label review.',
        created_at: nowIso,
        updated_at: nowIso,
      };
      ops.rmas.unshift(rmaRecord);
      writeOps(ops);
      emailService.sendRmaStatusEmail(rmaRecord, order, { to: meta.buyerEmail }).catch(() => {});
      return res.status(201).json({ ok: true, rma: rmaRecord });
    } catch (err) {
      return next(err);
    }
  });

  // 4. Guest & Authenticated Support / Assistance Ticketing (with LGPD consent & anti-spam cooldown)
  app.post('/api/support/tickets', opsRateLimiter(12, 60000), (req, res) => {
    const name = String(req.body?.name || req.user?.name || '').trim().slice(0, 120);
    const email = normalizeEmailSafe(req.body?.email || req.user?.email || '');
    const orderId = String(req.body?.order_id || '').trim().slice(0, 64) || null;
    const topic = String(req.body?.topic || 'GENERAL').trim().slice(0, 64);
    const subject = String(req.body?.subject || topic).trim().slice(0, 140);
    const message = String(req.body?.message || '').trim().slice(0, 2000);
    const lgpdConsent = req.body?.lgpd_consent === true || Boolean(req.isAuthenticated?.() && req.user?.id);

    if (!name || !isValidEmail(email) || message.length < 5) {
      return res.status(400).json({
        error: isPt
          ? 'Informe nome, e-mail válido e sua mensagem (mínimo 5 caracteres).'
          : 'Please provide your name, a valid email, and a message (at least 5 characters).',
      });
    }
    if (!lgpdConsent) {
      return res.status(400).json({
        error: 'É necessário concordar com o aviso de privacidade LGPD para enviar sua mensagem.',
      });
    }

    const nowIso = new Date().toISOString();
    const ticket = {
      ticket_id: `SUP-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
      user_id: req.user?.id || null,
      name,
      email,
      order_id: orderId,
      topic,
      subject,
      message,
      lgpd_consent: true,
      status: 'OPEN',
      staff_reply: null,
      created_at: nowIso,
      updated_at: nowIso,
    };

    const ops = readOps();
    ops.support_tickets.unshift(ticket);
    if (ops.support_tickets.length > 500) ops.support_tickets = ops.support_tickets.slice(0, 500);
    writeOps(ops);

    if (checkRecipientCooldown('support', email, 2 * 60_000)) {
      emailService.sendSupportTicketEmail(ticket).catch(() => {});
    }

    return res.status(201).json({
      ok: true,
      ticket,
      sla_badge: isPt ? 'Prazo estimado de resposta: 1 a 2 dias úteis' : 'Estimated response: 1–2 business days',
    });
  });

  app.get('/api/support/tickets/my', requireAuth, (req, res) => {
    const userEmail = normalizeEmailSafe(req.currentUser?.email);
    const ops = readOps();
    const tickets = ops.support_tickets.filter(
      (t) => t.user_id === req.currentUser?.id || (userEmail && t.email === userEmail)
    );
    return res.json({ ok: true, tickets });
  });

  // 5. Back-in-Stock & Price-Drop Alerts (Catalog-Validated, Deduplicated & Unsubscribable under LGPD Art. 8 §5)
  app.post('/api/alerts/subscribe', opsRateLimiter(30, 60000), (req, res) => {
    const email = normalizeEmailSafe(req.body?.email || req.user?.email || '');
    const productId = String(req.body?.product_id || '').trim().slice(0, 80);
    const alertType = String(req.body?.alert_type || 'PRICE_DROP').trim().toUpperCase();
    if (!isValidEmail(email) || !productId || !['BACK_IN_STOCK', 'PRICE_DROP'].includes(alertType)) {
      return res.status(400).json({
        error: isPt ? 'E-mail, produto e tipo de alerta válidos são obrigatórios.' : 'Valid email, product_id, and alert_type are required.',
      });
    }
    const catalog = getCatalog() || [];
    const prod = catalog.find((p) => p.id === productId || p.sku === productId);
    if (!prod) {
      return res.status(404).json({ error: 'Produto não encontrado no catálogo oficial.' });
    }
    const ops = readOps();
    const existing = ops.alerts.find((a) => a.email === email && a.product_id === prod.id && a.alert_type === alertType);
    if (existing) {
      return res.status(200).json({ ok: true, already_subscribed: true, alert: existing });
    }
    const alert = {
      id: `alt-${crypto.randomBytes(4).toString('hex')}`,
      email,
      product_id: prod.id,
      product_name: prod.name,
      alert_type: alertType,
      status: 'ACTIVE',
      created_at: new Date().toISOString(),
    };
    ops.alerts.unshift(alert);
    if (ops.alerts.length > 2000) ops.alerts = ops.alerts.slice(0, 2000);
    writeOps(ops);
    return res.status(201).json({ ok: true, alert });
  });

  app.post('/api/alerts/unsubscribe', opsRateLimiter(20, 60000), (req, res) => {
    const email = normalizeEmailSafe(req.body?.email || req.user?.email || '');
    const productId = String(req.body?.product_id || '').trim().slice(0, 80);
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Informe um e-mail válido para cancelar os alertas.' });
    }
    const ops = readOps();
    const before = ops.alerts.length;
    ops.alerts = ops.alerts.filter(
      (a) => !(a.email === email && (!productId || a.product_id === productId))
    );
    const removed = before - ops.alerts.length;
    if (removed > 0) writeOps(ops);
    return res.json({ ok: true, removed });
  });

  // 6. Wishlist / Favorites Account Sync (Catalog-Validated)
  app.get('/api/wishlist', requireAuth, (req, res) => {
    const key = req.currentUser?.id || normalizeEmailSafe(req.currentUser?.email);
    const ops = readOps();
    return res.json({ ok: true, product_ids: Array.isArray(ops.wishlists[key]) ? ops.wishlists[key] : [] });
  });

  app.post('/api/wishlist/toggle', requireAuth, (req, res) => {
    const productId = String(req.body?.product_id || '').trim().slice(0, 80);
    const mergeIds = Array.isArray(req.body?.merge_ids) ? req.body.merge_ids.map((x) => String(x || '').trim().slice(0, 80)).filter(Boolean) : [];
    const catalogIds = new Set((getCatalog() || []).map((p) => p.id));
    const key = req.currentUser?.id || normalizeEmailSafe(req.currentUser?.email);
    const ops = readOps();
    const cur = new Set((Array.isArray(ops.wishlists[key]) ? ops.wishlists[key] : []).filter((id) => catalogIds.has(id)));
    for (const mid of mergeIds) {
      if (catalogIds.has(mid)) cur.add(mid);
    }
    let added = false;
    if (productId && catalogIds.has(productId)) {
      if (cur.has(productId)) {
        cur.delete(productId);
        added = false;
      } else {
        cur.add(productId);
        added = true;
      }
    }
    ops.wishlists[key] = Array.from(cur).slice(0, 120);
    writeOps(ops);
    return res.json({ ok: true, added, product_ids: ops.wishlists[key] });
  });

  // 7. Verified-Buyer Reviews (STRICTLY Zero Fake Data; DELIVERED Order Required)
  app.get('/api/reviews', (req, res) => {
    const productId = String(req.query?.product_id || '').trim().slice(0, 80);
    const ops = readOps();
    const filtered = productId ? ops.reviews.filter((r) => r.product_id === productId) : ops.reviews;
    const count = filtered.length;
    const average = count > 0 ? Number((filtered.reduce((s, r) => s + Number(r.rating || 0), 0) / count).toFixed(2)) : 0;
    const countsByProduct = {};
    for (const r of ops.reviews) {
      countsByProduct[r.product_id] = (countsByProduct[r.product_id] || 0) + 1;
    }
    return res.json({
      ok: true,
      zero_fake_data: true,
      product_id: productId || null,
      count,
      average_rating: average,
      reviews: filtered.slice(0, 50).map(({ user_id, ...pub }) => pub),
      counts_by_product: countsByProduct,
    });
  });

  app.post('/api/reviews', requireAuth, opsRateLimiter(15, 60000), (req, res) => {
    const productId = String(req.body?.product_id || '').trim().slice(0, 80);
    const rating = Math.round(Number(req.body?.rating || 0));
    const title = String(req.body?.title || '').trim().slice(0, 120);
    const body = String(req.body?.comment || req.body?.body || '').trim().slice(0, 1200);

    if (!productId || !Number.isFinite(rating) || rating < 1 || rating > 5 || body.length < 5) {
      return res.status(400).json({
        error: isPt
          ? 'Informe produto, nota de 1 a 5 e comentário de compra verificada (mín. 5 caracteres).'
          : 'Provide product_id, 1–5 rating, and review text (min 5 chars).',
      });
    }

    const verifiedBuyer = checkUserDeliveredProduct(req.currentUser.id, normalizeEmailSafe(req.currentUser.email), productId);
    if (!verifiedBuyer) {
      return res.status(403).json({
        error: isPt
          ? 'Apenas clientes com pedido ENTREGUE deste item podem publicar avaliação verificada.'
          : 'Verified buyer & delivered order status required to review this item.',
      });
    }

    const ops = readOps();
    const dup = ops.reviews.find((r) => r.product_id === productId && r.user_id === req.currentUser.id);
    if (dup) {
      return res.status(409).json({
        error: isPt ? 'Você já avaliou este produto.' : 'You have already reviewed this verified purchase.',
      });
    }

    const rawName = String(req.currentUser.name || '').trim();
    const authorDisplay = rawName ? rawName.split(/\s+/)[0] : 'Cliente Verificada';

    const review = {
      review_id: `REV-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      product_id: productId,
      user_id: req.currentUser.id,
      author_display: authorDisplay,
      verified_purchase: true,
      rating,
      title: title || 'Compra Verificada',
      comment: body,
      created_at: new Date().toISOString(),
    };
    ops.reviews.unshift(review);
    writeOps(ops);
    return res.status(201).json({ ok: true, review });
  });

  // 8. Saved-Cart Reminder Email (Anti-Spam Protected + Catalog-Verified Totals Only)
  app.post('/api/cart/email-reminder', opsRateLimiter(5, 60000), async (req, res, next) => {
    try {
      const authedEmail = req.isAuthenticated?.() && req.user?.email ? normalizeEmailSafe(req.user.email) : '';
      const email = authedEmail || normalizeEmailSafe(req.body?.email || '');
      const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
      if (!isValidEmail(email) || rawItems.length === 0) {
        return res.status(400).json({
          error: isPt ? 'Informe um e-mail válido e ao menos 1 item na sacola.' : 'Provide a valid email and at least 1 cart item.',
        });
      }
      if (!checkRecipientCooldown('cart_reminder', email, 10 * 60_000)) {
        return res.status(429).json({
          error: 'Já enviamos um resumo da sacola para este e-mail recentemente. Aguarde alguns minutos antes de solicitar novamente.',
        });
      }
      const catalog = getCatalog() || [];
      const safeItems = [];
      let subtotal = 0;
      for (const line of rawItems.slice(0, 20)) {
        const id = String(line?.product_id || line?.id || '').trim();
        const rawQty = Number(line?.quantity || line?.qty || 1);
        const qty = Number.isFinite(rawQty) ? Math.max(1, Math.min(20, Math.floor(rawQty))) : 1;
        const prod = catalog.find((p) => p.id === id || p.sku === id);
        if (prod) {
          const unit = Number(prod.base_price_brl ?? prod.price_brl ?? 0);
          subtotal += unit * qty;
          safeItems.push({ id: prod.id, title: prod.name, quantity: qty, unit_price: unit });
        }
      }
      if (!safeItems.length) {
        return res.status(400).json({ error: isPt ? 'Nenhum produto válido encontrado.' : 'No valid catalog items provided.' });
      }
      const sendRes = await emailService.sendSavedCartReminderEmail({ to: email, items: safeItems, subtotal });
      return res.json({ ok: true, email_status: sendRes.status, items_count: safeItems.length });
    } catch (err) {
      return next(err);
    }
  });

  // 9. Printable Receipt / Gift Slip Data (Strict Owner or Guest Access Token — Uniform 404)
  app.post('/api/orders/:orderId/receipt', opsRateLimiter(30, 60000), (req, res) => {
    const { orderId } = req.params;
    const suppliedEmail = normalizeEmailSafe(req.body?.email || req.user?.email || '');
    const suppliedToken = String(req.body?.order_access_token || '').trim().slice(0, 128);
    const forceGiftHidePrice = Boolean(req.body?.gift_slip);
    const order = findOrderById(orderId);
    const meta = order ? getOrderStatusMeta(order) : null;

    // Strict authorization: authenticated owner, admin, OR verified guest email + cryptographic order_access_token
    const allowed =
      order &&
      meta &&
      !meta.isUnpaidDraft &&
      isAuthorizedForOrderAction(req, order, meta, suppliedEmail, suppliedToken);

    if (!allowed) {
      return res.status(404).json({ error: isPt ? 'Comprovante não encontrado ou sessão não autorizada.' : 'Order receipt not found.' });
    }
    const hidePrices = forceGiftHidePrice || Boolean(meta.giftOptions?.hide_price_on_slip);
    return res.json({
      ok: true,
      receipt: {
        brand: PROFILE.brand,
        locale: PROFILE.locale,
        currency: PROFILE.currency,
        order_id: meta.orderId,
        issued_at: meta.paidAt || meta.createdAt,
        status_label: meta.statusLabel,
        buyer_name: meta.buyerName,
        buyer_email: meta.buyerEmail,
        shipping_city_region: meta.shippingCityRegion,
        carrier: meta.carrier || PROFILE.carrier_default,
        tracking_code: meta.trackingCode || null,
        hide_prices: hidePrices,
        gift_note: meta.giftOptions?.gift_note || null,
        items: meta.items.map((it) => ({
          ...it,
          unit_price: hidePrices ? null : it.unit_price,
          line_total: hidePrices ? null : it.line_total,
        })),
        subtotal: hidePrices ? null : meta.subtotal,
        discount: hidePrices ? null : meta.discount,
        shipping: hidePrices ? null : meta.shipping,
        tax: hidePrices ? null : meta.tax,
        total: hidePrices ? null : meta.totalAmount,
      },
    });
  });

  // 10. Admin & Staff Operations Hub
  app.get('/api/admin/store-ops', opsRateLimiter(40, 60000), requireStaff, async (req, res, next) => {
    try {
      const ops = readOps();
      const creds = emailService.getCredentials();
      const isAdmin = isAdminUser(req.currentUser);
      const cjWallet = isAdmin ? await getCjWalletBalance().catch(() => null) : null;
      return res.json({
        ok: true,
        email_config: {
          configured: creds.configured,
          sender: creds.user || null,
        },
        cj_wallet: cjWallet,
        outbox: isAdmin ? emailService.readOutbox(100) : [],
        rmas: ops.rmas,
        support_tickets: ops.support_tickets,
        alerts: isAdmin ? ops.alerts : [],
        reviews: ops.reviews,
        orders: isAdmin ? (getOrdersList() || []).filter((o) => !getOrderStatusMeta(o).isUnpaidDraft).slice(0, 120) : [],
        payout_fulfillment: isAdmin ? summarizePayoutFulfillmentQueue(getOrdersList() || []) : null,
      });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/admin/email/verify', opsRateLimiter(10, 60000), requireAdmin, async (_req, res, next) => {
    try {
      const status = await emailService.verifySmtp();
      return res.json({ ok: status.ok, smtp: status });
    } catch (err) {
      return next(err);
    }
  });

  app.patch('/api/admin/rmas/:rmaId', opsRateLimiter(30, 60000), requireAdmin, async (req, res, next) => {
    try {
      const { rmaId } = req.params;
      const action = String(req.body?.action || '').trim().toLowerCase();
      const note = String(req.body?.resolution_note || '').trim().slice(0, 500);
      if (!['approve', 'reject', 'refund', 'exchange_shipped'].includes(action)) {
        return res.status(400).json({ error: 'Ação inválida. Use approve, reject, refund ou exchange_shipped.' });
      }
      const ops = readOps();
      const rma = ops.rmas.find((r) => r.rma_id === rmaId);
      if (!rma) return res.status(404).json({ error: 'Solicitação não encontrada.' });

      const order = findOrderById(rma.order_id);
      const nowIso = new Date().toISOString();

      if (action === 'refund') {
        if (!order) return res.status(404).json({ error: 'Pedido vinculado não encontrado.' });
        if (rma.status === 'REFUNDED' || rma.status === 'REFUNDED_IMMEDIATELY') {
          return res.status(400).json({ error: 'Esta solicitação já foi estornada anteriormente.' });
        }
        const refundRes = await refundOrderWithClawback(order, nowIso);
        if (!refundRes.ok) {
          return res.status(502).json({ error: refundRes.error || 'Falha ao executar estorno no Stripe.' });
        }
        saveOrderMutation(rma.order_id, (o) => {
          abortOrderBeforeDispatch(o, 'ADMIN_RMA_REFUND', { locale: PROFILE.locale });
        });
        const meta = getOrderStatusMeta(order);
        rma.status = 'REFUNDED';
        rma.refund_amount = meta.totalAmount;
        rma.stripe_refund_id = refundRes.stripeRefundId || null;
        rma.resolution_note = note || 'Reembolso processado via Stripe e saldo Club Lune estornado.';
      } else if (action === 'approve') {
        rma.status = 'APPROVED';
        rma.resolution_note = note || 'Devolução/Troca autorizada pela administração.';
      } else if (action === 'exchange_shipped') {
        rma.status = 'EXCHANGE_SHIPPED';
        rma.resolution_note = note || 'Item de troca despachado.';
      } else {
        rma.status = 'REJECTED';
        rma.resolution_note = note || 'Solicitação encerrada após análise administrativa.';
      }
      rma.updated_at = nowIso;
      writeOps(ops);
      emailService.sendRmaStatusEmail(rma, order || { order_id: rma.order_id }, { to: rma.email }).catch(() => {});
      return res.json({ ok: true, rma });
    } catch (err) {
      return next(err);
    }
  });

  app.patch('/api/admin/support/tickets/:ticketId', opsRateLimiter(30, 60000), requireStaff, (req, res) => {
    const { ticketId } = req.params;
    const status = String(req.body?.status || '').trim().toUpperCase();
    const staffReply = String(req.body?.staff_reply || '').trim().slice(0, 1500);
    const ops = readOps();
    const ticket = ops.support_tickets.find((t) => t.ticket_id === ticketId);
    if (!ticket) return res.status(404).json({ error: 'Chamado de suporte não encontrado.' });
    if (['OPEN', 'IN_PROGRESS', 'RESOLVED'].includes(status)) {
      ticket.status = status;
    }
    if (staffReply) {
      ticket.staff_reply = staffReply;
    }
    ticket.updated_at = new Date().toISOString();
    writeOps(ops);
    return res.json({ ok: true, ticket });
  });

  // 11. Payout-Settled Auto-Fulfillment Controls (Admin) & Signed Supplier Tracking Webhook
  app.post('/api/admin/payout-fulfillment/sync', opsRateLimiter(15, 60000), requireAdmin, async (_req, res, next) => {
    try {
      const stripeKey = String(process.env.STRIPE_SECRET_KEY || '').trim();
      const hasLiveStripe = stripeKey.length >= 10 && !/placeholder|replace_me|example/i.test(stripeKey);
      let payouts = [];
      if (hasLiveStripe) {
        const r = await fetch('https://api.stripe.com/v1/payouts?status=paid&limit=10', {
          headers: { Authorization: `Bearer ${stripeKey}` },
          signal: AbortSignal.timeout(12000),
        });
        if (r.ok) {
          const d = await r.json().catch(() => ({}));
          payouts = Array.isArray(d?.data) ? d.data : [];
        }
      }

      const orders = (getOrdersList() || []).filter((o) => o && !getOrderStatusMeta(o).isUnpaidDraft);

      // Always poll Printful & CJ tracking numbers for already-dispatched orders
      const pfTrackSync = await syncPrintfulTrackingForOrders({ orders, emailService });
      for (const tu of pfTrackSync.updated_orders || []) {
        const updated = orders.find((x) => (x.order_id || x.id) === tu.order_id);
        if (updated) {
          saveOrderMutation(tu.order_id, (target) => Object.assign(target, updated));
        }
      }
      const cjTrackSync = await syncCjTrackingForOrders({ orders, emailService });
      for (const tu of cjTrackSync.updated_orders || []) {
        const updated = orders.find((x) => (x.order_id || x.id) === tu.order_id);
        if (updated) {
          saveOrderMutation(tu.order_id, (target) => Object.assign(target, updated));
        }
      }
      const totalTrackingUpdated =
        (pfTrackSync.updated_orders?.length || 0) + (cjTrackSync.updated_orders?.length || 0);

      // FAIL-CLOSED: If Stripe reports zero paid payouts, NEVER fabricate a fake payout batch!
      if (payouts.length === 0) {
        return res.json({
          ok: true,
          stripe_payouts_checked: 0,
          reconciled_count: 0,
          printful_tracking_updated: pfTrackSync.updated_orders.length,
          cj_tracking_updated: cjTrackSync.updated_orders.length,
          results: [],
          message:
            totalTrackingUpdated > 0
              ? `${totalTrackingUpdated} rastreio(s) atualizado(s) automaticamente! Nenhuma nova compensação Stripe no momento.`
              : 'Nenhuma compensação bancária paga (payout.paid) encontrada no Stripe no momento.',
          payout_fulfillment: summarizePayoutFulfillmentQueue(getOrdersList() || []),
        });
      }

      let totalReconciled = 0;
      const runResults = [];
      for (const po of payouts) {
        const rec = await reconcileStripePayoutAndAutoDispatch({
          orders,
          payoutObj: po,
          brandConfig: PROFILE,
          emailService,
        });
        totalReconciled += rec.reconciled_count;
        for (const item of rec.results) {
          runResults.push(item);
          const updated = orders.find((x) => (x.order_id || x.id) === item.order_id);
          if (updated) {
            saveOrderMutation(item.order_id, (target) => Object.assign(target, updated));
          }
        }
      }
      return res.json({
        ok: true,
        stripe_payouts_checked: payouts.length,
        reconciled_count: totalReconciled,
        printful_tracking_updated: pfTrackSync.updated_orders.length,
        cj_tracking_updated: cjTrackSync.updated_orders.length,
        results: runResults,
        payout_fulfillment: summarizePayoutFulfillmentQueue(getOrdersList() || []),
      });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/admin/payout-fulfillment/dispatch/:orderId', opsRateLimiter(20, 60000), requireAdmin, async (req, res, next) => {
    try {
      const { orderId } = req.params;
      const order = findOrderById(orderId);
      if (!order || getOrderStatusMeta(order).isUnpaidDraft) {
        return res.status(404).json({ error: 'Pedido pago não encontrado.' });
      }
      const now = new Date();
      const copy = {
        ...order,
        stripe_payout_settled_at: order.stripe_payout_settled_at || now.toISOString(),
        stripe_payout_id: order.stripe_payout_id || 'ADMIN_VERIFIED_SETTLED',
      };
      const result = await dispatchSettledOrderToSupplier(copy, { brandConfig: PROFILE, emailService, now });
      saveOrderMutation(orderId, (target) => {
        if (target.auto_dispatch_blocked || target.status === 'REFUNDED_CLAWBACK') return;
        Object.assign(target, copy);
      });
      return res.json({
        ok: Boolean(result.ok),
        order_id: orderId,
        dispatch_result: result,
        payout_fulfillment: summarizePayoutFulfillmentQueue(getOrdersList() || []),
      });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/admin/payout-fulfillment/abort/:orderId', opsRateLimiter(20, 60000), requireAdmin, (req, res) => {
    const { orderId } = req.params;
    const order = findOrderById(orderId);
    if (!order) {
      return res.status(404).json({ error: 'Pedido não encontrado.' });
    }
    const reason = String(req.body?.reason || 'ADMIN_ABORTED_BEFORE_DISPATCH').slice(0, 120);
    let aborted = false;
    saveOrderMutation(orderId, (target) => {
      aborted = abortOrderBeforeDispatch(target, reason, { locale: PROFILE.locale });
    });
    return res.json({
      ok: true,
      order_id: orderId,
      aborted_before_dispatch: aborted,
      payout_fulfillment: summarizePayoutFulfillmentQueue(getOrdersList() || []),
    });
  });

  app.post('/api/webhooks/supplier-tracking', (req, res) => {
    const secret = String(process.env.SUPPLIER_ERP_HMAC_SECRET || '').trim();
    const rawBuf = Buffer.isBuffer(req.body) ? req.body : req.rawBody;
    const check = verifySupplierTrackingWebhookSignature(
      rawBuf,
      req.headers['x-guspro-signature'],
      req.headers['x-guspro-timestamp'],
      secret
    );
    if (!check.ok) {
      return res.status(check.status || 401).json({ error: check.error });
    }

    // Replay deduplication within 300s signature window
    const replayHash = crypto.createHash('sha256').update(rawBuf).update(String(check.timestamp || '')).digest('hex');
    if (seenSupplierWebhooks.has(replayHash)) {
      return res.json({ ok: true, duplicate_ignored: true });
    }

    let body;
    try {
      body = JSON.parse(rawBuf.toString('utf8'));
    } catch {
      return res.status(400).json({ error: 'Malformed JSON payload.' });
    }
    const orderId = String(body?.order_id || '').trim();
    const trackingCode = String(body?.tracking_code || '').trim().slice(0, 120);
    const carrier = String(body?.carrier || PROFILE.carrier_default).trim().slice(0, 80);
    const trackingUrl = String(body?.tracking_url || '').trim().slice(0, 400);
    if (!orderId || !trackingCode) {
      return res.status(400).json({ error: 'order_id and tracking_code are required.' });
    }

    const existing = findOrderById(orderId);
    if (!existing) {
      return res.status(404).json({ error: 'Order not found.' });
    }
    if (
      existing.auto_dispatch_blocked ||
      existing.status === 'REFUNDED_CLAWBACK' ||
      existing.status === 'DISPUTED_CHARGEBACK' ||
      existing.status === 'CANCELLED' ||
      existing.settlement_status === 'ABORTED_BEFORE_DISPATCH'
    ) {
      return res.status(409).json({ error: 'Order was already cancelled, refunded, or aborted.' });
    }

    seenSupplierWebhooks.set(replayHash, Date.now());
    const updated = saveOrderMutation(orderId, (target) => {
      const nowIso = new Date().toISOString();
      target.status = 'SHIPPED';
      target.shipping_status = 'IN_TRANSIT';
      target.fulfillment_status = 'SHIPPED';
      target.settlement_status = 'SETTLED_AUTO_DISPATCHED';
      target.carrier = carrier;
      target.tracking_code = trackingCode;
      target.carrier_tracking_code = trackingCode;
      if (trackingUrl && /^https:\/\//i.test(trackingUrl)) target.tracking_url = trackingUrl;
      target.shipped_at = target.shipped_at || nowIso;
      target.status_label_pt = `Enviado (${carrier} • ${trackingCode})`;
      target.fulfillment_status_label_pt = `Enviado (${carrier} • ${trackingCode})`;
      target.updated_at = nowIso;
    });

    if (typeof emailService.sendShippingUpdate === 'function') {
      emailService.sendShippingUpdate(updated, { trackingCode, carrier, trackingUrl }).catch(() => {});
    }
    return res.json({ ok: true, order_id: orderId, status: 'SHIPPED', tracking_code: trackingCode });
  });

  // LGPD Art. 18 Helpers for Data Export & Permanent Erasure
  function exportUserStoreOps(userId, userEmail) {
    const ops = readOps();
    const normEmail = normalizeEmailSafe(userEmail);
    const wishKey = userId || normEmail;
    return {
      rmas: ops.rmas.filter((r) => (userId && r.user_id === userId) || (normEmail && r.email === normEmail)),
      support_tickets: ops.support_tickets.filter(
        (t) => (userId && t.user_id === userId) || (normEmail && t.email === normEmail)
      ),
      alerts: ops.alerts.filter((a) => normEmail && a.email === normEmail),
      reviews: ops.reviews.filter((r) => userId && r.user_id === userId),
      wishlist: Array.isArray(ops.wishlists[wishKey]) ? ops.wishlists[wishKey] : [],
    };
  }

  function purgeUserStoreOps(userId, userEmail) {
    const ops = readOps();
    const normEmail = normalizeEmailSafe(userEmail);
    let changed = false;

    const beforeRmas = ops.rmas.length;
    ops.rmas = ops.rmas.filter((r) => !((userId && r.user_id === userId) || (normEmail && r.email === normEmail)));
    if (ops.rmas.length !== beforeRmas) changed = true;

    const beforeTickets = ops.support_tickets.length;
    ops.support_tickets = ops.support_tickets.filter(
      (t) => !((userId && t.user_id === userId) || (normEmail && t.email === normEmail))
    );
    if (ops.support_tickets.length !== beforeTickets) changed = true;

    const beforeAlerts = ops.alerts.length;
    ops.alerts = ops.alerts.filter((a) => !(normEmail && a.email === normEmail));
    if (ops.alerts.length !== beforeAlerts) changed = true;

    const beforeReviews = ops.reviews.length;
    ops.reviews = ops.reviews.filter((r) => !(userId && r.user_id === userId));
    if (ops.reviews.length !== beforeReviews) changed = true;

    if (userId && ops.wishlists[userId]) {
      delete ops.wishlists[userId];
      changed = true;
    }
    if (normEmail && ops.wishlists[normEmail]) {
      delete ops.wishlists[normEmail];
      changed = true;
    }

    if (changed) writeOps(ops);
    return changed;
  }

  // Autonomous background tracking sync every 30 minutes (Printful + CJ) so customers receive tracking codes with 0 manual clicks
  setInterval(async () => {
    try {
      const orders = (getOrdersList() || []).filter((o) => o && !getOrderStatusMeta(o).isUnpaidDraft);
      const pfSync = await syncPrintfulTrackingForOrders({ orders, emailService });
      for (const tu of pfSync.updated_orders || []) {
        const updated = orders.find((x) => (x.order_id || x.id) === tu.order_id);
        if (updated) saveOrderMutation(tu.order_id, (target) => Object.assign(target, updated));
      }
      const cjSync = await syncCjTrackingForOrders({ orders, emailService });
      for (const tu of cjSync.updated_orders || []) {
        const updated = orders.find((x) => (x.order_id || x.id) === tu.order_id);
        if (updated) saveOrderMutation(tu.order_id, (target) => Object.assign(target, updated));
      }
    } catch {
      // Non-fatal background sync tick
    }
  }, 30 * 60 * 1000).unref();

  return {
    exportUserStoreOps,
    purgeUserStoreOps,
  };
}

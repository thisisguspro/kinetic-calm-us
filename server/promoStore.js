import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  round2,
  MAX_ADMIN_PROMO_PCT,
  MAX_VAULT_CAP_PCT,
  MIN_NET_MARGIN_PCT,
  MIN_DISCOUNTED_PROFIT_USD,
  DEFAULT_SHIPPING_USD,
  DEFAULT_TAX_RATE_PCT,
  computeMinSafeProductPrice,
  computeExactSafeDiscountCapPct,
  computeCartNetMetrics
} from '../shared/marginEngine.js';

export function normalizePromoWord(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 32);
}

export function formatEnUsDateTime(isoStr) {
  if (!isoStr) return '';
  try {
    return new Date(isoStr).toLocaleString('en-US', {
      month: 'short',
      day: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return String(isoStr);
  }
}

export function createPromoStore({ dataDir, writeAtomic, clubName = 'GusPro % Club' }) {
  const PROMOS_PATH = path.join(dataDir, 'promo_codes.json');

  function loadPromosDb() {
    if (!fs.existsSync(PROMOS_PATH)) {
      return { promos: [] };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(PROMOS_PATH, 'utf-8'));
      return {
        promos: Array.isArray(parsed?.promos) ? parsed.promos : []
      };
    } catch {
      return { promos: [] };
    }
  }

  function savePromosDb(db) {
    const clean = {
      promos: Array.isArray(db?.promos) ? db.promos : [],
      updated_at: new Date().toISOString()
    };
    writeAtomic(PROMOS_PATH, clean, 'promos');
    return clean;
  }

  function computePromoStatus(promo, nowMs = Date.now()) {
    if (!promo || !promo.enabled) return 'PAUSED_OFF';
    const startMs = promo.starts_at ? Date.parse(promo.starts_at) : 0;
    const endMs = promo.ends_at ? Date.parse(promo.ends_at) : NaN;
    if (!Number.isNaN(endMs) && nowMs > endMs) return 'EXPIRED';
    const maxUses = promo.usage_type === 'ONE_TIME' ? 1 : promo.max_uses ? Number(promo.max_uses) : null;
    const committed = Math.max(0, Number(promo.used_count || 0)) + Math.max(0, Number(promo.reserved_count || 0));
    if (maxUses !== null && committed >= maxUses) return 'DEPLETED';
    if (startMs && !Number.isNaN(startMs) && nowMs < startMs) return 'SCHEDULED';
    return 'LIVE';
  }

  function decoratePromo(promo, nowMs = Date.now()) {
    const maxUses = promo.usage_type === 'ONE_TIME' ? 1 : promo.max_uses ? Number(promo.max_uses) : null;
    const status = computePromoStatus(promo, nowMs);
    const statusLabels = {
      LIVE: 'LIVE NOW',
      SCHEDULED: 'SCHEDULED',
      PAUSED_OFF: 'PAUSED (OFF)',
      EXPIRED: 'EXPIRED',
      DEPLETED: 'DEPLETED'
    };
    return {
      ...promo,
      max_uses: maxUses,
      used_count: Math.max(0, Number(promo.used_count || 0)),
      reserved_count: Math.max(0, Number(promo.reserved_count || 0)),
      computed_status: status,
      computed_status_label: statusLabels[status] || status
    };
  }

  function validateAndBuildPromoInput(body = {}, existing = null) {
    const nowIso = new Date().toISOString();
    const rawCode = body.code !== undefined ? body.code : existing?.code;
    const code = normalizePromoWord(rawCode);
    if (!code || code.length < 2) {
      throw new Error('Enter a promo code word (at least 2 letters or numbers).');
    }

    const discountTypeRaw = String(body.discount_type ?? existing?.discount_type ?? 'PERCENTAGE')
      .trim()
      .toUpperCase();
    if (!['PERCENTAGE', 'FLAT'].includes(discountTypeRaw)) {
      throw new Error('Invalid discount type. Choose Percentage (%) or Flat Amount ($).');
    }

    const rawDiscount = body.discount_value !== undefined ? Number(body.discount_value) : Number(existing?.discount_value);
    const discountValue = Number.isFinite(rawDiscount) ? round2(rawDiscount) : NaN;
    if (!Number.isFinite(discountValue) || discountValue <= 0) {
      throw new Error('Enter a numeric discount value greater than zero.');
    }
    if (discountTypeRaw === 'PERCENTAGE' && (discountValue < 1 || discountValue > MAX_ADMIN_PROMO_PCT)) {
      throw new Error(`To protect the break-even margin shield (>= ${MIN_NET_MARGIN_PCT}% above break-even), percentage promos must be between 1% and ${MAX_ADMIN_PROMO_PCT}%.`);
    }
    if (discountTypeRaw === 'FLAT' && discountValue > 100) {
      throw new Error(`Flat promos cannot exceed $100.00 (and remain capped by the ${MIN_NET_MARGIN_PCT}% per-item break-even shield).`);
    }

    const scopeTypeRaw = String(body.scope_type ?? existing?.scope_type ?? 'ALL')
      .trim()
      .toUpperCase();
    if (!['ALL', 'CATEGORY', 'ITEMS'].includes(scopeTypeRaw)) {
      throw new Error('Invalid scope. Choose All Store, Categories, or Specific Items.');
    }

    const targetCategories = Array.isArray(body.target_categories)
      ? body.target_categories.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean)
      : Array.isArray(existing?.target_categories)
      ? existing.target_categories
      : [];

    const targetItemIds = Array.isArray(body.target_item_ids)
      ? body.target_item_ids.map((id) => String(id || '').trim()).filter(Boolean)
      : Array.isArray(existing?.target_item_ids)
      ? existing.target_item_ids
      : [];

    if (scopeTypeRaw === 'CATEGORY' && targetCategories.length === 0) {
      throw new Error('Select at least one category for this promo code.');
    }
    if (scopeTypeRaw === 'ITEMS' && targetItemIds.length === 0) {
      throw new Error('Select at least one catalog item for this promo code.');
    }

    const usageTypeRaw = String(body.usage_type ?? existing?.usage_type ?? 'MULTI_USE')
      .trim()
      .toUpperCase();
    if (!['ONE_TIME', 'MULTI_USE'].includes(usageTypeRaw)) {
      throw new Error('Invalid usage mode. Choose ONE_TIME or MULTI_USE.');
    }

    let maxUses = null;
    if (usageTypeRaw === 'ONE_TIME') {
      maxUses = 1;
    } else if (body.max_uses !== undefined) {
      const parsedMax = Number(body.max_uses);
      if (body.max_uses === null || body.max_uses === '' || !Number.isFinite(parsedMax) || parsedMax <= 0) {
        maxUses = null;
      } else {
        maxUses = Math.max(1, Math.floor(parsedMax));
      }
    } else if (existing?.usage_type === 'MULTI_USE') {
      maxUses = existing.max_uses ? Math.max(1, Math.floor(Number(existing.max_uses))) : null;
    }

    const oneTimePerUser =
      usageTypeRaw === 'ONE_TIME'
        ? true
        : body.one_time_per_user !== undefined
        ? Boolean(body.one_time_per_user)
        : Boolean(existing?.one_time_per_user);

    const rawStartsAt =
      body.starts_at !== undefined && String(body.starts_at || '').trim() !== ''
        ? String(body.starts_at).trim()
        : existing?.starts_at || nowIso;
    const startMs = Date.parse(rawStartsAt);
    if (Number.isNaN(startMs)) {
      throw new Error('Invalid scheduled start date/time.');
    }
    const startsAtIso = new Date(startMs).toISOString();

    const rawEndsAt =
      body.ends_at !== undefined ? String(body.ends_at || '').trim() : String(existing?.ends_at || '').trim();
    if (!rawEndsAt) {
      throw new Error('An expiration date/time is required for all promo codes.');
    }
    const endMs = Date.parse(rawEndsAt);
    if (Number.isNaN(endMs)) {
      throw new Error('Invalid expiration date/time.');
    }
    if (endMs <= startMs) {
      throw new Error('Expiration date/time must be after the start date/time.');
    }
    const endsAtIso = new Date(endMs).toISOString();

    const enabled = body.enabled !== undefined ? Boolean(body.enabled) : existing ? Boolean(existing.enabled) : true;
    const description = String(body.description ?? existing?.description ?? '')
      .trim()
      .slice(0, 240);

    return {
      code,
      enabled,
      discount_type: discountTypeRaw,
      discount_value: discountValue,
      scope_type: scopeTypeRaw,
      target_categories: scopeTypeRaw === 'CATEGORY' ? targetCategories : [],
      target_item_ids: scopeTypeRaw === 'ITEMS' ? targetItemIds : [],
      usage_type: usageTypeRaw,
      max_uses: maxUses,
      one_time_per_user: oneTimePerUser,
      starts_at: startsAtIso,
      ends_at: endsAtIso,
      description
    };
  }

  function listAdminPromos() {
    const db = loadPromosDb();
    const nowMs = Date.now();
    const decorated = db.promos
      .map((p) => decoratePromo(p, nowMs))
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    return {
      promos: decorated,
      summary: {
        total: decorated.length,
        live: decorated.filter((p) => p.computed_status === 'LIVE').length,
        scheduled: decorated.filter((p) => p.computed_status === 'SCHEDULED').length,
        paused_off: decorated.filter((p) => p.computed_status === 'PAUSED_OFF').length,
        expired_or_depleted: decorated.filter((p) => ['EXPIRED', 'DEPLETED'].includes(p.computed_status)).length,
        total_redemptions: decorated.reduce((acc, p) => acc + Number(p.used_count || 0), 0)
      }
    };
  }

  function createPromo(body, actorEmail) {
    const db = loadPromosDb();
    const validated = validateAndBuildPromoInput(body, null);
    if (db.promos.some((p) => p.code.toUpperCase() === validated.code.toUpperCase())) {
      throw new Error(`Promo code "${validated.code}" already exists.`);
    }
    const nowIso = new Date().toISOString();
    const record = {
      id: `PROMO-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
      ...validated,
      used_count: 0,
      reserved_count: 0,
      redemptions: [],
      reservations: {},
      created_by: actorEmail || 'admin',
      created_at: nowIso,
      updated_at: nowIso
    };
    db.promos.unshift(record);
    savePromosDb(db);
    return decoratePromo(record);
  }

  function updatePromo(promoId, patch, actorEmail) {
    const db = loadPromosDb();
    const idx = db.promos.findIndex((p) => p.id === promoId);
    if (idx === -1) {
      const err = new Error('Promo code not found.');
      err.statusCode = 404;
      throw err;
    }
    const existing = db.promos[idx];
    const validated = validateAndBuildPromoInput(patch, existing);
    if (db.promos.some((p, i) => i !== idx && p.code.toUpperCase() === validated.code.toUpperCase())) {
      throw new Error(`Another promo code already uses "${validated.code}".`);
    }
    const updated = {
      ...existing,
      ...validated,
      updated_by: actorEmail || existing.created_by || 'admin',
      updated_at: new Date().toISOString()
    };
    db.promos[idx] = updated;
    savePromosDb(db);
    return decoratePromo(updated);
  }

  function deletePromo(promoId) {
    const db = loadPromosDb();
    const idx = db.promos.findIndex((p) => p.id === promoId);
    if (idx === -1) {
      const err = new Error('Promo code not found.');
      err.statusCode = 404;
      throw err;
    }
    const [removed] = db.promos.splice(idx, 1);
    savePromosDb(db);
    return removed;
  }

  function doesPromoMatchProduct(promo, product) {
    if (!promo || !product) return false;
    if (promo.scope_type === 'ALL') return true;
    if (promo.scope_type === 'CATEGORY') {
      const prodType = String(product.product_type || product.collection || '').trim().toLowerCase();
      const prodCat = String(product.category || product.collection_label || '').trim().toLowerCase();
      return (promo.target_categories || []).some(
        (cat) => cat === prodType || (prodCat && prodCat.includes(cat))
      );
    }
    if (promo.scope_type === 'ITEMS') {
      const targets = new Set((promo.target_item_ids || []).map((x) => String(x).trim().toLowerCase()));
      return (
        targets.has(String(product.id || '').trim().toLowerCase()) ||
        targets.has(String(product.sku || '').trim().toLowerCase())
      );
    }
    return false;
  }

  function validatePromoForCart({ rawCode, cartItems = [], user, customerEmail = '', nowMs = Date.now() }) {
    const code = normalizePromoWord(rawCode);
    if (!code) return null;

    const db = loadPromosDb();
    const promo = db.promos.find((p) => p.code.toUpperCase() === code);
    if (!promo) {
      const err = new Error(`Promo code "${code}" not found.`);
      err.statusCode = 404;
      throw err;
    }

    if (!promo.enabled) {
      const err = new Error(`Promo code "${promo.code}" is currently disabled.`);
      err.statusCode = 400;
      throw err;
    }

    const startMs = promo.starts_at ? Date.parse(promo.starts_at) : 0;
    if (startMs && !Number.isNaN(startMs) && nowMs < startMs) {
      const err = new Error(`Promo code "${promo.code}" activates on ${formatEnUsDateTime(promo.starts_at)}.`);
      err.statusCode = 400;
      err.scheduled_starts_at = promo.starts_at;
      throw err;
    }

    const endMs = promo.ends_at ? Date.parse(promo.ends_at) : NaN;
    if (Number.isNaN(endMs) || nowMs > endMs) {
      const err = new Error(`Promo code "${promo.code}" expired on ${formatEnUsDateTime(promo.ends_at)}.`);
      err.statusCode = 400;
      throw err;
    }

    const maxUses = promo.usage_type === 'ONE_TIME' ? 1 : promo.max_uses ? Number(promo.max_uses) : null;
    const committed = Math.max(0, Number(promo.used_count || 0)) + Math.max(0, Number(promo.reserved_count || 0));
    if (maxUses !== null && committed >= maxUses) {
      const err = new Error(`Promo code "${promo.code}" has reached its redemption limit.`);
      err.statusCode = 400;
      throw err;
    }

    const normEmail = String(customerEmail || user?.email || '').trim().toLowerCase();
    if (promo.one_time_per_user && (user?.id || normEmail)) {
      const alreadyUsed = (promo.redemptions || []).some(
        (r) =>
          (user?.id && r.user_id === user.id) ||
          (normEmail && String(r.customer_email || '').trim().toLowerCase() === normEmail)
      );
      const alreadyReserved = Object.values(promo.reservations || {}).some(
        (r) =>
          (user?.id && r.user_id === user.id) ||
          (normEmail && String(r.customer_email || '').trim().toLowerCase() === normEmail)
      );
      if (alreadyUsed || alreadyReserved) {
        const err = new Error(`You have already redeemed promo code "${promo.code}".`);
        err.statusCode = 400;
        throw err;
      }
    }

    const lines = Array.isArray(cartItems) ? cartItems : [];
    const matchingLines = lines.filter((l) => l?.product && doesPromoMatchProduct(promo, l.product));
    if (lines.length > 0 && matchingLines.length === 0) {
      const err = new Error(`Promo code "${promo.code}" is not eligible for the items in your bag.`);
      err.statusCode = 400;
      throw err;
    }

    return decoratePromo(promo, nowMs);
  }

  function validatePromoForCustomer({ rawCode, product, user, customerEmail = '', nowMs = Date.now() }) {
    return validatePromoForCart({
      rawCode,
      cartItems: product ? [{ product, quantity: 1 }] : [],
      user,
      customerEmail,
      nowMs
    });
  }

  function isDirectProduct(product) {
    const tr = String(product?.fulfillment_track || product?.track || '').toUpperCase();
    return tr === 'TRACK_A_DIRECT';
  }

  function isProductOnSale(product) {
    return Boolean(product?.on_sale || product?.is_on_promotion);
  }

  function computeMaxVaultCapPct(product) {
    if (!product || !isDirectProduct(product)) return 0;
    if (product.in_stock_at_supplier === false || product.safe_to_sell === false) return 0;
    if (
      isProductOnSale(product) ||
      product.vault_qualified === false ||
      product.vault_discount_eligible === false ||
      product.qualifies_for_discount_redeem === false
    ) {
      return 0;
    }
    const fullUnitBase = round2(product.base_price_usd || product.price_usd || 0);
    const costUsd = round2(product.cost_usd || 0);
    const shippingUsd = round2(product.shipping_usd ?? DEFAULT_SHIPPING_USD);
    const taxRatePct = Number(product.tax_rate_pct ?? DEFAULT_TAX_RATE_PCT);

    return computeExactSafeDiscountCapPct({
      basePriceUsd: fullUnitBase,
      costUsd,
      shippingUsd,
      taxRatePct,
      maxCapPct: Number(product.max_discount_pct || product.max_vault_discount_pct || MAX_VAULT_CAP_PCT)
    });
  }

  function evaluateCartDiscounts({
    items = [],
    wantsClubDiscount = true,
    user = null,
    customerEmail = '',
    rawPromoCode = '',
    nowMs = Date.now()
  }) {
    const normalizedLines = (Array.isArray(items) ? items : [])
      .filter((entry) => entry && entry.product)
      .map((entry) => {
        const product = entry.product;
        const rawQty = Number(entry.quantity ?? 1);
        const qty = Number.isFinite(rawQty) ? Math.max(1, Math.min(10, Math.floor(rawQty))) : 1;
        const unitBaseUsd = round2(product.base_price_usd || product.price_usd || 0);
        const lineSubtotalUsd = round2(unitBaseUsd * qty);
        const unitCostUsd = round2(product.cost_usd || 0);
        const unitShippingUsd = round2(product.shipping_usd ?? DEFAULT_SHIPPING_USD);
        const taxRatePct = Number.isFinite(Number(product.tax_rate_pct))
          ? Number(product.tax_rate_pct)
          : DEFAULT_TAX_RATE_PCT;

        const unitMinSafeUsd =
          unitCostUsd > 0
            ? Math.min(
                unitBaseUsd,
                computeMinSafeProductPrice({
                  costUsd: unitCostUsd,
                  shippingUsd: unitShippingUsd,
                  taxRatePct,
                  minMarginPct: MIN_NET_MARGIN_PCT,
                  minProfitUsd: MIN_DISCOUNTED_PROFIT_USD
                })
              )
            : 0.5;

        const maxSafeDiscountPerUnitUsd = Math.max(0, round2(unitBaseUsd - unitMinSafeUsd));
        const maxSafeDiscountLineUsd = round2(maxSafeDiscountPerUnitUsd * qty);

        const rawUnitSaleUsd =
          isProductOnSale(product) && product.sale_price_usd && Number(product.sale_price_usd) < unitBaseUsd
            ? round2(product.sale_price_usd)
            : null;
        const safeUnitSaleUsd = rawUnitSaleUsd !== null ? Math.max(rawUnitSaleUsd, unitMinSafeUsd) : null;
        const lineSaleSavingUsd =
          safeUnitSaleUsd !== null && safeUnitSaleUsd < unitBaseUsd
            ? round2((unitBaseUsd - safeUnitSaleUsd) * qty)
            : 0;

        const maxCapPct = safeUnitSaleUsd === null ? computeMaxVaultCapPct(product) : 0;
        const originKey = String(product.distributor_id || product.warehouse_location || 'default').trim().toLowerCase();

        return {
          product,
          quantity: qty,
          unit_base_usd: unitBaseUsd,
          line_subtotal_usd: lineSubtotalUsd,
          unit_sale_usd: safeUnitSaleUsd,
          line_sale_saving_usd: lineSaleSavingUsd,
          cost_usd: unitCostUsd,
          unit_min_safe_usd: unitMinSafeUsd,
          max_safe_discount_unit_usd: maxSafeDiscountPerUnitUsd,
          max_safe_discount_line_usd: maxSafeDiscountLineUsd,
          max_club_cap_pct: maxCapPct,
          shipping_usd: unitShippingUsd,
          tax_rate_pct: taxRatePct,
          origin_key: originKey
        };
      });

    if (normalizedLines.length === 0) {
      const err = new Error('Your shopping bag is empty.');
      err.statusCode = 400;
      throw err;
    }

    const totalQty = normalizedLines.reduce((acc, l) => acc + l.quantity, 0);
    const subtotalFullUsd = round2(normalizedLines.reduce((acc, l) => acc + l.line_subtotal_usd, 0));
    const totalCostUsd = round2(normalizedLines.reduce((acc, l) => acc + l.cost_usd * l.quantity, 0));

    const originShippingMap = new Map();
    for (const l of normalizedLines) {
      const prev = originShippingMap.get(l.origin_key) || 0;
      originShippingMap.set(l.origin_key, Math.max(prev, l.shipping_usd));
    }
    const shippingUsd = round2(
      Array.from(originShippingMap.values()).reduce((sum, s) => sum + s, 0) || DEFAULT_SHIPPING_USD
    );

    const saleLineDiscounts = normalizedLines.map((l) => Math.min(l.line_sale_saving_usd, l.max_safe_discount_line_usd));
    const saleDiscountUsd = round2(saleLineDiscounts.reduce((acc, v) => acc + v, 0));

    const vaultAvailablePct = Math.max(
      0,
      Math.floor(Number(user?.available_discount_pct ?? user?.unlocked_vault_pct ?? 0))
    );
    let candidateVaultPct = 0;
    let vaultDiscountUsd = 0;
    let vaultTargetProductId = null;
    let vaultLineIndex = -1;

    if (Boolean(user?.id || user?.email) && Boolean(wantsClubDiscount) && vaultAvailablePct > 0) {
      normalizedLines.forEach((line, idx) => {
        if (line.max_club_cap_pct <= 0 || line.max_safe_discount_unit_usd <= 0) return;
        let pctForUnit = Math.min(vaultAvailablePct, line.max_club_cap_pct);
        let savingForUnit = round2((line.unit_base_usd * pctForUnit) / 100);
        if (savingForUnit > line.max_safe_discount_unit_usd) {
          pctForUnit = Math.floor((line.max_safe_discount_unit_usd / line.unit_base_usd) * 100);
          savingForUnit = round2((line.unit_base_usd * pctForUnit) / 100);
        }
        if (pctForUnit > 0 && savingForUnit > vaultDiscountUsd) {
          vaultDiscountUsd = savingForUnit;
          candidateVaultPct = pctForUnit;
          vaultTargetProductId = line.product.id;
          vaultLineIndex = idx;
        }
      });
    }
    const vaultLineDiscounts = normalizedLines.map((_, idx) => (idx === vaultLineIndex ? vaultDiscountUsd : 0));

    const cleanCode = normalizePromoWord(rawPromoCode);
    let validatedPromo = null;
    let promoDiscountUsd = 0;
    const promoLineDiscounts = normalizedLines.map(() => 0);

    if (cleanCode) {
      validatedPromo = validatePromoForCart({
        rawCode: cleanCode,
        cartItems: normalizedLines,
        user,
        customerEmail,
        nowMs
      });

      const matchedIndices = [];
      let eligiblePromoSubtotal = 0;
      normalizedLines.forEach((l, idx) => {
        if (doesPromoMatchProduct(validatedPromo, l.product)) {
          matchedIndices.push(idx);
          eligiblePromoSubtotal = round2(eligiblePromoSubtotal + l.line_subtotal_usd);
        }
      });

      if (validatedPromo.discount_type === 'PERCENTAGE') {
        const pct = Math.min(MAX_ADMIN_PROMO_PCT, Number(validatedPromo.discount_value || 0));
        for (const idx of matchedIndices) {
          const line = normalizedLines[idx];
          const rawLineDisc = round2((line.line_subtotal_usd * pct) / 100);
          promoLineDiscounts[idx] = Math.min(rawLineDisc, line.max_safe_discount_line_usd);
        }
      } else {
        let remainingFlat = round2(Math.min(eligiblePromoSubtotal, Number(validatedPromo.discount_value || 0)));
        if (eligiblePromoSubtotal > 0 && remainingFlat > 0) {
          for (let i = 0; i < matchedIndices.length; i += 1) {
            const idx = matchedIndices[i];
            const line = normalizedLines[idx];
            const share =
              i === matchedIndices.length - 1
                ? remainingFlat
                : round2((remainingFlat * line.line_subtotal_usd) / eligiblePromoSubtotal);
            const capped = Math.min(Math.max(0, share), line.max_safe_discount_line_usd);
            promoLineDiscounts[idx] = capped;
            remainingFlat = round2(Math.max(0, remainingFlat - capped));
          }
        }
      }
      promoDiscountUsd = round2(promoLineDiscounts.reduce((acc, v) => acc + v, 0));
    }

    const candidates = [
      { kind: 'STORE_SALE', discount_usd: saleDiscountUsd, line_discounts: saleLineDiscounts, label: 'Store Offer' },
      {
        kind: 'PROMO_CODE',
        discount_usd: promoDiscountUsd,
        line_discounts: promoLineDiscounts,
        label: validatedPromo ? `Promo ${validatedPromo.code}` : 'Promo Code'
      },
      {
        kind: 'REFERRAL_VAULT',
        discount_usd: vaultDiscountUsd,
        line_discounts: vaultLineDiscounts,
        label: `${clubName} Vault (-${candidateVaultPct}%)`
      }
    ].filter((c) => c.discount_usd > 0);

    candidates.sort((a, b) => b.discount_usd - a.discount_usd);

    const winner = candidates[0] || {
      kind: 'NONE',
      discount_usd: 0,
      line_discounts: normalizedLines.map(() => 0),
      label: 'Full Market Price'
    };
    const superseded = candidates.slice(1);

    const winningDiscountUsd = round2(winner.discount_usd);
    const discountedProductUsd = round2(subtotalFullUsd - winningDiscountUsd);
    const appliedClubPct = winner.kind === 'REFERRAL_VAULT' ? candidateVaultPct : 0;
    const appliedPromo = winner.kind === 'PROMO_CODE' ? validatedPromo : null;

    let taxUsd = 0;
    const finalizedLines = normalizedLines.map((l, idx) => {
      const lineDisc = round2(winner.line_discounts[idx] || 0);
      const lineNetUsd = round2(Math.max(0, l.line_subtotal_usd - lineDisc));
      const lineTaxUsd = round2((lineNetUsd * l.tax_rate_pct) / 100);
      taxUsd = round2(taxUsd + lineTaxUsd);
      return {
        product_id: l.product.id,
        sku: l.product.sku,
        name: l.product.name,
        size: l.product.size || '',
        brand: l.product.brand,
        quantity: l.quantity,
        unit_base_usd: l.unit_base_usd,
        unit_price_usd: round2(lineNetUsd / l.quantity),
        line_subtotal_usd: l.line_subtotal_usd,
        line_discount_usd: lineDisc,
        line_total_usd: lineNetUsd,
        on_sale: Boolean(l.unit_sale_usd !== null),
        sale_price_usd: l.unit_sale_usd,
        distributor_id: l.product.distributor_id || null,
        distributor_name: l.product.distributor_name || 'CJ Dropshipping US Direct',
        cj_variant_id: l.product.cj_variant_id || l.product.supplier_vid || null,
        verified_source_url: l.product.verified_source_url || l.product.supplier_url || null,
        vault_qualified: Boolean(l.product.vault_qualified ?? l.product.vault_discount_eligible ?? true),
        earns_referral_pct: Boolean(l.product.earns_referral_pct ?? l.product.vault_earn_eligible ?? true)
      };
    });

    const effectiveTaxRatePct =
      discountedProductUsd > 0 ? round2((taxUsd / discountedProductUsd) * 100) : DEFAULT_TAX_RATE_PCT;
    const totalChargedUsd = round2(discountedProductUsd + shippingUsd + taxUsd);

    const netEconomics = computeCartNetMetrics({
      discountedSubtotalUsd: discountedProductUsd,
      totalCostUsd,
      shippingUsd,
      taxUsd
    });

    let nonStackNotice = null;
    if (superseded.length > 0) {
      const supText = superseded
        .map((s) => `${s.label} (-$${s.discount_usd.toFixed(2)})`)
        .join(' and ');
      nonStackNotice = `Discounts do not stack: we automatically applied ${winner.label} (-$${winningDiscountUsd.toFixed(
        2
      )}) to give you the lowest price (replacing ${supText}).`;
    }

    const vaultRemainingPct = Math.max(0, vaultAvailablePct - appliedClubPct);

    return {
      item_count: normalizedLines.length,
      quantity: totalQty,
      full_unit_base_usd: normalizedLines[0].unit_base_usd,
      subtotal_full_usd: subtotalFullUsd,
      winning_promotion: winner.kind,
      winning_label: winner.label,
      discount_usd: winningDiscountUsd,
      discounted_product_usd: discountedProductUsd,
      applied_discount_pct: appliedClubPct,
      vault_target_product_id: winner.kind === 'REFERRAL_VAULT' ? vaultTargetProductId : null,
      vault_before_pct: vaultAvailablePct,
      vault_deducted_pct: appliedClubPct,
      vault_remaining_pct: vaultRemainingPct,
      applied_promo_id: appliedPromo ? appliedPromo.id : null,
      applied_promo_code: appliedPromo ? appliedPromo.code : null,
      applied_promo_type: appliedPromo ? appliedPromo.discount_type : null,
      applied_promo_value: appliedPromo ? appliedPromo.discount_value : null,
      candidate_breakdown: {
        store_sale_discount_usd: saleDiscountUsd,
        referral_vault_pct: candidateVaultPct,
        referral_vault_discount_usd: vaultDiscountUsd,
        promo_code: validatedPromo ? validatedPromo.code : null,
        promo_discount_usd: promoDiscountUsd
      },
      superseded_promotions: superseded.map(({ kind, discount_usd, label }) => ({ kind, discount_usd, label })),
      non_stacking_notice: nonStackNotice,
      shipping_usd: shippingUsd,
      shipping_origin_count: originShippingMap.size,
      tax_rate_pct: effectiveTaxRatePct,
      tax_usd: taxUsd,
      total_charged_usd: totalChargedUsd,
      margin_shield: {
        guaranteed_in_green: totalCostUsd <= 0 || netEconomics.net_margin_pct >= MIN_NET_MARGIN_PCT,
        estimated_stripe_fee_usd: netEconomics.stripe_fee_usd,
        estimated_reserve_usd: netEconomics.reserve_usd,
        estimated_net_profit_usd: netEconomics.net_profit_usd,
        estimated_net_margin_pct: netEconomics.net_margin_pct
      },
      lines: finalizedLines
    };
  }

  function evaluateCheckoutDiscounts({
    product,
    quantity = 1,
    wantsClubDiscount = true,
    user = null,
    customerEmail = '',
    rawPromoCode = '',
    nowMs = Date.now()
  }) {
    return evaluateCartDiscounts({
      items: [{ product, quantity }],
      wantsClubDiscount,
      user,
      customerEmail,
      rawPromoCode,
      nowMs
    });
  }

  function reservePromoOnOrder({ promoId, orderId, userId, customerEmail, discountUsd, nowIso }) {
    if (!promoId || !orderId) return false;
    const db = loadPromosDb();
    const promo = db.promos.find((p) => p.id === promoId);
    if (!promo) return false;
    const maxUses = promo.usage_type === 'ONE_TIME' ? 1 : promo.max_uses ? Number(promo.max_uses) : null;
    const committed = Math.max(0, Number(promo.used_count || 0)) + Math.max(0, Number(promo.reserved_count || 0));
    if (maxUses !== null && committed >= maxUses) {
      const err = new Error(`Promo code "${promo.code}" has just reached its usage limit.`);
      err.statusCode = 409;
      throw err;
    }
    promo.reservations = promo.reservations || {};
    if (!promo.reservations[orderId]) {
      promo.reservations[orderId] = {
        order_id: orderId,
        user_id: userId,
        customer_email: String(customerEmail || '').trim().toLowerCase(),
        discount_usd: round2(discountUsd),
        reserved_at: nowIso || new Date().toISOString()
      };
      promo.reserved_count = Object.keys(promo.reservations).length;
      promo.updated_at = nowIso || new Date().toISOString();
      savePromosDb(db);
    }
    return true;
  }

  function finalizePromoRedemption({ promoId, promoCode, orderId, userId, customerEmail, discountUsd, nowIso }) {
    if (!promoId && !promoCode) return false;
    const db = loadPromosDb();
    const promo = db.promos.find(
      (p) => (promoId && p.id === promoId) || (promoCode && p.code.toUpperCase() === String(promoCode).toUpperCase())
    );
    if (!promo) return false;

    promo.reservations = promo.reservations || {};
    if (promo.reservations[orderId]) delete promo.reservations[orderId];
    promo.reserved_count = Object.keys(promo.reservations).length;

    promo.redemptions = Array.isArray(promo.redemptions) ? promo.redemptions : [];
    if (!promo.redemptions.some((r) => r.order_id === orderId)) {
      promo.redemptions.unshift({
        order_id: orderId,
        user_id: userId,
        customer_email: String(customerEmail || '').trim().toLowerCase(),
        discount_usd: round2(discountUsd),
        redeemed_at: nowIso || new Date().toISOString()
      });
    }
    promo.used_count = promo.redemptions.length;
    promo.updated_at = nowIso || new Date().toISOString();
    savePromosDb(db);
    return true;
  }

  function releasePromoOnOrder({ promoId, promoCode, orderId, reverseSettled = false, nowIso }) {
    if (!promoId && !promoCode) return false;
    const db = loadPromosDb();
    const promo = db.promos.find(
      (p) => (promoId && p.id === promoId) || (promoCode && p.code.toUpperCase() === String(promoCode).toUpperCase())
    );
    if (!promo) return false;

    let changed = false;
    if (promo.reservations && promo.reservations[orderId]) {
      delete promo.reservations[orderId];
      promo.reserved_count = Object.keys(promo.reservations).length;
      changed = true;
    }
    if (reverseSettled && Array.isArray(promo.redemptions)) {
      const before = promo.redemptions.length;
      promo.redemptions = promo.redemptions.filter((r) => r.order_id !== orderId);
      if (promo.redemptions.length !== before) {
        promo.used_count = promo.redemptions.length;
        changed = true;
      }
    }
    if (changed) {
      promo.updated_at = nowIso || new Date().toISOString();
      savePromosDb(db);
    }
    return changed;
  }

  function exportUserPromos(userId, userEmail) {
    const db = loadPromosDb();
    const normEmail = String(userEmail || '').trim().toLowerCase();
    const redemptions = [];
    for (const promo of db.promos) {
      for (const r of promo.redemptions || []) {
        if ((userId && r.user_id === userId) || (normEmail && String(r.customer_email || '').toLowerCase() === normEmail)) {
          redemptions.push({
            promo_code: promo.code,
            order_id: r.order_id,
            discount_usd: r.discount_usd,
            redeemed_at: r.redeemed_at
          });
        }
      }
    }
    return redemptions;
  }

  function purgeUserPromos(userId, userEmail) {
    const db = loadPromosDb();
    const normEmail = String(userEmail || '').trim().toLowerCase();
    let changed = false;
    for (const promo of db.promos) {
      if (Array.isArray(promo.redemptions)) {
        for (const r of promo.redemptions) {
          if ((userId && r.user_id === userId) || (normEmail && String(r.customer_email || '').toLowerCase() === normEmail)) {
            r.user_id = 'ANONYMIZED_CCPA';
            r.customer_email = 'anonymized@privacy.invalid';
            changed = true;
          }
        }
      }
      if (promo.reservations && typeof promo.reservations === 'object') {
        for (const key of Object.keys(promo.reservations)) {
          const r = promo.reservations[key];
          if ((userId && r?.user_id === userId) || (normEmail && String(r?.customer_email || '').toLowerCase() === normEmail)) {
            r.user_id = 'ANONYMIZED_CCPA';
            r.customer_email = 'anonymized@privacy.invalid';
            changed = true;
          }
        }
      }
    }
    if (changed) savePromosDb(db);
    return changed;
  }

  return {
    loadPromosDb,
    savePromosDb,
    listAdminPromos,
    createPromo,
    updatePromo,
    deletePromo,
    validatePromoForCustomer,
    validatePromoForCart,
    evaluateCheckoutDiscounts,
    evaluateCartDiscounts,
    reservePromoOnOrder,
    finalizePromoRedemption,
    releasePromoOnOrder,
    exportUserPromos,
    purgeUserPromos
  };
}

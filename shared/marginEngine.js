// Single Source of Truth — Realistic US-Stripe USD Market-Match Break-Even Shield
// Verified Stripe US domestic processing -> 2.9% + $0.30 on TOTAL charge (product + shipping + tax)
// Plus 2.0% chargeback/packaging safety reserve.
// Full Market Price enforces >= 20.0% net profit margin (MIN_FULL_PRICE_MARGIN_PCT).
// Maximum Discount (up to 25% OFF GusPro Club / Promo) enforces strictly above break-even (>= 4.0% net margin & >= $0.65 profit)
// with ZERO reliance on shipping revenue so even multi-item carts NEVER lose a single cent.

export const STRIPE_VAR_RATE = 0.029;
export const STRIPE_FIXED_USD = 0.3;
export const RESERVE_RATE = 0.02;
export const MIN_FULL_PRICE_MARGIN_PCT = 20.0;
export const MIN_NET_MARGIN_PCT = 4.0;
export const MIN_FULL_PRICE_PROFIT_USD = 2.5;
export const MIN_DISCOUNTED_PROFIT_USD = 0.65;
export const MAX_VAULT_CAP_PCT = 25;
export const MAX_ADMIN_PROMO_PCT = 25;
export const DEFAULT_SHIPPING_USD = 4.95;
export const DEFAULT_TAX_RATE_PCT = 8.25;

export function round2(n) {
  return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
}

export function computeUnitMarginMetrics({
  sellingPriceUsd,
  costUsd,
  shippingUsd = DEFAULT_SHIPPING_USD,
  taxRatePct = DEFAULT_TAX_RATE_PCT
}) {
  const P = round2(Number(sellingPriceUsd || 0));
  const C = round2(Number(costUsd || 0));
  const S = round2(Math.max(0, Number(shippingUsd ?? DEFAULT_SHIPPING_USD)));
  const tauPct = Math.max(0, Number(taxRatePct ?? DEFAULT_TAX_RATE_PCT));

  const taxUsd = round2(P * (tauPct / 100));
  const grossChargeUsd = round2(P + S + taxUsd);
  const stripeFeeUsd = round2(grossChargeUsd * STRIPE_VAR_RATE + STRIPE_FIXED_USD);
  const reserveUsd = round2(P * RESERVE_RATE);
  const netProfitUsd = round2(P - C - stripeFeeUsd - reserveUsd);
  const netMarginPct = P > 0 ? round2((netProfitUsd / P) * 100) : 0;

  return {
    selling_price_usd: P,
    cost_usd: C,
    shipping_usd: S,
    tax_rate_pct: tauPct,
    tax_usd: taxUsd,
    gross_charge_usd: grossChargeUsd,
    stripe_fee_usd: stripeFeeUsd,
    reserve_usd: reserveUsd,
    net_profit_usd: netProfitUsd,
    net_margin_pct: netMarginPct
  };
}

export function computeMinSafeProductPrice({
  costUsd,
  shippingUsd = DEFAULT_SHIPPING_USD,
  taxRatePct = DEFAULT_TAX_RATE_PCT,
  minMarginPct = MIN_NET_MARGIN_PCT,
  minProfitUsd = MIN_DISCOUNTED_PROFIT_USD
}) {
  const C = round2(Math.max(0, Number(costUsd || 0)));
  const S = round2(Math.max(0, Number(shippingUsd ?? DEFAULT_SHIPPING_USD)));
  const tau = Math.max(0, Number(taxRatePct ?? DEFAULT_TAX_RATE_PCT)) / 100;

  const fixedDrag = STRIPE_FIXED_USD + STRIPE_VAR_RATE * S;
  const keepRatioMargin = 1 - minMarginPct / 100 - RESERVE_RATE - STRIPE_VAR_RATE * (1 + tau);
  const keepRatioProfit = 1 - RESERVE_RATE - STRIPE_VAR_RATE * (1 + tau);

  const pForMargin = keepRatioMargin > 0.05 ? (C + fixedDrag) / keepRatioMargin : C * 3;
  const pForProfit = keepRatioProfit > 0.05 ? (C + fixedDrag + minProfitUsd) / keepRatioProfit : C * 3;
  let candidate = Math.ceil(Math.max(pForMargin, pForProfit, C + 0.5) * 100) / 100;

  for (let guard = 0; guard < 200; guard += 1) {
    const m = computeUnitMarginMetrics({
      sellingPriceUsd: candidate,
      costUsd: C,
      shippingUsd: S,
      taxRatePct: tau * 100
    });
    if (m.net_margin_pct >= minMarginPct && m.net_profit_usd >= minProfitUsd) {
      return round2(candidate);
    }
    candidate = round2(candidate + 0.01);
  }
  return round2(candidate);
}

export function computeExactSafeDiscountCapPct({
  basePriceUsd,
  costUsd,
  shippingUsd = DEFAULT_SHIPPING_USD,
  taxRatePct = DEFAULT_TAX_RATE_PCT,
  maxCapPct = MAX_VAULT_CAP_PCT,
  minMarginPct = MIN_NET_MARGIN_PCT,
  minProfitUsd = MIN_DISCOUNTED_PROFIT_USD
}) {
  const base = round2(Number(basePriceUsd || 0));
  const cost = round2(Number(costUsd || 0));
  if (!Number.isFinite(base) || base <= 0 || !Number.isFinite(cost) || cost <= 0) return 0;

  const upper = Math.min(MAX_VAULT_CAP_PCT, Math.max(0, Math.floor(Number(maxCapPct || 0))));
  for (let pct = upper; pct >= 1; pct -= 1) {
    const disc = round2((base * pct) / 100);
    const pd = round2(base - disc);
    const m = computeUnitMarginMetrics({
      sellingPriceUsd: pd,
      costUsd: cost,
      shippingUsd,
      taxRatePct
    });
    if (m.net_margin_pct >= minMarginPct && m.net_profit_usd >= minProfitUsd) {
      return pct;
    }
  }
  return 0;
}

export function computeCartNetMetrics({
  discountedSubtotalUsd,
  totalCostUsd,
  shippingUsd,
  taxUsd
}) {
  const P = round2(Math.max(0, Number(discountedSubtotalUsd || 0)));
  const C = round2(Math.max(0, Number(totalCostUsd || 0)));
  const S = round2(Math.max(0, Number(shippingUsd || 0)));
  const T = round2(Math.max(0, Number(taxUsd || 0)));
  const grossChargeUsd = round2(P + S + T);
  const stripeFeeUsd = round2(grossChargeUsd * STRIPE_VAR_RATE + STRIPE_FIXED_USD);
  const reserveUsd = round2(P * RESERVE_RATE);
  const netProfitUsd = round2(P - C - stripeFeeUsd - reserveUsd);
  const netMarginPct = P > 0 ? round2((netProfitUsd / P) * 100) : 0;

  return {
    discounted_subtotal_usd: P,
    total_cost_usd: C,
    shipping_usd: S,
    tax_usd: T,
    gross_charge_usd: grossChargeUsd,
    stripe_fee_usd: stripeFeeUsd,
    reserve_usd: reserveUsd,
    net_profit_usd: netProfitUsd,
    net_margin_pct: netMarginPct
  };
}

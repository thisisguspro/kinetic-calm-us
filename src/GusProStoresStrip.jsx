import React from 'react';
import { Sparkles, ArrowRight } from 'lucide-react';

const GUSPRO_MALL_BR_URL = 'https://guspro-district.onrender.com/?region=BR';
const GUSPRO_MALL_US_URL = 'https://guspro-district.onrender.com/?region=US';

export default function GusProStoresStrip({
  currentSlug = 'la-petite-lune',
  locale = 'pt-BR',
  userDiscountPct = 0,
  isSignedIn = false,
  mallUrl = '',
  accentColor = '#721828',
  bgColor = '#1c1517',
  textColor = '#f7efe6',
  goldColor = '#d4af37'
}) {
  const isPt = String(locale || 'pt-BR').toLowerCase().startsWith('pt');
  const resolvedMallUrl =
    String(mallUrl || '').trim() ||
    (isPt ? GUSPRO_MALL_BR_URL : GUSPRO_MALL_US_URL);

  return (
    <section
      data-store-slug={currentSlug}
      aria-label={isPt ? 'Outras lojas GusPro com desconto compartilhado' : 'Other GusPro stores with shared discount'}
      style={{
        width: '100%',
        background: bgColor,
        color: textColor,
        borderBottom: `1px solid ${goldColor}40`,
        fontSize: '13px',
        lineHeight: 1.4
      }}
    >
      <div
        style={{
          maxWidth: '1280px',
          margin: '0 auto',
          padding: '8px 16px',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px 16px'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '5px',
              background: accentColor,
              color: '#fff',
              padding: '3px 9px',
              borderRadius: '999px',
              fontSize: '11px',
              fontWeight: 700,
              letterSpacing: '0.06em',
              textTransform: 'uppercase'
            }}
          >
            <Sparkles size={12} aria-hidden="true" />
            {isPt ? 'Clube GusPro %' : 'GusPro % Club'}
          </span>
          <span style={{ opacity: 0.94 }}>
            {isSignedIn
              ? isPt
                ? `Seu saldo (${userDiscountPct}% OFF) vale em todas as lojas GusPro com o mesmo login.`
                : `Your vault (${userDiscountPct}% OFF) works across all GusPro stores with the same login.`
              : isPt
              ? 'Ganhe e use seu saldo % em todas as lojas GusPro com o mesmo login Google.'
              : 'Earn and spend your % discount across all GusPro stores under the same Google login.'}
          </span>
        </div>

        <a
          href={resolvedMallUrl}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            background: 'transparent',
            color: goldColor,
            border: `1px solid ${goldColor}88`,
            borderRadius: '999px',
            padding: '5px 12px',
            minHeight: '34px',
            cursor: 'pointer',
            fontWeight: 600,
            fontSize: '12px',
            whiteSpace: 'nowrap',
            textDecoration: 'none'
          }}
        >
          <span>
            {isPt ? 'Ver outras lojas GusPro com desconto %' : 'See other GusPro stores with % discount'}
          </span>
          <ArrowRight size={14} aria-hidden="true" />
        </a>
      </div>
    </section>
  );
}

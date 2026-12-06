import React, { useState } from 'react';
import { Sparkles, ExternalLink, ChevronDown, ChevronUp, ShieldCheck } from 'lucide-react';

const BR_STORES = [
  {
    slug: 'la-petite-lune',
    name: 'La Petite Lune',
    tagline: 'Bolsas, Joias, Relógios & Beleza',
    url: 'https://la-petite-lune.onrender.com'
  },
  {
    slug: 'maison-lumiere-br',
    name: 'Maison Lumière',
    tagline: 'Alta Joalheria & Semijoias 18K',
    url: 'https://maison-lumiere-br.onrender.com'
  },
  {
    slug: 'maison-noir-br',
    name: 'Maison Noir',
    tagline: 'Masculino, Couro & Alta Perfumaria',
    url: 'https://maison-noir-br.onrender.com'
  }
];

const US_STORES = [
  {
    slug: 'maison-cinder-us',
    name: 'Atelier Braise',
    tagline: 'Home Sanctuary & Candle Care',
    url: 'https://atelier-braise-us.onrender.com'
  },
  {
    slug: 'monolith-edc-us',
    name: 'Titanium Lab',
    tagline: 'Precision Everyday Carry & Desk',
    url: 'https://titanium-lab-us.onrender.com'
  },
  {
    slug: 'sensory-haven-us',
    name: 'Kinetic Calm',
    tagline: 'Tactile Desk Calm & Sensory',
    url: 'https://kinetic-calm-us.onrender.com'
  }
];

export default function GusProStoresStrip({
  currentSlug = 'la-petite-lune',
  locale = 'pt-BR',
  userDiscountPct = 0,
  isSignedIn = false,
  accentColor = '#721828',
  bgColor = '#1c1517',
  textColor = '#f7efe6',
  goldColor = '#d4af37'
}) {
  const [expanded, setExpanded] = useState(false);
  const isPt = String(locale || 'pt-BR').toLowerCase().startsWith('pt');
  const regionalStores = isPt ? BR_STORES : US_STORES;
  const siblingStores = regionalStores.filter((s) => s.slug !== currentSlug);
  const otherRegionStores = isPt ? US_STORES : BR_STORES;

  return (
    <section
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

        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            background: 'transparent',
            color: goldColor,
            border: `1px solid ${goldColor}88`,
            borderRadius: '999px',
            padding: '5px 12px',
            minHeight: '32px',
            cursor: 'pointer',
            fontWeight: 600,
            fontSize: '12px',
            whiteSpace: 'nowrap'
          }}
        >
          <span>
            {isPt ? 'Ver outras lojas GusPro com desconto %' : 'See other GusPro stores with % discount'}
          </span>
          {expanded ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
        </button>
      </div>

      {expanded && (
        <div
          style={{
            maxWidth: '1280px',
            margin: '0 auto',
            padding: '10px 16px 14px',
            borderTop: `1px solid ${goldColor}26`
          }}
        >
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
              gap: '10px'
            }}
          >
            {siblingStores.map((st) => (
              <a
                key={st.slug}
                href={st.url}
                target="_blank"
                rel="noopener noreferrer"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '10px',
                  padding: '10px 14px',
                  borderRadius: '8px',
                  background: 'rgba(255,255,255,0.06)',
                  border: `1px solid ${goldColor}45`,
                  color: textColor,
                  textDecoration: 'none'
                }}
              >
                <div>
                  <div style={{ fontWeight: 700, fontSize: '13px', color: goldColor }}>{st.name}</div>
                  <div style={{ fontSize: '11.5px', opacity: 0.85 }}>{st.tagline}</div>
                </div>
                <ExternalLink size={14} style={{ flexShrink: 0, color: goldColor }} aria-hidden="true" />
              </a>
            ))}
          </div>

          <div
            style={{
              marginTop: '10px',
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
              fontSize: '11.5px',
              opacity: 0.82
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
              <ShieldCheck size={13} style={{ color: goldColor }} aria-hidden="true" />
              {isPt
                ? 'Login único Google • Saldo de até 25% OFF sincronizado automaticamente entre boutiques.'
                : 'Single Google Login • Up to 25% OFF vault balance automatically synced across boutiques.'}
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <span>{isPt ? 'Boutiques EUA (USD):' : 'Brazil Boutiques (BRL):'}</span>
              {otherRegionStores.map((st) => (
                <a
                  key={st.slug}
                  href={st.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ color: goldColor, textDecoration: 'underline' }}
                >
                  {st.name}
                </a>
              ))}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

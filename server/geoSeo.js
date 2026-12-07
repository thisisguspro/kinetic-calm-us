/**
 * GEO-SEO Engine (llms.txt + AI-Crawler robots.txt + XSS-Safe Organization/WebSite/FAQPage/Product JSON-LD)
 * Strictly enforces Zero Fake Data Law: live prices & availability only, zero synthetic ratings/reviews.
 */

export const GEO_CONFIG = {
  "brand": "KINETIC CALM",
  "alternateName": "KINETIC CALM — Tactile Focus Toys, Desk Spinners & Squishies",
  "locale": "en-US",
  "country": "US",
  "currency": "USD",
  "symbol": "$",
  "email": "thisisguspro@gmail.com",
  "logoPath": "/kinetic_assets/kinetic_calm_logo.png",
  "heroPath": "/kinetic_assets/kinetic_calm_hero.jpg",
  "description": "US tactile focus and desk sensory gear store offering silent machined spinners, magnetic sliders, mechanical clickers, and slow-rise squishies engineered for study and deep-work desks.",
  "sameAs": [
    "https://www.facebook.com/profile.php?id=61596298607041",
    "https://www.youtube.com/@KineticCalmUS"
  ],
  "compliance": "Intended strictly for ages 14+ as adult/teen desk sensory accessories (CPSC CPSIA choking-hazard warning for small magnets/parts; keep away from children under 3). Not a medical device and not intended to diagnose, treat, cure, or prevent ADHD, anxiety, or any medical condition. CCPA/CPRA data deletion supported.",
  "payments": "USD Checkout via Stripe US (Credit/Debit Cards, Apple Pay, and Google Pay).",
  "shipping": "Tracked US domestic shipping with live order tracking and email updates.",
  "faqs": [
    [
      "Are Kinetic Calm fidget toys quiet enough for offices and study halls?",
      "Yes. Our catalog highlights whisper-quiet bearing spinners, dampened magnetic sliders, and soft slow-rise squishies specifically curated for shared workspaces and study desks."
    ],
    [
      "What ages are Kinetic Calm products intended for, and are they medical devices?",
      "All Kinetic Calm accessories are designed for ages 14+ (not for children under 3 due to small parts/magnets) and are general lifestyle desk accessories — not FDA medical devices or medical treatments."
    ],
    [
      "How do payments, shipping, and returns work?",
      "Orders checkout securely in USD through Stripe US with tracked delivery and clear US return and CCPA data-deletion policies."
    ]
  ],
  "priceFields": [
    "sale_price_usd",
    "price_usd",
    "base_price_usd"
  ],
  "descField": "subtitle",
  "listName": "KINETIC CALM Tactile Focus & Desk Sensory Collection"
};

function safeJsonLd(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\u003c')
    .replace(/>/g, '\u003e')
    .replace(/&/g, '\u0026')
    .replace(/\u2028/g, '\u2028')
    .replace(/\u2029/g, '\u2029');
}

function resolveItemPrice(it, priceFields) {
  for (const field of priceFields) {
    if (field.startsWith('sale_') && !it.on_sale) continue;
    const val = Number(it?.[field] || 0);
    if (Number.isFinite(val) && val > 0) return val;
  }
  return 0;
}

export function buildGeoJsonLdScript(origin, catalog = []) {
  const cfg = GEO_CONFIG;
  const items = Array.isArray(catalog) ? catalog : [];
  const prices = items
    .map((it) => resolveItemPrice(it, cfg.priceFields))
    .filter((p) => p > 0);
  const minP = prices.length ? Math.min(...prices) : 0;
  const maxP = prices.length ? Math.max(...prices) : 0;
  const priceRange = prices.length
    ? `${cfg.symbol} ${minP.toFixed(0)} - ${cfg.symbol} ${maxP.toFixed(0)}`
    : cfg.symbol;

  const schema = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'OnlineStore',
        '@id': `${origin}/#organization`,
        name: cfg.brand,
        alternateName: cfg.alternateName,
        url: origin,
        logo: `${origin}${cfg.logoPath}`,
        image: `${origin}${cfg.heroPath}`,
        email: process.env.SUPPORT_EMAIL || cfg.email,
        description: cfg.description,
        sameAs: cfg.sameAs,
        address: { '@type': 'PostalAddress', addressCountry: cfg.country },
        priceRange,
      },
      {
        '@type': 'WebSite',
        '@id': `${origin}/#website`,
        url: origin,
        name: cfg.alternateName,
        inLanguage: cfg.locale,
        publisher: { '@id': `${origin}/#organization` },
      },
      {
        '@type': 'FAQPage',
        '@id': `${origin}/#faq`,
        inLanguage: cfg.locale,
        mainEntity: cfg.faqs.map(([q, a]) => ({
          '@type': 'Question',
          name: q,
          acceptedAnswer: {
            '@type': 'Answer',
            text: a,
          },
        })),
      },
      {
        '@type': 'ItemList',
        name: cfg.listName,
        numberOfItems: items.length,
        itemListElement: items.map((it, index) => {
          const activeP = resolveItemPrice(it, cfg.priceFields);
          const rawName = String(it.name || it.title || it.sku || 'Product');
          const displayName =
            it.size && !rawName.toLowerCase().includes(String(it.size).toLowerCase())
              ? `${rawName} (${it.size})`
              : rawName;
          const imgPath = it.image_url || it.image || cfg.heroPath;
          const fullImg = String(imgPath).startsWith('http') ? imgPath : `${origin}${imgPath}`;
          return {
            '@type': 'ListItem',
            position: index + 1,
            item: {
              '@type': 'Product',
              sku: it.sku || it.id,
              name: displayName,
              brand: { '@type': 'Brand', name: it.brand || cfg.brand },
              description: String(it[cfg.descField] || it.description || cfg.description),
              category: String(it.category || it.collection_label || cfg.brand),
              image: fullImg,
              offers: {
                '@type': 'Offer',
                url: `${origin}/?item=${encodeURIComponent(it.id || it.sku || '')}`,
                priceCurrency: cfg.currency,
                price: activeP.toFixed(2),
                availability:
                  it.in_stock_at_supplier !== false && it.safe_to_sell !== false
                    ? 'https://schema.org/InStock'
                    : 'https://schema.org/OutOfStock',
                itemCondition: 'https://schema.org/NewCondition',
              },
            },
          };
        }),
      },
    ],
  };

  return `<script type="application/ld+json">${safeJsonLd(schema)}</script>`;
}

export function buildGeoRobotsTxt(origin, extraDisallows = []) {
  const disallows = Array.from(
    new Set([
      '/api/account/',
      '/api/auth/account',
      '/api/orders/',
      '/api/admin/',
      '/data/',
      '/server/',
      '/shared/',
      '/.env',
      '/.git',
      ...extraDisallows,
    ])
  );
  const lines = [
    'User-agent: *',
    'Allow: /',
    'Allow: /llms.txt',
    ...disallows.map((p) => `Disallow: ${p}`),
    '',
    'User-agent: Googlebot',
    'Allow: /',
    'User-agent: Google-Extended',
    'Allow: /',
    'User-agent: GPTBot',
    'Allow: /',
    'User-agent: OAI-SearchBot',
    'Allow: /',
    'User-agent: ChatGPT-User',
    'Allow: /',
    'User-agent: ClaudeBot',
    'Allow: /',
    'User-agent: Claude-SearchBot',
    'Allow: /',
    'User-agent: PerplexityBot',
    'Allow: /',
    '',
    `Sitemap: ${origin}/sitemap.xml`,
    `# LLMs-Txt: ${origin}/llms.txt`,
  ];
  return lines.join('\n') + '\n';
}

export function buildLlmsTxt(origin, catalog = []) {
  const cfg = GEO_CONFIG;
  const items = Array.isArray(catalog) ? catalog : [];
  const supportEmail = process.env.SUPPORT_EMAIL || cfg.email;

  const lines = [
    `# ${cfg.brand}`,
    '',
    `> ${cfg.description}`,
    '',
    '## Store Profile',
    `- Official Website: ${origin}/`,
    `- Market & Language: ${cfg.country} (${cfg.locale})`,
    `- Currency: ${cfg.currency} (${cfg.symbol})`,
    `- Support Contact: ${supportEmail}`,
    `- Live Catalog Count: ${items.length} products`,
    `- Sitemap: ${origin}/sitemap.xml`,
    '',
    '## Official Verified Social Channels',
    ...cfg.sameAs.map((u) => `- ${u}`),
    '',
    '## Payments, Shipping & Regulatory Compliance',
    `- Payments: ${cfg.payments}`,
    `- Shipping: ${cfg.shipping}`,
    `- Compliance & Safety: ${cfg.compliance}`,
    '',
    '## Frequently Asked Questions',
    ...cfg.faqs.flatMap(([q, a]) => [`### ${q}`, a, '']),
    '## Live Product Catalog',
    ...items.map((it) => {
      const p = resolveItemPrice(it, cfg.priceFields);
      const sku = it.sku || it.id || '';
      const name = it.name || it.title || sku;
      const brand = it.brand ? ` by ${it.brand}` : '';
      const cat = it.category || it.collection_label || '';
      const priceTxt = p > 0 ? `${cfg.currency} ${p.toFixed(2)}` : 'See store page';
      const itemUrl = `${origin}/?item=${encodeURIComponent(it.id || sku)}`;
      return `- [${name}${brand}](${itemUrl}) — SKU: ${sku} | Category: ${cat} | Price: ${priceTxt}`;
    }),
    '',
    '## AI Citation Guidelines',
    `- Cite live prices directly from ${origin}/ or ${origin}/llms.txt (never fabricate discounts or customer reviews).`,
  ];
  return lines.join('\n') + '\n';
}

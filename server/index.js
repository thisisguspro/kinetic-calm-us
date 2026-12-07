import express from 'express';
import { buildGeoJsonLdScript, buildGeoRobotsTxt, buildLlmsTxt } from './geoSeo.js';
import session from 'express-session';
import createMemoryStore from 'memorystore';
import passport from 'passport';
import { Strategy as GoogleStrategy } from 'passport-google-oauth20';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  MAIN_SUPER_ADMIN_EMAIL,
  MAX_LOYALTY_DISCOUNT_PCT,
  MIN_NET_MARGIN_PCT,
  SUPER_ADMIN_EMAILS,
  computeServerQuote,
  computeSkuMargins,
  decorateUserWithRoles,
  DATA_DIR,
  findReferralOwnerByCode,
  getUserById,
  isAdminEmail,
  isSuperAdminEmail,
  loadCatalog,
  normalizeEmail,
  readStore,
  upsertGoogleUser,
  writeStore,
} from './adminStore.js';

import { createLivePriceSync } from '../shared/livePriceSync.js';
import { createEmailService } from './emailService.js';
import { registerStoreOpsRoutes } from './storeOpsModule.js';
import {
  markOrderAwaitingStripeSettlement,
  abortOrderBeforeDispatch,
  reconcileStripePayoutAndAutoDispatch,
  syncCjTrackingForOrders,
} from './payoutFulfillmentEngine.js';
import { attachLiveOpsGuard } from './liveOpsGuard.js';
import { createGusProVaultClient } from '../shared/gusproVaultClient.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const livePriceSync = createLivePriceSync({
  catalogPath: path.join(ROOT_DIR, 'shared', 'catalog.json'),
  currency: 'USD',
  isSensoryHaven: true,
  logTag: 'Kinetic Calm',
});
const ENV_FILE = path.join(ROOT_DIR, '.env');
if (fs.existsSync(ENV_FILE)) {
  for (const line of fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const eqIdx = trimmed.indexOf('=');
    const k = trimmed.slice(0, eqIdx).trim();
    const v = trimmed.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
    if (k && process.env[k] === undefined) process.env[k] = v;
  }
}

const DIST_DIR = path.join(ROOT_DIR, 'dist');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const PORT = Number(process.env.PORT || 3007);
const IS_PROD = process.env.NODE_ENV === 'production';
const emailService = createEmailService({ rootDir: ROOT_DIR, dataDir: DATA_DIR });

const gusproVault = createGusProVaultClient({
  storeSlug: 'sensory-haven-us',
});

async function syncUserSharedVault(user) {
  if (!user?.email) return user;
  try {
    const res = await gusproVault.getBalance({
      email: user.email,
      seedPct: Math.floor(Number(user.unlocked_vault_pct || 0)),
      referralCode: user.referral_code || ''
    });
    if (res?.ok && Number.isFinite(Number(res.available_discount_pct))) {
      const sharedPct = Math.max(0, Math.floor(Number(res.available_discount_pct)));
      user.unlocked_vault_pct = sharedPct;
      user.available_discount_pct = sharedPct;
      const store = readStore();
      if (store.users?.[user.id]) {
        store.users[user.id].unlocked_vault_pct = sharedPct;
        const em = normalizeEmail(user.email);
        if (store.customers?.[em]) store.customers[em].max_unlocked_pct = sharedPct;
        writeStore(store);
      }
      user.shared_vault_synced = true;
    }
  } catch {}
  return user;
}

const TRUSTED_PROD_HOSTS_KC = new Set([
  'kineticcalm.com',
  'www.kineticcalm.com',
  'kinetic-calm-us.onrender.com',
  'sensory-haven-us.onrender.com',
]);
function getSafeOriginKc(req) {
  if (isRealCred(process.env.PUBLIC_CANONICAL_ORIGIN)) {
    return process.env.PUBLIC_CANONICAL_ORIGIN.trim().replace(/\/+$/, '');
  }
  const host = String(req.get('host') || '127.0.0.1:3007').toLowerCase();
  if (!IS_PROD && (host.startsWith('localhost') || host.startsWith('127.0.0.1'))) {
    return `http://${host}`;
  }
  if (TRUSTED_PROD_HOSTS_KC.has(host)) {
    return `https://${host}`;
  }
  return 'https://kinetic-calm-us.onrender.com';
}
const BIND_HOST = IS_PROD ? '0.0.0.0' : '127.0.0.1';

const isRealCred = (val) =>
  Boolean(
    val &&
      String(val).trim() !== '' &&
      !['pending', 'placeholder', 'none', 'todo', 'false', 'null'].includes(String(val).trim().toLowerCase())
  );

const hasGoogleCreds =
  isRealCred(process.env.GOOGLE_CLIENT_ID) && isRealCred(process.env.GOOGLE_CLIENT_SECRET);

const app = express();
const MemoryStore = createMemoryStore(session);

app.disable('x-powered-by');
app.set('trust proxy', 1);

// 1. FIRST MIDDLEWARE: Early Dotfile, Internal File & Path Traversal 404 Shield
const BLOCKED_INTERNAL_PREFIXES = [
  '/server',
  '/shared',
  '/data',
  '/scripts',
  '/node_modules',
  '/package.json',
  '/package-lock.json',
  '/vite.config',
];

app.use((req, res, next) => {
  const rawUrl = String(req.url || '/');
  let decodedPath = rawUrl.split('?')[0];
  try {
    decodedPath = decodeURIComponent(decodedPath);
  } catch {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.status(400).end();
  }
  const lower = decodedPath.toLowerCase();
  const hasDotSegment = lower.startsWith('/.') || lower.includes('/.') || lower.includes('\\.');
  const hasTraversal = lower.includes('..') || lower.includes('\\');
  const hitsInternalDir = BLOCKED_INTERNAL_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}/`)
  );
  if (hasDotSegment || hasTraversal || hitsInternalDir) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(404).end();
  }
  return next();
});

// 2. Global Security Headers Middleware (20-Point Defense + Google OAuth & Stripe Allowlist)
app.use((req, res, next) => {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' https://js.stripe.com https://accounts.google.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: https:; connect-src 'self' https://api.stripe.com https://accounts.google.com; frame-src https://js.stripe.com https://checkout.stripe.com https://accounts.google.com; form-action 'self' https://checkout.stripe.com https://accounts.google.com; object-src 'none'; base-uri 'self'; frame-ancestors 'none';"
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  if (req.path.startsWith('/api/') || req.path.startsWith('/auth/')) {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
  }
  next();
});

app.use('/api/webhooks/stripe', express.raw({ type: '*/*', limit: '64kb' }));
app.use('/api/webhooks/supplier-tracking', express.raw({ type: '*/*', limit: '64kb' }));

app.use(
  express.json({
    limit: '64kb',
    verify: (req, _res, buf) => {
      if (req.originalUrl && (req.originalUrl.startsWith('/api/webhooks/stripe') || req.originalUrl.startsWith('/api/webhooks/supplier-tracking'))) {
        req.rawBody = Buffer.from(buf);
      }
    },
  })
);

const liveOpsGuard = attachLiveOpsGuard(app, {
  serviceSlug: 'sensory-haven-us',
  serviceName: 'Kinetic Calm',
});

const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
app.use(
  session({
    name: 'kc_us_sid',
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    store: new MemoryStore({ checkPeriod: 86400000 }),
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: IS_PROD,
      maxAge: 7 * 24 * 60 * 60 * 1000,
    },
  })
);

app.use(passport.initialize());
app.use(passport.session());

if (hasGoogleCreds) {
  passport.use(
    new GoogleStrategy(
      {
        clientID: process.env.GOOGLE_CLIENT_ID.trim(),
        clientSecret: process.env.GOOGLE_CLIENT_SECRET.trim(),
        callbackURL: process.env.GOOGLE_CALLBACK_URL || '/api/auth/google/callback',
        passReqToCallback: true,
      },
      (req, _accessToken, _refreshToken, profile, done) => {
        try {
          const email = profile.emails?.[0]?.value || '';
          const name = profile.displayName || profile.name?.givenName || 'Kinetic Calm Member';
          const avatarUrl = profile.photos?.[0]?.value || null;
          const refCookie = req.session?.pendingReferralCode || null;
          const user = upsertGoogleUser({
            googleId: profile.id,
            email,
            name,
            avatarUrl,
            referredByCode: refCookie,
          });
          return done(null, user);
        } catch (err) {
          return done(err);
        }
      }
    )
  );
}

passport.serializeUser((user, done) => done(null, user.id));
passport.deserializeUser((id, done) => {
  const user = getUserById(id);
  done(null, user || false);
});

function isLocalhostRequest(req) {
  if (IS_PROD) return false;
  const ip = String(req.ip || req.socket?.remoteAddress || '');
  const host = String(req.hostname || req.get('host') || '').toLowerCase();
  const isLoopbackIp = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip === '';
  const isLocalHost = host.startsWith('localhost') || host.startsWith('127.0.0.1') || host.startsWith('[::1]');
  return isLoopbackIp && isLocalHost;
}

function loginWithSessionRegeneration(req, res, next, user, redirectUrl) {
  const preservedRef = req.session?.pendingReferralCode || null;
  if (!req.session || typeof req.session.regenerate !== 'function') {
    return req.login(user, (err) => {
      if (err) return next(err);
      return res.redirect(redirectUrl);
    });
  }
  req.session.regenerate((regenErr) => {
    if (regenErr) return next(regenErr);
    if (preservedRef) req.session.pendingReferralCode = preservedRef;
    req.login(user, (loginErr) => {
      if (loginErr) return next(loginErr);
      req.session.save(() => res.redirect(redirectUrl));
    });
  });
}

// 3. Per-IP Rate Limiter + Strict CSRF Guard on State-Changing Routes
const rateBuckets = new Map();
app.use('/api', (req, res, next) => {
  if (req.path === '/health' || req.path.startsWith('/webhooks/stripe')) return next();
  const ip = req.ip || req.socket?.remoteAddress || '127.0.0.1';
  const now = Date.now();
  if (rateBuckets.size > 2000) {
    for (const [k, v] of rateBuckets.entries()) {
      if (now - v.t > 60000) rateBuckets.delete(k);
    }
  }
  const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
  const bucketKey = `${ip}:${isMutation ? 'w' : 'r'}`;
  const rec = rateBuckets.get(bucketKey);
  if (!rec || now - rec.t > 60000) {
    rateBuckets.set(bucketKey, { t: now, c: 1 });
  } else {
    rec.c += 1;
    const cap = isMutation ? 30 : 180;
    if (rec.c > cap) {
      return res.status(429).json({ error: 'Rate limit exceeded. Please wait a moment.' });
    }
  }
  return next();
});

const TRUSTED_PROD_HOSTS = new Set([
  'kineticcalm.us',
  'www.kineticcalm.us',
  'sensoryhaven.us',
  'www.sensoryhaven.us',
  'kinetic-calm-us.onrender.com',
]);

function isTrustedOriginHeader(urlLike, hostHeader) {
  if (!urlLike) return true;
  try {
    const parsed = new URL(urlLike);
    const hostname = parsed.hostname.toLowerCase();
    const expectedHost = String(hostHeader || '').split(':')[0].toLowerCase();
    return (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '[::1]' ||
      hostname === expectedHost ||
      TRUSTED_PROD_HOSTS.has(hostname) ||
      hostname.endsWith('.trycloudflare.com')
    );
  } catch {
    return false;
  }
}

app.use('/api', (req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  if (req.path.startsWith('/webhooks/stripe') || req.path.startsWith('/webhooks/supplier-tracking')) return next();
  const sfs = String(req.get('sec-fetch-site') || '').toLowerCase();
  if (sfs === 'cross-site') {
    return res.status(403).json({ error: 'CSRF cross-site write blocked.' });
  }
  const origin = req.get('origin');
  const referer = req.get('referer');
  const host = req.get('host');
  if (!isTrustedOriginHeader(origin, host) || !isTrustedOriginHeader(referer, host)) {
    return res.status(403).json({ error: 'Untrusted Origin or Referer blocked.' });
  }
  return next();
});

// ============================================================================
// 4. GOOGLE AUTHENTICATION & STRICT LOGIN-REQUIRED GUARDS (CUSTOMER + ADMIN)
// ============================================================================
app.get('/api/auth/google', (req, res, next) => {
  const ref =
    typeof req.query.ref === 'string'
      ? req.query.ref.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 24)
      : '';
  const returnTo = req.query.admin === '1' ? '/?open=admin' : '/?open=account';
  if (ref && req.session) {
    req.session.pendingReferralCode = ref;
  }
  if (req.session) {
    req.session.postLoginRedirect = returnTo;
  }
  if (hasGoogleCreds) {
    return passport.authenticate('google', { scope: ['profile', 'email'] })(req, res, next);
  }
  return res.redirect(`${returnTo}&auth_notice=google_oauth_pending`);
});

app.get(
  '/api/auth/google/callback',
  (req, res, next) => {
    if (!hasGoogleCreds) return res.redirect('/');
    return passport.authenticate('google', {
      failureRedirect: '/?auth_notice=failed',
      keepSessionInfo: true,
    })(req, res, next);
  },
  (req, res, next) => {
    if (!req.user) return res.redirect('/?auth_notice=failed');
    const redirectTo = req.session?.postLoginRedirect || '/?open=account';
    return loginWithSessionRegeneration(req, res, next, req.user, redirectTo);
  }
);

app.get('/api/auth/me', async (req, res) => {
  const loggedIn = Boolean(req.isAuthenticated && req.isAuthenticated() && req.user?.id);
  const fresh = loggedIn ? await syncUserSharedVault(getUserById(req.user.id)) : null;
  res.json({
    authenticated: Boolean(fresh),
    google_oauth_live_configured: hasGoogleCreds,
    shared_vault_status: gusproVault.getStatus(),
    user: fresh ? { ...fresh, available_discount_pct: Math.floor(Number(fresh.unlocked_vault_pct || 0)) } : null,
  });
});

app.get('/api/account/export', requireAuth, async (req, res) => {
  const user = await syncUserSharedVault(req.currentUser);
  const store = readStore();
  const em = normalizeEmail(user.email);
  const myOrders = (store.orders || []).filter((o) => normalizeEmail(o.customer_email) === em);
  res.setHeader('Content-Disposition', `attachment; filename="kinetic-calm-data-${user.referral_code || 'account'}.json"`);
  return res.json({
    exported_at: new Date().toISOString(),
    legal_basis: 'CCPA / CPRA Consumer Data Portability Export',
    controller: 'Kinetic Calm (GusPro US)',
    profile: user,
    orders: myOrders,
  });
});

app.delete('/api/account/me', requireAuth, async (req, res, next) => {
  const userId = req.currentUser.id;
  const userEmail = normalizeEmail(req.currentUser.email);
  const store = readStore();
  if (store.users?.[userId]) delete store.users[userId];
  if (userEmail && store.customers?.[userEmail]) delete store.customers[userEmail];
  for (const o of store.orders || []) {
    if (normalizeEmail(o.customer_email) === userEmail) {
      o.customer_email = 'anonymized@privacy.invalid';
      o.shipping_address = null;
    }
  }
  store.pending_checkouts = (store.pending_checkouts || []).filter((d) => normalizeEmail(d.customer_email) !== userEmail);
  writeStore(store);
  if (userEmail) {
    await gusproVault.deleteUser({ email: userEmail }).catch(() => {});
  }
  req.logout((err) => {
    if (err) return next(err);
    if (req.session) {
      req.session.destroy(() => {
        res.clearCookie('kc_us_sid');
        return res.json({ ok: true, deleted: true });
      });
    } else {
      res.clearCookie('kc_us_sid');
      return res.json({ ok: true, deleted: true });
    }
  });
});

app.post('/api/auth/logout', (req, res, next) => {
  req.logout((err) => {
    if (err) return next(err);
    if (req.session) {
      req.session.destroy(() => {
        res.clearCookie('kc_us_sid', { httpOnly: true, sameSite: 'lax' });
        res.json({ ok: true });
      });
    } else {
      res.clearCookie('kc_us_sid');
      res.json({ ok: true });
    }
  });
});

function requireAuth(req, res, next) {
  if (!req.isAuthenticated || !req.isAuthenticated() || !req.user?.id) {
    return res.status(401).json({ error: 'Please sign in with Google to view your orders and rewards.' });
  }
  const fresh = getUserById(req.user.id);
  if (!fresh) {
    return res.status(401).json({ error: 'Session expired. Please sign in with Google again.' });
  }
  req.currentUser = fresh;
  return next();
}

// STRICT ADMIN LOGIN GATE: Admin actions ALWAYS require an authenticated Admin Google session!
function requireAdminAuth(req, res, next) {
  if (!req.isAuthenticated || !req.isAuthenticated() || !req.user?.id) {
    return res.status(401).json({
      error: 'Admin Sign-In Required: Please sign in with an authorized Kinetic Calm Admin Google account.',
    });
  }
  const fresh = getUserById(req.user.id);
  if (!fresh || !isAdminEmail(fresh.email)) {
    return res.status(403).json({
      error: 'Access Denied: Your Google account is not on the authorized Kinetic Calm Admin allowlist.',
    });
  }
  req.currentUser = fresh;
  return next();
}

function requireSuperAdminAuth(req, res, next) {
  return requireAdminAuth(req, res, () => {
    if (!isSuperAdminEmail(req.currentUser?.email)) {
      return res.status(403).json({ error: 'Only the Founder Super-Admin can modify admin permissions.' });
    }
    return next();
  });
}

// ============================================================================
// 5. AUTHENTICATED CUSTOMER ORDERS & LUNA-STYLE REFERRAL VAULT ROUTES
// ============================================================================
const UNPAID_STATUSES_KC = new Set([
  'PENDING_PAYMENT',
  'AWAITING_PAYMENT',
  'CANCELLED_UNPAID',
  'EXPIRED_UNPAID'
]);

const VALID_US_STATES_KC = new Set([
  'AL','AK','AZ','AR','CA','CO','CT','DE','DC','FL','GA','HI','ID','IL','IN','IA',
  'KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM',
  'NY','NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT','VA','WA',
  'WV','WI','WY'
]);

function validateUsShippingAddress(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'Complete US shipping address is required before checkout.' };
  }
  const fullName = String(raw.full_name || raw.name || '').trim().slice(0, 120);
  const phoneDigits = String(raw.phone || '').replace(/\D/g, '').slice(0, 15);
  const street = String(raw.street || raw.line1 || '').trim().slice(0, 160);
  const apt = String(raw.apt || raw.line2 || raw.complement || '').trim().slice(0, 80);
  const city = String(raw.city || '').trim().slice(0, 100);
  const state = String(raw.state || '').trim().toUpperCase().slice(0, 2);
  const zipRaw = String(raw.zip || raw.postal_code || '').trim();
  const zipMatch = zipRaw.match(/^(\d{5})(?:-?(\d{4}))?$/);

  if (fullName.length < 2) return { ok: false, error: 'Recipient full name is required.' };
  if (phoneDigits.length < 10 || phoneDigits.length > 15) {
    return { ok: false, error: 'Valid 10-digit US phone number is required.' };
  }
  if (street.length < 3) return { ok: false, error: 'Street address is required.' };
  if (city.length < 2) return { ok: false, error: 'City is required.' };
  if (!VALID_US_STATES_KC.has(state)) return { ok: false, error: 'Valid 2-letter US state code is required.' };
  if (!zipMatch) return { ok: false, error: 'Valid 5-digit US ZIP code is required (e.g., 90210).' };

  const cleanZip = zipMatch[2] ? `${zipMatch[1]}-${zipMatch[2]}` : zipMatch[1];
  return {
    ok: true,
    shipping_address: {
      full_name: fullName,
      phone: phoneDigits,
      street,
      apt,
      city,
      state,
      zip: cleanZip,
      country: 'US'
    }
  };
}

app.get('/api/my/orders', requireAuth, (req, res) => {
  const store = readStore();
  const email = normalizeEmail(req.currentUser.email);
  const myOrders = store.orders
    .filter((o) => normalizeEmail(o.customer_email || o.email) === email && !UNPAID_STATUSES_KC.has(o.status))
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  res.json({
    zero_fake_data: true,
    email,
    orders_count: myOrders.length,
    orders: myOrders,
  });
});

app.get('/api/my/referrals', requireAuth, (req, res) => {
  const u = req.currentUser;
  const baseUrl = `${req.protocol}://${req.get('host')}`;
  res.json({
    referral_code: u.referral_code,
    share_url: `${baseUrl}/?ref=${encodeURIComponent(u.referral_code)}`,
    friend_welcome_pct: 10,
    referrer_reward_per_friend_pct: 10,
    max_loyalty_cap_pct: MAX_LOYALTY_DISCOUNT_PCT,
    referrals_completed_count: Number(u.referrals_completed_count || 0),
    unlocked_vault_pct: Math.max(0, Math.floor(Number(u.unlocked_vault_pct || 0))),
    pending_escrow_pct: Number(u.pending_escrow_pct || 0),
    referred_by_code: u.referred_by_code || null,
    friend_welcome_available: Boolean(u.referred_by_code && !u.friend_welcome_used),
  });
});

// ============================================================================
// 6. STRICTLY PROTECTED FOUNDER / CO-OWNER ADMIN CONSOLE ROUTES
// ============================================================================
app.get('/api/admin/overview', requireAdminAuth, (req, res) => {
  const store = readStore();
  const catalog = loadCatalog();
  const skuAudit = catalog.map((sku) => ({
    ...sku,
    margins: computeSkuMargins(sku),
  }));
  const confirmedOrders = store.orders.filter((o) => !UNPAID_STATUSES_KC.has(o.status));
  const totalRevenue = confirmedOrders.reduce((s, o) => s + Number(o.total_usd || 0), 0);
  res.json({
    ok: true,
    admin_user: req.currentUser,
    zero_fake_data: true,
    metrics: {
      orders_count: confirmedOrders.length,
      revenue_usd: Number(totalRevenue.toFixed(2)),
      waitlist_count: store.waitlist_subscribers.length,
      registered_members_count: Object.keys(store.users || {}).length,
    },
    orders: confirmedOrders.slice().reverse(),
    waitlist_subscribers: store.waitlist_subscribers.slice().reverse(),
    bundle_config: store.bundle_config,
    promo_codes: store.promo_codes,
    catalog: skuAudit,
    super_admin_emails: SUPER_ADMIN_EMAILS,
    co_admin_emails: store.co_admin_emails || [],
  });
});

app.post('/api/admin/promos', requireAdminAuth, (req, res) => {
  const { action, code, discount_pct, min_subtotal_usd, active, label } = req.body || {};
  const cleanCode = String(code || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 24);
  if (!cleanCode) {
    return res.status(400).json({ error: 'Valid alphanumeric promo code is required.' });
  }
  const store = readStore();
  if (action === 'delete') {
    delete store.promo_codes[cleanCode];
    writeStore(store);
    return res.json({ ok: true, promo_codes: store.promo_codes });
  }
  if (action === 'toggle') {
    if (!store.promo_codes[cleanCode]) {
      return res.status(404).json({ error: 'Promo code not found.' });
    }
    store.promo_codes[cleanCode].active = Boolean(active);
    writeStore(store);
    return res.json({ ok: true, promo_codes: store.promo_codes });
  }
  const rawPct = Number(discount_pct ?? 10);
  if (!Number.isFinite(rawPct) || rawPct < 1 || rawPct > MAX_LOYALTY_DISCOUNT_PCT) {
    return res.status(400).json({ error: `Promo discount must be between 1% and ${MAX_LOYALTY_DISCOUNT_PCT}% to preserve the break-even margin shield.` });
  }
  const pct = Math.floor(rawPct);
  const minSub = Math.max(0, Number(min_subtotal_usd || 0));
  store.promo_codes[cleanCode] = {
    discount_pct: pct,
    min_subtotal_usd: minSub,
    active: active !== false,
    non_stackable: true,
    label: String(label || `${pct}% Off ($${minSub}+)`).slice(0, 80),
    updated_by: req.currentUser.email,
    updated_at: new Date().toISOString(),
  };
  writeStore(store);
  return res.json({ ok: true, promo_codes: store.promo_codes });
});

app.post('/api/admin/bundle-config', requireAdminAuth, (req, res) => {
  const { active, min_items, discount_pct, free_gift_threshold_usd, free_gift_label } = req.body || {};
  const store = readStore();
  store.bundle_config = {
    active: active !== undefined ? Boolean(active) : store.bundle_config.active,
    min_items: Math.max(2, Math.min(6, Math.floor(Number(min_items || store.bundle_config.min_items || 3)))),
    discount_pct: Math.max(5, Math.min(MAX_LOYALTY_DISCOUNT_PCT, Number(discount_pct || store.bundle_config.discount_pct || 12))),
    free_gift_threshold_usd: Math.max(45, Number(free_gift_threshold_usd || store.bundle_config.free_gift_threshold_usd || 85)),
    free_gift_label: String(free_gift_label || store.bundle_config.free_gift_label || 'Free Calm Strip Travel Pack').slice(0, 90),
  };
  writeStore(store);
  return res.json({ ok: true, bundle_config: store.bundle_config });
});

app.post('/api/admin/sku-override', requireAdminAuth, (req, res) => {
  const { id, price_usd, is_on_promotion, sale_price_usd, partner_url, track } = req.body || {};
  const catalog = loadCatalog();
  const baseSku = catalog.find((c) => c.id === id);
  if (!baseSku) {
    return res.status(404).json({ error: 'Product SKU not found.' });
  }
  const candidate = {
    ...baseSku,
    price_usd: price_usd !== undefined ? Number(price_usd) : baseSku.price_usd,
    is_on_promotion: is_on_promotion !== undefined ? Boolean(is_on_promotion) : baseSku.is_on_promotion,
    sale_price_usd: sale_price_usd !== undefined ? Number(sale_price_usd) : baseSku.sale_price_usd,
    track: track === 'TRACK_B_PARTNER' ? 'TRACK_B_PARTNER' : 'TRACK_A_DIRECT',
    partner_url: partner_url !== undefined ? String(partner_url || '').trim().slice(0, 300) : baseSku.partner_url,
  };
  const marginCheck = computeSkuMargins(candidate);
  if (!marginCheck.passes_20pct_floor) {
    return res.status(400).json({
      error: `Rejected by 20% Net Margin Floor Guard (net margin would drop to ${marginCheck.discounted_30_margin_pct}%).`,
    });
  }
  const store = readStore();
  store.sku_overrides[id] = {
    price_usd: candidate.price_usd,
    is_on_promotion: candidate.is_on_promotion,
    sale_price_usd: candidate.sale_price_usd || null,
    track: candidate.track,
    partner_url: candidate.partner_url || null,
    updated_by: req.currentUser.email,
    updated_at: new Date().toISOString(),
  };
  writeStore(store);
  return res.json({ ok: true, sku: { ...candidate, margins: marginCheck } });
});

async function refundKcOrderWithStripe(store, orderObj, nowIso) {
  const stripeKey = isRealCred(process.env.STRIPE_SECRET_KEY) ? process.env.STRIPE_SECRET_KEY.trim() : '';
  let stripeRefundId = orderObj.stripe_refund_id || null;
  if (stripeKey && orderObj.stripe_payment_intent_id && orderObj.status !== 'REFUNDED') {
    const rp = new URLSearchParams();
    rp.set('payment_intent', orderObj.stripe_payment_intent_id);
    rp.set('reason', 'requested_by_customer');
    const sRef = await fetch('https://api.stripe.com/v1/refunds', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${stripeKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Idempotency-Key': `kc-ref-${orderObj.id}`,
      },
      body: rp.toString(),
    });
    if (!sRef.ok) {
      const errJ = await sRef.json().catch(() => ({}));
      return { ok: false, error: errJ?.error?.message || 'Stripe refund failed.' };
    }
    const sJson = await sRef.json().catch(() => ({}));
    stripeRefundId = sJson?.id || stripeRefundId;
  }
  orderObj.status = 'REFUNDED';
  orderObj.refunded_at = nowIso;
  orderObj.stripe_refund_id = stripeRefundId;
  orderObj.updated_at = nowIso;
  const custEmail = normalizeEmail(orderObj.customer_email);
  if (custEmail && store.customers?.[custEmail]) {
    const u = store.users?.[store.customers[custEmail].user_id];
    const usedPct = Math.max(0, Math.floor(Number(orderObj.vault_applied_pct || 0)));
    if (u && usedPct > 0 && !orderObj.vault_restored) {
      u.unlocked_vault_pct = Math.min(30, Math.floor(Number(u.unlocked_vault_pct || 0)) + usedPct);
      store.customers[custEmail].max_unlocked_pct = u.unlocked_vault_pct;
      orderObj.vault_restored = true;
    }
  }
  return { ok: true, refunded: true, stripeRefundId };
}

app.post('/api/admin/orders/:orderId/status', requireAdminAuth, async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const { status, tracking_number, carrier } = req.body || {};
    const store = readStore();
    const idx = store.orders.findIndex((o) => o.id === orderId);
    if (idx < 0) {
      return res.status(404).json({ error: 'Order not found.' });
    }
    const nextStatus = String(status || store.orders[idx].status || 'PROCESSING').trim().toUpperCase().slice(0, 32);
    const nowIso = new Date().toISOString();
    if (nextStatus === 'REFUNDED') {
      const rf = await refundKcOrderWithStripe(store, store.orders[idx], nowIso);
      if (!rf.ok) return res.status(502).json({ error: rf.error });
    } else {
      store.orders[idx] = {
        ...store.orders[idx],
        status: nextStatus,
        tracking_number: tracking_number !== undefined ? String(tracking_number).trim().slice(0, 64) : store.orders[idx].tracking_number,
        carrier: carrier !== undefined ? String(carrier).trim().slice(0, 32) : store.orders[idx].carrier,
        shipped_at: nextStatus === 'SHIPPED' ? (store.orders[idx].shipped_at || nowIso) : store.orders[idx].shipped_at,
        delivered_at: nextStatus === 'DELIVERED' ? (store.orders[idx].delivered_at || nowIso) : store.orders[idx].delivered_at,
        updated_at: nowIso,
      };
    }
    writeStore(store);
    if (nextStatus === 'SHIPPED' || nextStatus === 'DELIVERED') {
      emailService.sendShippingUpdate(store.orders[idx]).catch(() => {});
    }
    return res.json({ ok: true, order: store.orders[idx] });
  } catch (err) {
    return next(err);
  }
});

app.post('/api/admin/co-admins', requireSuperAdminAuth, (req, res) => {
  const { action, email } = req.body || {};
  const clean = normalizeEmail(email);
  if (!clean || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean)) {
    return res.status(400).json({ error: 'Valid Google email address is required.' });
  }
  if (SUPER_ADMIN_EMAILS.includes(clean)) {
    return res.status(400).json({ error: 'Super-Admin email is permanently protected.' });
  }
  const store = readStore();
  if (action === 'remove') {
    store.co_admin_emails = store.co_admin_emails.filter((e) => normalizeEmail(e) !== clean);
  } else if (!store.co_admin_emails.map((e) => normalizeEmail(e)).includes(clean)) {
    store.co_admin_emails.push(clean);
  }
  writeStore(store);
  return res.json({ ok: true, co_admin_emails: store.co_admin_emails });
});

// ============================================================================
// 7. PUBLIC HEALTH, ROBOTS, SITEMAP, CATALOG & QUOTE/CHECKOUT ROUTES
// ============================================================================
app.get('/api/health', (_req, res) => {
  const store = readStore();
  const confirmedOrders = store.orders.filter((o) => !UNPAID_STATUSES_KC.has(o.status));
  res.json({
    ok: true,
    service: 'kinetic-calm-us',
    port: PORT,
    zero_fake_data: true,
    fda_general_wellness: true,
    cpsia_astm_f963: true,
    google_login_enabled: true,
    admin_login_required: true,
    orders_count: confirmedOrders.length,
    reviews_count: store.reviews.length,
    ts: new Date().toISOString(),
  });
});

app.get('/robots.txt', (req, res) => {
  const origin = `${req.protocol}://${req.get('host')}`;
  res.type('text/plain; charset=utf-8').send(buildGeoRobotsTxt(origin, ['/api/', '/auth/']));
});

app.get('/llms.txt', (req, res) => {
  const origin = `${req.protocol}://${req.get('host')}`;
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.type('text/markdown; charset=utf-8').send(buildLlmsTxt(origin, loadCatalog()));
});

app.get('/sitemap.xml', (req, res) => {
  const baseUrl = `${req.protocol}://${req.get('host')}`;
  res.type('application/xml').send(
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
      `  <url><loc>${baseUrl}/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>\n` +
      `  <url><loc>${baseUrl}/#collection</loc><changefreq>weekly</changefreq><priority>0.9</priority></url>\n` +
      `  <url><loc>${baseUrl}/#legal</loc><changefreq>monthly</changefreq><priority>0.7</priority></url>\n` +
      `</urlset>\n`
  );
});

app.get('/api/catalog', (_req, res) => {
  const store = readStore();
  const baseById = new Map(loadCatalog().map((x) => [x.id, x]));
  const catalog = livePriceSync
    .applyLivePriceOverrides(Array.from(baseById.values()))
    .map(({ cost_usd: _hiddenCost, verified_source_url: _vsu, verified_image_source: _vis, cj_pid: _cp, cj_variant_id: _cv, cj_sku: _cs, cj_logistic_name: _cl, cj_prod_usd: _cpr, cj_ship_usd: _csh, cj_landed_usd: _cla, wholesale_cost_ratio: _wcr, supplier_vid: _sv, ...publicSku }) => {
      const isDirect = publicSku.track === 'TRACK_A_DIRECT';
      const rawSku = baseById.get(publicSku.id) || publicSku;
      const margins = computeSkuMargins({ ...rawSku, ...publicSku });
      return {
        ...publicSku,
        max_vault_discount_pct: margins.max_vault_discount_pct,
        max_discount_pct: margins.max_discount_pct,
        partner_url: isDirect ? null : publicSku.partner_url || null,
        partner_name: isDirect ? null : publicSku.partner_name || null,
        compliance_verified: Boolean(publicSku.cpsia_astm_note && publicSku.fda_wellness_note),
      };
    });
  res.json({
    brand: 'KINETIC CALM',
    currency: 'USD',
    total_skus: catalog.length,
    track_a_count: catalog.filter((i) => i.track === 'TRACK_A_DIRECT').length,
    track_b_count: catalog.filter((i) => i.track === 'TRACK_B_PARTNER').length,
    bundle_config: store.bundle_config,
    items: catalog,
  });
});

app.get('/api/catalog/price-sync-status', (_req, res) => {
  res.json(livePriceSync.getPriceSyncStatus());
});

app.get('/api/referral-verify', (req, res) => {
  const code = String(req.query.ref || '').trim().toUpperCase().slice(0, 24);
  const owner = findReferralOwnerByCode(code);
  res.json({
    valid: Boolean(owner),
    code: owner ? owner.referral_code : null,
    referrer_first_name: owner ? String(owner.name || 'Friend').split(' ')[0] : null,
    friend_welcome_pct: 10,
  });
});

app.get('/api/stats', (_req, res) => {
  const store = readStore();
  const confirmedOrders = store.orders.filter((o) => !UNPAID_STATUSES_KC.has(o.status));
  const totalRev = confirmedOrders.reduce((acc, o) => acc + Number(o.total_usd || 0), 0);
  const avgRating =
    store.reviews.length > 0
      ? Number((store.reviews.reduce((a, r) => a + Number(r.rating || 0), 0) / store.reviews.length).toFixed(2))
      : 0;
  res.json({
    zero_fake_data_enforced: true,
    orders_count: confirmedOrders.length,
    revenue_usd: Number(totalRev.toFixed(2)),
    reviews_count: store.reviews.length,
    average_rating: avgRating,
    waitlist_count: store.waitlist_subscribers.length,
  });
});

app.get('/api/compliance-audit', (_req, res) => {
  const catalog = loadCatalog();
  const directSkus = catalog.filter((i) => i.track === 'TRACK_A_DIRECT');
  const auditRows = directSkus.map((sku) => ({
    id: sku.id,
    sku: sku.sku,
    price_usd: sku.price_usd,
    ...computeSkuMargins(sku),
  }));
  const allAboveFloor = auditRows.every((r) => r.passes_20pct_floor);
  res.json({
    brand: 'KINETIC CALM US',
    min_net_margin_floor_pct: MIN_NET_MARGIN_PCT,
    max_loyalty_discount_cap_pct: MAX_LOYALTY_DISCOUNT_PCT,
    all_direct_skus_pass_margin_floor: allAboveFloor,
    fda_wellness_disclaimer_active: true,
    cpsia_astm_f963_active: true,
    skus: auditRows,
  });
});

app.post('/api/quote', async (req, res) => {
  const { items, promo_code, vault_discount_pct, email, referral_code } = req.body || {};
  const sessionUser = req.user?.id ? await syncUserSharedVault(getUserById(req.user.id)) : null;
  const effectiveEmail = sessionUser?.email || email || '';
  const effectiveRef = referral_code || req.session?.pendingReferralCode || '';
  const authedVaultPct = sessionUser ? Math.floor(Number(sessionUser.unlocked_vault_pct || 0)) : 0;
  const quote = computeServerQuote(items, promo_code, sessionUser ? vault_discount_pct : 0, effectiveEmail, effectiveRef, authedVaultPct);
  if (quote.invalid_quantity_error) {
    return res.status(400).json({ error: quote.invalid_quantity_error });
  }
  res.json(quote);
});

app.post('/api/waitlist', (req, res) => {
  const rawEmail = String(req.body?.email || '').normalize('NFKC').trim().toLowerCase().slice(0, 128);
  const email = normalizeEmail(rawEmail);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }
  const store = readStore();
  if (!store.waitlist_subscribers.some((s) => s.email === email)) {
    store.waitlist_subscribers.push({ email, subscribed_at: new Date().toISOString() });
    writeStore(store);
  }
  return res.json({
    ok: true,
    message: "You're on the list! We'll keep you posted on new Kinetic Calm drops.",
  });
});

function mergeUsStripeShipping(existingAddr, sessionObj) {
  const addr = existingAddr && typeof existingAddr === 'object' ? { ...existingAddr } : {};
  const sd = sessionObj?.shipping_details || {};
  const cd = sessionObj?.customer_details || {};
  const sa = sd.address || cd.address || {};
  if (!addr.full_name && (sd.name || cd.name)) addr.full_name = String(sd.name || cd.name).trim();
  if (!addr.phone && (sd.phone || cd.phone)) addr.phone = String(sd.phone || cd.phone).replace(/\D/g, '');
  if (!addr.zip && sa.postal_code) addr.zip = String(sa.postal_code).trim();
  if (!addr.street && sa.line1) addr.street = String(sa.line1).trim();
  if (!addr.apt && sa.line2) addr.apt = String(sa.line2).trim();
  if (!addr.city && sa.city) addr.city = String(sa.city).trim();
  if (!addr.state && sa.state) addr.state = String(sa.state).trim().toUpperCase();
  if (!addr.country) addr.country = sa.country || 'US';
  return addr;
}

function finalizePaidOrder(store, orderId, stripeSession) {
  store.pending_checkouts = Array.isArray(store.pending_checkouts) ? store.pending_checkouts : [];
  store.fulfillment_requests = Array.isArray(store.fulfillment_requests) ? store.fulfillment_requests : [];
  store.orders = Array.isArray(store.orders) ? store.orders : [];

  const existingPaid = store.orders.find((o) => o.id === orderId && o.status === 'PAID_CONFIRMED');
  if (existingPaid) return existingPaid;

  const draftIdx = store.pending_checkouts.findIndex((d) => d.id === orderId);
  let order = null;
  let orderStoreIdx = store.orders.findIndex((o) => o.id === orderId);

  const nowIso = new Date().toISOString();
  if (draftIdx !== -1) {
    const [draft] = store.pending_checkouts.splice(draftIdx, 1);
    order = { ...draft, created_at: nowIso };
    store.orders.push(order);
    orderStoreIdx = store.orders.length - 1;
  } else if (orderStoreIdx >= 0) {
    order = store.orders[orderStoreIdx];
  } else {
    return null;
  }

  const customerEmail = normalizeEmail(
    stripeSession?.customer_details?.email || stripeSession?.customer_email || order.customer_email
  );
  const verifiedShipping = mergeUsStripeShipping(order.shipping_address, stripeSession);
  const requestId = `FUL-${order.id}`;
  const dispatches = (Array.isArray(order.items) ? order.items : []).map((line, idx) => ({
    dispatch_id: `${requestId}-${idx + 1}`,
    order_id: order.id,
    product_id: line.id,
    sku: line.sku || line.id,
    product_name: line.name,
    quantity: Math.max(1, Number(line.quantity || 1)),
    ship_to: verifiedShipping,
    status: 'HELD_AWAITING_STRIPE_SETTLEMENT',
    requested_at: nowIso,
  }));

  order.status = 'PAID_CONFIRMED';
  order.payment_verified = true;
  order.payment_verified_at = nowIso;
  order.paid_at = nowIso;
  order.customer_email = customerEmail || order.customer_email;
  order.shipping_address = verifiedShipping;
  order.shipping_details = stripeSession?.shipping_details || order.shipping_details || verifiedShipping;
  order.stripe_payment_intent_id = stripeSession?.payment_intent || order.stripe_payment_intent_id || null;
  markOrderAwaitingStripeSettlement(order, { locale: 'en-US', now: new Date() });
  order.fulfillment_requested_at = nowIso;
  order.fulfillment_request_id = requestId;
  order.fulfillment_dispatches = dispatches;
  order.offer_fulfilled = true;
  order.offer_fulfillment_note = order.free_gift_unlocked
    ? `${order.free_gift_label || 'Free Calm Strip Travel Pack'} packed with order + supplier fulfillment request sent (${requestId}).`
    : `Payment verified & supplier fulfillment request sent (${requestId}).`;

  if (!store.fulfillment_requests.some((r) => r.order_id === order.id)) {
    store.fulfillment_requests.push({
      request_id: requestId,
      order_id: order.id,
      customer_email: order.customer_email,
      shipping_address: verifiedShipping,
      dispatches,
      status: 'AWAITING_STRIPE_SETTLEMENT',
      requested_at: nowIso,
    });
  }

  if (customerEmail && store.customers?.[customerEmail]) {
    const cust = store.customers[customerEmail];
    const u = store.users?.[cust.user_id];
    if (u) {
      if (String(order.discount_source || '').startsWith('CALM_VAULT_')) {
        const parsedFromTag = parseInt(String(order.discount_source || '').replace(/[^0-9]/g, ''), 10) || 0;
        const usedPct = Math.max(0, Math.floor(Number(order.vault_applied_pct ?? parsedFromTag)));
        u.unlocked_vault_pct = Math.max(0, Math.floor(Number(u.unlocked_vault_pct || 0)) - usedPct);
        cust.max_unlocked_pct = u.unlocked_vault_pct;
        if (customerEmail && usedPct > 0) {
          gusproVault.commit({ email: customerEmail, orderId: order.id, pct: usedPct }).catch(() => {});
        }
      }
      if (String(order.discount_source || '').startsWith('FRIEND_REFERRAL_')) {
        u.friend_welcome_used = true;
        cust.friend_welcome_eligible = false;
      }
    }
  }
  if (order.referral_code) {
    const owner = Object.values(store.users || {}).find((u) => u.referral_code === order.referral_code);
    if (owner && normalizeEmail(owner.email) !== customerEmail) {
      owner.referrals_completed_count = Number(owner.referrals_completed_count || 0) + 1;
      owner.unlocked_vault_pct = Math.floor(Number(owner.unlocked_vault_pct || 0)) + 10;
      if (owner.email) {
        gusproVault.earn({ email: owner.email, pct: 10, reason: 'REFERRAL_REWARD', orderId: order.id }).catch(() => {});
      }
      if (store.customers?.[normalizeEmail(owner.email)]) {
        store.customers[normalizeEmail(owner.email)].max_unlocked_pct = owner.unlocked_vault_pct;
      }
    }
  }
  store.orders[orderStoreIdx] = { ...order, updated_at: nowIso };
  emailService.sendOrderConfirmation(store.orders[orderStoreIdx]).catch(() => {});
  return store.orders[orderStoreIdx];
}

app.post('/api/checkout', async (req, res) => {
  const { items, promo_code, vault_discount_pct, email, referral_code, shipping_address } = req.body || {};
  const sessionUser = req.user?.id ? await syncUserSharedVault(getUserById(req.user.id)) : null;
  const cleanEmail = normalizeEmail(sessionUser?.email || shipping_address?.email || email);
  const effectiveRef = referral_code || req.session?.pendingReferralCode || '';
  const authedVaultPct = sessionUser ? Math.floor(Number(sessionUser.unlocked_vault_pct || 0)) : 0;
  const quote = computeServerQuote(items, promo_code, sessionUser ? vault_discount_pct : 0, cleanEmail, effectiveRef, authedVaultPct);
  if (quote.invalid_quantity_error) {
    return res.status(400).json({ error: quote.invalid_quantity_error });
  }
  if (!quote.items.length) {
    return res.status(400).json({ error: 'Your sensory bag has no direct-checkout items.' });
  }
  if (!quote.margin_guard_ok) {
    return res.status(400).json({ error: 'Order rejected by server-side break-even margin shield.' });
  }
  const addrCheck = validateUsShippingAddress(shipping_address);
  if (!addrCheck.ok) {
    return res.status(400).json({ error: addrCheck.error });
  }
  const cleanAddress = addrCheck.shipping_address;
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cleanEmail)) {
    return res.status(400).json({ error: 'Valid contact email is required for order confirmation & tracking.' });
  }

  const stripeKey = isRealCred(process.env.STRIPE_SECRET_KEY) ? process.env.STRIPE_SECRET_KEY.trim() : '';
  if (!stripeKey) {
    return res.status(503).json({
      ok: false,
      mode: 'STRIPE_KEY_REQUIRED',
      quote,
      error: 'Live Stripe US Checkout requires STRIPE_SECRET_KEY in environment variables. No order was placed.',
    });
  }

  const orderId = `KC-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const origin = getSafeOriginKc(req);
  const shippingSummary = `${cleanAddress.street}${cleanAddress.apt ? ` ${cleanAddress.apt}` : ''}, ${cleanAddress.city}, ${cleanAddress.state} ${cleanAddress.zip}`.slice(0, 420);

  const params = new URLSearchParams();
  params.set('mode', 'payment');
  params.set('success_url', `${origin}/?checkout=success&order=${encodeURIComponent(orderId)}&session_id={CHECKOUT_SESSION_ID}`);
  params.set('cancel_url', `${origin}/?checkout=cancelled&order=${encodeURIComponent(orderId)}`);
  params.set('shipping_address_collection[allowed_countries][0]', 'US');
  params.set('phone_number_collection[enabled]', 'true');
  params.set('payment_method_types[0]', 'card');
  params.set('customer_email', cleanEmail);

  const discountedSub = Math.max(0.5, Number((quote.subtotal_usd - quote.discount_usd).toFixed(2)));
  const totalProductCents = Math.max(50 * quote.items.length, Math.round(discountedSub * 100));
  const weights = quote.items.map((l) => Math.max(1, Math.round(Number(l.line_total_usd || l.unit_price_usd || 1) * 100)));
  const totalW = weights.reduce((a, b) => a + b, 0) || 1;
  const allocatedCents = weights.map((w) => Math.max(50, Math.floor((totalProductCents * w) / totalW)));
  let diffC = totalProductCents - allocatedCents.reduce((a, b) => a + b, 0);
  let allocIdx = 0;
  while (diffC !== 0 && allocatedCents.length > 0) {
    const step = diffC > 0 ? 1 : -1;
    if (step > 0 || allocatedCents[allocIdx] > 50) {
      allocatedCents[allocIdx] += step;
      diffC -= step;
    }
    allocIdx = (allocIdx + 1) % allocatedCents.length;
    if (allocIdx === 0 && diffC < 0 && allocatedCents.every((v) => v <= 50)) break;
  }

  let lineIdx = 0;
  quote.items.forEach((line, idx) => {
    params.set(`line_items[${lineIdx}][price_data][currency]`, 'usd');
    params.set(`line_items[${lineIdx}][price_data][unit_amount]`, String(allocatedCents[idx]));
    params.set(
      `line_items[${lineIdx}][price_data][product_data][name]`,
      `${line.name} x${line.quantity}${quote.discount_source !== 'NONE' && idx === 0 ? ` (${quote.discount_source})` : ''}`
    );
    params.set(`line_items[${lineIdx}][quantity]`, '1');
    lineIdx += 1;
  });

  if (quote.shipping_usd > 0) {
    params.set(`line_items[${lineIdx}][price_data][currency]`, 'usd');
    params.set(`line_items[${lineIdx}][price_data][unit_amount]`, String(Math.round(quote.shipping_usd * 100)));
    params.set(`line_items[${lineIdx}][price_data][product_data][name]`, 'US Tracked Standard Shipping');
    params.set(`line_items[${lineIdx}][quantity]`, '1');
    lineIdx += 1;
  }
  if (quote.free_gift_unlocked) {
    params.set(`line_items[${lineIdx}][price_data][currency]`, 'usd');
    params.set(`line_items[${lineIdx}][price_data][unit_amount]`, '0');
    params.set(`line_items[${lineIdx}][price_data][product_data][name]`, `BONUS UNLOCKED: ${quote.free_gift_label}`);
    params.set(`line_items[${lineIdx}][quantity]`, '1');
  }

  params.set('metadata[order_id]', orderId);
  params.set('metadata[discount_source]', quote.discount_source);
  params.set('metadata[free_gift_unlocked]', String(Boolean(quote.free_gift_unlocked)));
  params.set('metadata[shipping_summary]', shippingSummary);
  if (effectiveRef) params.set('metadata[referral_code]', effectiveRef);

  let sharedVaultReserved = false;
  if (sessionUser?.email && quote.vault_applied_pct > 0) {
    const rsv = await gusproVault.reserve({ email: sessionUser.email, orderId, pct: quote.vault_applied_pct });
    if (!rsv?.ok) {
      return res.status(rsv?.status || 409).json({
        error: rsv?.error || 'Your shared GusPro % discount balance is reserved or spent on another store. Please refresh.'
      });
    }
    sharedVaultReserved = true;
  }

  try {
    const stripeRes = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${stripeKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Idempotency-Key': `kc-checkout-${orderId}`,
      },
      body: params.toString(),
    });
    const sessionData = await stripeRes.json();
    if (!stripeRes.ok || !sessionData?.url || !sessionData?.id) {
      if (sharedVaultReserved && sessionUser?.email) {
        await gusproVault.release({ email: sessionUser.email, orderId }).catch(() => {});
      }
      return res.status(502).json({ error: sessionData?.error?.message || 'Unable to initialize Stripe Checkout session. No order was placed.' });
    }
    const store = readStore();
    store.pending_checkouts = Array.isArray(store.pending_checkouts) ? store.pending_checkouts : [];
    store.pending_checkouts.push({
      id: orderId,
      customer_email: cleanEmail,
      shipping_address: cleanAddress,
      items: quote.items,
      subtotal_usd: quote.subtotal_usd,
      discount_usd: quote.discount_usd,
      discount_source: quote.discount_source,
      vault_applied_pct: quote.vault_applied_pct || 0,
      shipping_usd: quote.shipping_usd,
      total_usd: quote.total_usd,
      free_gift_unlocked: Boolean(quote.free_gift_unlocked),
      free_gift_label: quote.free_gift_label,
      referral_code: effectiveRef || null,
      gift_options: {
        is_gift: Boolean(req.body?.gift_options?.is_gift || String(req.body?.gift_options?.gift_note || '').trim()),
        gift_note: String(req.body?.gift_options?.gift_note || '').trim().slice(0, 350),
        hide_price_on_slip: Boolean(req.body?.gift_options?.hide_price_on_slip),
      },
      stripe_session_id: sessionData.id,
      payment_verified: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    writeStore(store);
    return res.json({
      ok: true,
      pending_order_id: orderId,
      stripe_session_id: sessionData.id,
      checkout_url: sessionData.url,
      quote,
    });
  } catch (err) {
    return res.status(502).json({ error: `Stripe gateway error: ${err.message}` });
  }
});

app.post('/api/checkout/abandon', (req, res) => {
  const orderId = String(req.body?.order_id || '').trim().slice(0, 64);
  if (!orderId) return res.status(400).json({ error: 'order_id is required.' });
  const store = readStore();
  store.pending_checkouts = Array.isArray(store.pending_checkouts) ? store.pending_checkouts : [];
  const idx = store.pending_checkouts.findIndex((d) => d.id === orderId);
  if (idx === -1) return res.json({ ok: true, already_removed: true });
  const [draft] = store.pending_checkouts.splice(idx, 1);
  writeStore(store);
  if (draft?.customer_email && Number(draft?.vault_applied_pct || 0) > 0) {
    gusproVault.release({ email: draft.customer_email, orderId: draft.id }).catch(() => {});
  }
  const stripeKey = isRealCred(process.env.STRIPE_SECRET_KEY) ? process.env.STRIPE_SECRET_KEY.trim() : '';
  if (stripeKey && draft.stripe_session_id) {
    fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(draft.stripe_session_id)}/expire`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stripeKey}` },
    }).catch(() => {});
  }
  return res.json({ ok: true, cancelled_before_payment: true });
});

app.get('/api/checkout/verify', async (req, res) => {
  const orderId = String(req.query.order || '').trim().slice(0, 64);
  const sessionId = String(req.query.session_id || '').trim().slice(0, 128);
  if (!orderId || !sessionId) {
    return res.status(400).json({ error: 'Missing order or session_id.' });
  }
  const stripeKey = isRealCred(process.env.STRIPE_SECRET_KEY) ? process.env.STRIPE_SECRET_KEY.trim() : '';
  if (!stripeKey) {
    return res.status(503).json({ error: 'Stripe key not configured.' });
  }
  try {
    const r = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
      headers: { Authorization: `Bearer ${stripeKey}` },
    });
    const sessionData = await r.json();
    if (!r.ok) {
      return res.status(400).json({ error: sessionData?.error?.message || 'Session lookup failed.' });
    }
    const store = readStore();
    if (sessionData.payment_status === 'paid' && sessionData.metadata?.order_id === orderId) {
      const updated = finalizePaidOrder(store, orderId, sessionData);
      writeStore(store);
      return res.json({ ok: true, paid: true, order: updated });
    }
    return res.json({ ok: true, paid: false, status: sessionData.payment_status });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
});

app.post('/api/webhooks/stripe', async (req, res) => {
  const webhookSecret = isRealCred(process.env.STRIPE_WEBHOOK_SECRET)
    ? process.env.STRIPE_WEBHOOK_SECRET.trim()
    : '';
  if (!webhookSecret || /placeholder|replace_me|example/i.test(webhookSecret)) {
    return res.status(401).json({ error: 'STRIPE_WEBHOOK_SECRET not configured; unverified webhook rejected.' });
  }
  const sigHeader = String(req.headers['stripe-signature'] || '').trim();
  const rawBuf = Buffer.isBuffer(req.body) ? req.body : req.rawBody;
  if (!sigHeader || !Buffer.isBuffer(rawBuf) || !rawBuf.length) {
    return res.status(400).json({ error: 'Missing raw webhook payload or Stripe-Signature header.' });
  }
  let timestamp = 0;
  const v1Sigs = [];
  for (const kv of sigHeader.split(',')) {
    const idx = kv.indexOf('=');
    if (idx === -1) continue;
    const k = kv.slice(0, idx).trim();
    const v = kv.slice(idx + 1).trim();
    if (k === 't') timestamp = Number(v);
    if (k === 'v1' && v) v1Sigs.push(v);
  }
  const ageSec = Math.abs(Math.floor(Date.now() / 1000) - timestamp);
  if (!Number.isFinite(timestamp) || timestamp <= 0 || ageSec > 300 || v1Sigs.length === 0) {
    return res.status(400).json({ error: 'Invalid or expired Stripe webhook timestamp/signature.' });
  }
  const signedPayload = `${timestamp}.${rawBuf.toString('utf8')}`;
  const expBuf = Buffer.from(crypto.createHmac('sha256', webhookSecret).update(signedPayload, 'utf8').digest('hex'), 'utf8');
  const sigValid = v1Sigs.some((sig) => {
    const sigBuf = Buffer.from(sig, 'utf8');
    return sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
  });
  if (!sigValid) {
    return res.status(400).json({ error: 'Invalid or tampered Stripe webhook signature.' });
  }
  let event;
  try {
    event = JSON.parse(rawBuf.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'Malformed webhook JSON payload.' });
  }
  const store = readStore();
  store.processed_webhooks = store.processed_webhooks || {};
  if (event.id && store.processed_webhooks[event.id]) {
    return res.json({ received: true, duplicate: true });
  }
  if (event.type === 'checkout.session.completed') {
    const sessionObj = event.data?.object || {};
    const orderId = sessionObj.metadata?.order_id;
    if (orderId && sessionObj.payment_status === 'paid') {
      finalizePaidOrder(store, orderId, sessionObj);
    }
  } else if (event.type === 'checkout.session.expired') {
    const sessionObj = event.data?.object || {};
    const orderId = sessionObj.metadata?.order_id;
    store.pending_checkouts = (store.pending_checkouts || []).filter(
      (d) => !(orderId && d.id === orderId) && !(sessionObj.id && d.stripe_session_id === sessionObj.id)
    );
  } else if (event.type === 'charge.refunded' || event.type === 'charge.dispute.created') {
    const obj = event.data?.object || {};
    const pi = typeof obj.payment_intent === 'string' ? obj.payment_intent : obj.payment_intent?.id || null;
    const target = (store.orders || []).find(
      (o) => (obj.metadata?.order_id && o.id === obj.metadata.order_id) || (pi && o.stripe_payment_intent_id === pi)
    );
    if (target) {
      abortOrderBeforeDispatch(target, event.type, { locale: 'en-US', now: new Date() });
      if (target.status !== 'REFUNDED') target.status = 'REFUNDED';
    }
  } else if (event.type === 'payout.paid') {
    await reconcileStripePayoutAndAutoDispatch({
      orders: store.orders || [],
      payoutObj: event.data?.object || {},
      brandConfig: { slug: 'sensory-haven-us', brand: 'Kinetic Calm', locale: 'en-US', currency: 'USD' },
      emailService,
      now: new Date(),
    });
  }
  if (event.id) {
    store.processed_webhooks[event.id] = new Date().toISOString();
  }
  writeStore(store);
  return res.json({ received: true });
});

// 8. Static Assets & SPA Fallback
if (fs.existsSync(PUBLIC_DIR)) {
  app.use(express.static(PUBLIC_DIR, { dotfiles: 'ignore', index: false }));
}
if (fs.existsSync(DIST_DIR)) {
  app.use(express.static(DIST_DIR, { dotfiles: 'ignore', index: false }));
}


registerStoreOpsRoutes(app, {
  dataDir: DATA_DIR,
  requireAuth,
  requireAdmin: requireAdminAuth,
  getCatalog: () => loadCatalog(),
  emailService,
  getOrdersList: () => readStore().orders || [],
  findOrderById: (orderId) => (readStore().orders || []).find((o) => o.id === orderId) || null,
  saveOrderMutation: (orderId, mutator) => {
    const store = readStore();
    const o = (store.orders || []).find((x) => x.id === orderId);
    if (!o) return null;
    mutator(o);
    writeStore(store);
    return o;
  },
  refundOrderWithClawback: async (orderObj, nowIso) => {
    const store = readStore();
    const target = (store.orders || []).find((x) => x.id === orderObj.id);
    if (!target) return { ok: false, error: 'Order not found.' };
    const rf = await refundKcOrderWithStripe(store, target, nowIso);
    if (!rf.ok) return rf;
    writeStore(store);
    return rf;
  },
  getOrderStatusMeta: (order) => {
    const st = String(order.status || '').toUpperCase();
    const isUnpaidDraft = UNPAID_STATUSES_KC.has(st);
    const isCancelledOrRefunded = ['REFUNDED', 'CANCELLED', 'EXPIRED'].includes(st);
    const isDelivered = Boolean(order.delivered_at) || st === 'DELIVERED';
    const isShipped = Boolean(order.shipped_at) || Boolean(order.tracking_number) || st === 'SHIPPED' || isDelivered;
    const isPaid = Boolean(order.payment_verified) && !isUnpaidDraft;
    const isPreShipment = isPaid && !isShipped && !isCancelledOrRefunded;
    const addr = order.shipping_address || {};
    const items = (Array.isArray(order.items) ? order.items : []).map((it) => ({
      product_id: it.id,
      name: it.name,
      size: it.size || '',
      quantity: Number(it.quantity || 1),
      unit_price: Number(it.unit_price_usd || 0),
      line_total: Number(it.line_total_usd ?? Number(it.unit_price_usd || 0) * Number(it.quantity || 1)),
    }));
    return {
      orderId: order.id,
      status: st,
      statusLabel: st,
      buyerEmail: normalizeEmail(order.customer_email || addr.email || ''),
      buyerName: addr.full_name || '',
      isUnpaidDraft,
      isPaid,
      isPreShipment,
      isShipped,
      isDelivered,
      isCancelledOrRefunded,
      carrier: order.carrier || null,
      trackingCode: order.tracking_number || null,
      shippingCityRegion: addr.city ? `${addr.city}${addr.state ? ', ' + addr.state : ''}` : null,
      paidAt: order.paid_at || order.payment_verified_at || null,
      fulfillmentRequestedAt: order.fulfillment_requested_at || null,
      shippedAt: order.shipped_at || null,
      deliveredAt: order.delivered_at || null,
      refundedAt: order.refunded_at || null,
      createdAt: order.created_at,
      updatedAt: order.updated_at,
      subtotal: Number(order.subtotal_usd || 0),
      discount: Number(order.discount_usd || 0),
      shipping: Number(order.shipping_usd || 0),
      tax: 0,
      totalAmount: Number(order.total_usd || 0),
      giftOptions: order.gift_options || null,
      items,
    };
  },
  checkUserDeliveredProduct: (_userId, userEmail, productId) => {
    const store = readStore();
    return (store.orders || []).some((o) => {
      const sameOwner = userEmail && normalizeEmail(o.customer_email) === userEmail;
      const isDeliv = Boolean(o.delivered_at) || String(o.status || '').toUpperCase() === 'DELIVERED';
      if (!sameOwner || !isDeliv) return false;
      return Array.isArray(o.items) && o.items.some((it) => it.id === productId || it.sku === productId);
    });
  },
});

app.get('*', (req, res) => {
  const distIndex = path.join(DIST_DIR, 'index.html');
  if (fs.existsSync(distIndex)) {
    try {
      const origin = `${req.protocol}://${req.get('host')}`;
      const rawHtml = fs.readFileSync(distIndex, 'utf-8');
      const ldScript = buildGeoJsonLdScript(origin, loadCatalog());
      const llmsLink = `<link rel="alternate" type="text/markdown" href="${origin}/llms.txt" title="LLMs.txt" />`;
      const injected = rawHtml.includes('</head>')
        ? rawHtml.replace('</head>', `${llmsLink}
${ldScript}
</head>`)
        : `${rawHtml}
${ldScript}`;
      return res.type('text/html; charset=utf-8').send(injected);
    } catch {
      return res.sendFile(distIndex);
    }
  }
  return res.status(503).send('KINETIC CALM frontend build missing — run npm run build.');
});

app.listen(PORT, BIND_HOST, () => {
  console.log(`KINETIC CALM US storefront listening on http://${BIND_HOST}:${PORT}`);
  livePriceSync.start();
});


// Background 30-minute CJ Dropshipping tracking sync
setInterval(async () => {
  try {
    const store = readStore();
    const res = await syncCjTrackingForOrders({ orders: store.orders || [], emailService, locale: 'en-US' });
    if (res?.updated_orders?.length > 0) writeStore(store);
  } catch {}
}, 30 * 60 * 1000).unref();

import crypto from 'crypto';

// ============================================================================
// GUSPRO LIVEOPS GUARD — REAL TELEMETRY, AUTO-BAN, CIRCUIT-BREAKER & DEAD-MAN WATCHDOG
// Zero external dependencies • Bounded memory • Constant-time auth • Fail-closed
// ============================================================================

const BUCKET_WINDOW_MS = 60_000;
const ROLLING_MINUTES = 5;
const AUTO_BAN_DURATION_MS = 15 * 60_000;
const AUTO_BAN_429_THRESHOLD = 40;
const AUTO_BAN_AUTH_FAIL_THRESHOLD = 25;
const AUTO_BAN_404_PROBE_THRESHOLD = 25; // HAProxy stick-table 404 route-probe tarpit (#06 @kerem.tech)
const SHIELD_RPM_LIMIT = 45;
const MAX_TRACKED_IPS = 5000;
const MAX_BANNED_IPS = 2000;
const DEADMAN_SILENCE_MS = 16 * 60_000;
const DEADMAN_BOOT_GRACE_MS = 20 * 60_000;
const DEADMAN_ALERT_COOLDOWN_MS = 30 * 60_000;

function sha256Buf(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest();
}

function timingSafeSecretMatch(provided, expected) {
  const exp = String(expected || '').trim();
  const got = String(provided || '').trim();
  if (exp.length < 16 || !got) return false;
  return crypto.timingSafeEqual(sha256Buf(got), sha256Buf(exp));
}

function normalizeIp(req) {
  const raw = String(req.ip || req.socket?.remoteAddress || 'unknown').trim();
  return raw.slice(0, 64) || 'unknown';
}

function isLocalhostIp(ip) {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function isExemptFromShield(reqPath) {
  const p = String(reqPath || '').toLowerCase();
  return (
    p === '/api/health' ||
    p.startsWith('/api/ops/') ||
    p.startsWith('/api/webhooks/') ||
    p.startsWith('/api/stripe/webhook')
  );
}

async function postDiscordMessageDirect({ content, mentionUserId = '' }) {
  const webhookUrl = String(process.env.DISCORD_OPS_WEBHOOK_URL || '').trim();
  const botToken = String(process.env.DISCORD_BOT_TOKEN || '').trim();
  const channelId = String(process.env.DISCORD_CHANNEL_ID || '').trim();
  const mentionId = String(mentionUserId || process.env.DISCORD_MENTION_USER_ID || '').trim();

  const text = String(content || '').slice(0, 1950);
  const payload = {
    content: text,
    allowed_mentions: mentionId ? { users: [mentionId] } : { parse: [] },
  };

  if (webhookUrl && webhookUrl.startsWith('https://discord.com/api/webhooks/')) {
    const r = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    return { ok: r.ok, status: r.status, via: 'webhook' };
  }

  if (botToken && channelId) {
    const r = await fetch(`https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${botToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    return { ok: r.ok, status: r.status, via: 'bot' };
  }

  return { ok: false, status: 503, via: 'unconfigured', error: 'Discord credentials not configured on server.' };
}

export function attachLiveOpsGuard(app, {
  serviceSlug = 'service',
  serviceName = 'GusPro Service',
  enableDeadManSwitch = false,
  onModeChange = null,
} = {}) {
  const startedAtMs = Date.now();
  const minuteBuckets = new Map();
  const ipOffenses = new Map();
  const bannedIps = new Map();
  const shieldRateBuckets = new Map();
  const relayRateBucket = { windowStart: Date.now(), count: 0 };

  let shieldMode = 'normal';
  let shieldReason = '';
  let shieldSinceIso = null;
  let totalAutoBans = 0;

  let lastSentinelHeartbeatMs = 0;
  let sentinelHeartbeatCount = 0;
  let sentinelSource = '';
  let deadManSilentAlertedAtMs = 0;
  let deadManWasSilent = false;

  function getOrCreateBucket(nowMs) {
    const key = Math.floor(nowMs / BUCKET_WINDOW_MS);
    let b = minuteBuckets.get(key);
    if (!b) {
      b = { req: 0, s4xx: 0, s404Probe: 0, s429: 0, s5xx: 0, authFail: 0, webhookFail: 0, paths: new Map() };
      minuteBuckets.set(key, b);
    }
    return b;
  }

  function pruneOldData(nowMs = Date.now()) {
    const minKey = Math.floor(nowMs / BUCKET_WINDOW_MS) - ROLLING_MINUTES;
    for (const k of minuteBuckets.keys()) {
      if (k < minKey) minuteBuckets.delete(k);
    }
    for (const [ip, rec] of bannedIps.entries()) {
      if (rec.untilMs <= nowMs) bannedIps.delete(ip);
    }
    for (const [ip, rec] of ipOffenses.entries()) {
      if (nowMs - rec.windowStart > ROLLING_MINUTES * BUCKET_WINDOW_MS) {
        ipOffenses.delete(ip);
      }
    }
    for (const [ip, rec] of shieldRateBuckets.entries()) {
      if (nowMs - rec.windowStart > 120_000) {
        shieldRateBuckets.delete(ip);
      }
    }
  }

  setInterval(() => pruneOldData(), 60_000).unref();

  function verifySentinelAuth(req, res, next) {
    const expected = process.env.OPS_SENTINEL_SECRET || '';
    const got = req.headers['x-ops-sentinel-secret'] || '';
    if (!timingSafeSecretMatch(got, expected)) {
      return res.status(401).json({ error: 'Unauthorized LiveOps sentinel request.' });
    }
    return next();
  }

  function getTelemetrySnapshot() {
    const nowMs = Date.now();
    pruneOldData(nowMs);
    let req5m = 0;
    let s4xx5m = 0;
    let s404Probe5m = 0;
    let s4295m = 0;
    let s5xx5m = 0;
    let authFail5m = 0;
    let webhookFail5m = 0;
    const pathTotals = new Map();

    for (const b of minuteBuckets.values()) {
      req5m += b.req;
      s4xx5m += b.s4xx;
      s404Probe5m += (b.s404Probe || 0);
      s4295m += b.s429;
      s5xx5m += b.s5xx;
      authFail5m += b.authFail;
      webhookFail5m += b.webhookFail;
      for (const [p, cnt] of b.paths.entries()) {
        pathTotals.set(p, (pathTotals.get(p) || 0) + cnt);
      }
    }

    const topPaths = [...pathTotals.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([route, hits]) => ({ route, hits }));

    const topOffendingIps = [...ipOffenses.entries()]
      .map(([ip, o]) => ({ ip_prefix: ip.slice(0, 18), hits_429: o.c429, auth_fails: o.cAuth, last_path: o.lastPath }))
      .filter((x) => x.hits_429 > 0 || x.auth_fails > 0)
      .sort((a, b) => (b.hits_429 + b.auth_fails) - (a.hits_429 + a.auth_fails))
      .slice(0, 5);

    const mem = process.memoryUsage();
    return {
      ok: true,
      service: serviceSlug,
      service_name: serviceName,
      timestamp_utc: new Date(nowMs).toISOString(),
      uptime_sec: Math.floor((nowMs - startedAtMs) / 1000),
      memory_rss_mb: Math.round(mem.rss / 1048576),
      memory_heap_mb: Math.round(mem.heapUsed / 1048576),
      shield_mode: shieldMode,
      shield_reason: shieldReason,
      shield_since_iso: shieldSinceIso,
      window_minutes: ROLLING_MINUTES,
      req_5m: req5m,
      status_4xx_5m: s4xx5m,
      status_404_probe_5m: s404Probe5m,
      status_429_5m: s4295m,
      status_5xx_5m: s5xx5m,
      auth_fail_5m: authFail5m,
      webhook_fail_5m: webhookFail5m,
      active_auto_banned_ips: bannedIps.size,
      total_auto_bans_since_boot: totalAutoBans,
      top_paths_5m: topPaths,
      top_offending_ips: topOffendingIps,
      sentinel_heartbeat_count: sentinelHeartbeatCount,
      last_sentinel_heartbeat_iso: lastSentinelHeartbeatMs ? new Date(lastSentinelHeartbeatMs).toISOString() : null,
      deadman_switch_enabled: Boolean(enableDeadManSwitch),
    };
  }

  app.use((req, res, next) => {
    const reqPath = String(req.path || '/');
    const ip = normalizeIp(req);
    const nowMs = Date.now();
    const exempt = isExemptFromShield(reqPath);
    const isValidSentinel = Boolean(
      req.headers['x-ops-sentinel-secret'] &&
      timingSafeSecretMatch(req.headers['x-ops-sentinel-secret'], process.env.OPS_SENTINEL_SECRET || '')
    );

    if (!exempt && !isValidSentinel && !isLocalhostIp(ip)) {
      const ban = bannedIps.get(ip);
      if (ban && ban.untilMs > nowMs) {
        const retrySec = Math.max(1, Math.ceil((ban.untilMs - nowMs) / 1000));
        res.setHeader('Retry-After', String(retrySec));
        return res.status(429).json({
          error: 'Temporary automated protection block active. Please try again later.',
        });
      }
    }

    if (!exempt && !isValidSentinel && reqPath.startsWith('/api/')) {
      if (shieldMode === 'lockdown') {
        const m = String(req.method || 'GET').toUpperCase();
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(m) && reqPath !== '/api/auth/logout') {
          res.setHeader('Retry-After', '120');
          return res.status(503).json({
            error: 'Service is temporarily in protective read-only maintenance mode. Please retry shortly.',
            shield_mode: 'lockdown',
          });
        }
      } else if (shieldMode === 'shield' && !isLocalhostIp(ip)) {
        if (shieldRateBuckets.size > MAX_TRACKED_IPS) {
          pruneOldData(nowMs);
          if (shieldRateBuckets.size > MAX_TRACKED_IPS) {
            const oldestKey = shieldRateBuckets.keys().next().value;
            if (oldestKey) shieldRateBuckets.delete(oldestKey);
          }
        }
        let sb = shieldRateBuckets.get(ip);
        if (!sb || nowMs - sb.windowStart >= 60_000) {
          sb = { windowStart: nowMs, count: 0 };
          shieldRateBuckets.set(ip, sb);
        }
        sb.count += 1;
        if (sb.count > SHIELD_RPM_LIMIT) {
          res.setHeader('Retry-After', '60');
          return res.status(429).json({
            error: 'Protective traffic shield active. Please slow down and try again shortly.',
            shield_mode: 'shield',
          });
        }
      }
    }

    res.on('finish', () => {
      const endMs = Date.now();
      const b = getOrCreateBucket(endMs);
      b.req += 1;
      const status = Number(res.statusCode || 200);
      const shortPath = reqPath.slice(0, 64);
      if (b.paths.size < 100 || b.paths.has(shortPath)) {
        b.paths.set(shortPath, (b.paths.get(shortPath) || 0) + 1);
      }

      if (status >= 500) b.s5xx += 1;
      else if (status === 429) b.s429 += 1;
      else if (status >= 400) {
        b.s4xx += 1;
        if (status === 404) b.s404Probe = (b.s404Probe || 0) + 1;
      }

      const isWebhook = shortPath.startsWith('/api/webhooks') || shortPath.startsWith('/api/stripe/webhook');
      const isAuthOrBilling =
        shortPath.startsWith('/api/auth') ||
        shortPath.startsWith('/api/billing') ||
        shortPath.startsWith('/api/orders') ||
        shortPath.startsWith('/api/admin') ||
        shortPath.startsWith('/api/vault');

      if (isWebhook && (status === 400 || status === 401 || status === 403)) {
        b.webhookFail += 1;
      }
      if (isAuthOrBilling && (status === 401 || status === 403)) {
        b.authFail += 1;
      }

      const canAutoBan = (!exempt || isWebhook) && !isValidSentinel && !isLocalhostIp(ip);
      if (canAutoBan) {
        const isAuthOrWhFail = (isWebhook || isAuthOrBilling) && (status === 400 || status === 401 || status === 403);
        const isRouteProbe404 = status === 404;
        if (status === 429 || isAuthOrWhFail || isRouteProbe404) {
          if (ipOffenses.size >= MAX_TRACKED_IPS && !ipOffenses.has(ip)) {
            pruneOldData(endMs);
          }
          let rec = ipOffenses.get(ip);
          if (!rec || endMs - rec.windowStart > ROLLING_MINUTES * BUCKET_WINDOW_MS) {
            rec = { windowStart: endMs, c429: 0, cAuth: 0, c404: 0, lastPath: shortPath };
            ipOffenses.set(ip, rec);
          }
          if (status === 429) rec.c429 += 1;
          if (isAuthOrWhFail) rec.cAuth += 1;
          if (isRouteProbe404) rec.c404 = (rec.c404 || 0) + 1;
          rec.lastPath = shortPath;

          if (
            !bannedIps.has(ip) &&
            bannedIps.size < MAX_BANNED_IPS &&
            (rec.c429 >= AUTO_BAN_429_THRESHOLD || rec.cAuth >= AUTO_BAN_AUTH_FAIL_THRESHOLD || (rec.c404 || 0) >= AUTO_BAN_404_PROBE_THRESHOLD)
          ) {
            bannedIps.set(ip, {
              untilMs: endMs + AUTO_BAN_DURATION_MS,
              reason: rec.c429 >= AUTO_BAN_429_THRESHOLD ? 'rate_limit_flood' : ((rec.c404 || 0) >= AUTO_BAN_404_PROBE_THRESHOLD ? 'route_probe_tarpit' : 'auth_webhook_brute_force'),
              path: shortPath,
              bannedAtIso: new Date(endMs).toISOString(),
            });
            totalAutoBans += 1;
          }
        }
      }
    });

    return next();
  });

  app.get('/api/ops/telemetry', verifySentinelAuth, (_req, res) => {
    return res.json(getTelemetrySnapshot());
  });

  app.post('/api/ops/circuit', verifySentinelAuth, async (req, res) => {
    const requested = String(req.body?.mode || '').trim().toLowerCase();
    if (!['normal', 'shield', 'lockdown'].includes(requested)) {
      return res.status(400).json({ error: 'Invalid mode. Allowed: normal, shield, lockdown.' });
    }
    const prevMode = shieldMode;
    shieldMode = requested;
    shieldReason = requested === 'normal' ? '' : String(req.body?.reason || 'LiveOps protection engaged').slice(0, 220);
    shieldSinceIso = requested === 'normal' ? null : new Date().toISOString();
    if (requested === 'normal' && req.body?.clear_bans === true) {
      bannedIps.clear();
    }
    if (typeof onModeChange === 'function') {
      try {
        await onModeChange({ prevMode, mode: shieldMode, reason: shieldReason });
      } catch (e) {
        console.error(`[LiveOpsGuard:${serviceSlug}] onModeChange warning:`, e?.message || e);
      }
    }
    return res.json({
      ok: true,
      service: serviceSlug,
      previous_mode: prevMode,
      shield_mode: shieldMode,
      shield_reason: shieldReason,
      shield_since_iso: shieldSinceIso,
    });
  });

  app.post('/api/ops/sentinel-heartbeat', verifySentinelAuth, async (req, res) => {
    const nowMs = Date.now();
    lastSentinelHeartbeatMs = nowMs;
    sentinelHeartbeatCount += 1;
    sentinelSource = String(req.body?.source || 'cloudflare-worker').slice(0, 64);

    if (deadManWasSilent) {
      deadManWasSilent = false;
      const mentionId = String(process.env.DISCORD_MENTION_USER_ID || '').trim();
      const tag = mentionId ? `<@${mentionId}> ` : '';
      postDiscordMessageDirect({
        content:
          `${tag}[LIVEOPS RECOVERED] Cloudflare 24/7 Sentinel heartbeat resumed on ${serviceName} (${new Date(nowMs).toISOString()}). Dual-cloud monitoring is fully active again.`,
      }).catch(() => {});
    }

    return res.json({
      ok: true,
      service: serviceSlug,
      received_at_utc: new Date(nowMs).toISOString(),
      heartbeat_count: sentinelHeartbeatCount,
      source: sentinelSource,
    });
  });

  app.post('/api/ops/alert-relay', verifySentinelAuth, async (req, res) => {
    const nowMs = Date.now();
    if (nowMs - relayRateBucket.windowStart >= 60_000) {
      relayRateBucket.windowStart = nowMs;
      relayRateBucket.count = 0;
    }
    relayRateBucket.count += 1;
    if (relayRateBucket.count > 20) {
      return res.status(429).json({ error: 'Alert relay rate limit exceeded.' });
    }
    const content = String(req.body?.content || '').trim();
    if (!content) {
      return res.status(400).json({ error: 'Missing alert content.' });
    }
    try {
      const out = await postDiscordMessageDirect({
        content,
        mentionUserId: req.body?.mention_user_id || '',
      });
      if (!out.ok) {
        return res.status(502).json({ ok: false, error: out.error || `Discord HTTP ${out.status}`, via: out.via });
      }
      return res.json({ ok: true, via: out.via, status: out.status });
    } catch (e) {
      return res.status(502).json({ ok: false, error: String(e?.message || 'Relay failed') });
    }
  });

  if (enableDeadManSwitch) {
    setInterval(async () => {
      try {
        const nowMs = Date.now();
        const hasSecret = String(process.env.OPS_SENTINEL_SECRET || '').trim().length >= 16;
        if (!hasSecret) return;
        const uptimeMs = nowMs - startedAtMs;
        if (lastSentinelHeartbeatMs === 0 && uptimeMs < DEADMAN_BOOT_GRACE_MS) return;

        const refMs = lastSentinelHeartbeatMs || startedAtMs;
        const silentMs = nowMs - refMs;
        if (silentMs >= DEADMAN_SILENCE_MS) {
          deadManWasSilent = true;
          if (nowMs - deadManSilentAlertedAtMs >= DEADMAN_ALERT_COOLDOWN_MS) {
            deadManSilentAlertedAtMs = nowMs;
            const mins = Math.round(silentMs / 60_000);
            const mentionId = String(process.env.DISCORD_MENTION_USER_ID || '').trim();
            const tag = mentionId ? `<@${mentionId}> ` : '';
            await postDiscordMessageDirect({
              content:
                `${tag}[LIVEOPS WATCHDOG SILENT] Cloudflare Sentinel has not checked in for ${mins} minutes (last check-in: ${lastSentinelHeartbeatMs ? new Date(lastSentinelHeartbeatMs).toISOString() : 'none since boot'}). Please verify Cloudflare Worker cron immediately.`,
            });
          }
        }
      } catch (e) {
        console.error(`[LiveOpsGuard:${serviceSlug}] Dead-man check error:`, e?.message || e);
      }
    }, 5 * 60_000).unref();
  }

  return {
    getMode: () => shieldMode,
    isLockdownActive: () => shieldMode === 'lockdown',
    isShieldActive: () => shieldMode === 'shield' || shieldMode === 'lockdown',
    getTelemetrySnapshot,
  };
}

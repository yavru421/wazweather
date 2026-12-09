// WaZWeather v6.1 — Production-Hardened Cloudflare Worker
// Features: Edge-Cached Telemetry Bundle, Dedicated Secrets (Zero Fallbacks), PBKDF2 + Server-Side Revocable Sessions,
// Account Lockout + D1 IP Rate Limiting, CSRF Origin Enforcement, Auth Audit Log, Secured /api/admin/* API, Idempotent Cron

const WORKER_VERSION = "v7.4-wisdot-roads";
const APP_BUILD_VERSION = "20261209-153000";
const BUNDLE_SCHEMA_VER = "v7";
const BUNDLE_FRESH_MS = 3 * 60 * 1000;        // 3 min fresh window
const BUNDLE_STALE_MAX_MS = 6 * 60 * 60 * 1000; // 6 hour stale-while-revalidate ceiling
const UPSTREAM_TIMEOUT_MS = 4500;             // hard ceiling per upstream fetch
const DEFAULT_LAT = 44.3936;
const DEFAULT_LON = -89.8173;
const DEFAULT_VAPID_PUB = "BMb36GOhjyJJzODjpDxXhmv7PZxyR-e2miXbuOakZESk83z-TgtgobvOXYIWGkgaDTREY9A5XcaXDTBfWQToHOM";
const SESSION_COOKIE = "waz_session";
const SESSION_TTL_SEC = 60 * 60 * 24 * 30; // 30 days
const SESSION_TOUCH_INTERVAL_MS = 5 * 60 * 1000; // 5 min throttle for last_seen_at writes
const MAX_DAILY_AI_CALLS = 25;
const MAX_LOCATIONS_PER_USER = 25;
const MIN_PASSWORD_LEN = 8;
const MAX_PASSWORD_LEN = 128;
const DUMMY_PBKDF2_HASH = "pbkdf2$100000$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};

// ─── Secrets, Crypto & Encoding Helpers ─────────────────────────────────────

function requireSecret(env, key) {
  const val = typeof env?.[key] === "string" ? env[key].trim() : "";
  if (!val) {
    throw new Error(`Required Worker secret not configured: ${key}`);
  }
  return val;
}

function hasSecret(env, key) {
  return typeof env?.[key] === "string" && env[key].trim().length > 0;
}

function base64UrlEncode(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let str = "";
  for (let i = 0; i < bytes.byteLength; i++) str += String.fromCharCode(bytes[i]);
  return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecodeToBytes(str) {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function hexEncode(buffer) {
  return Array.from(new Uint8Array(buffer)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Bytes(input) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)));
}

async function sha256Hex(input) {
  return hexEncode(await sha256Bytes(input));
}

async function timingSafeStringEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const [ha, hb] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha[i] ^ hb[i];
  return diff === 0 && a.length === b.length;
}

async function getSessionHmacKey(env) {
  const secret = requireSecret(env, "SESSION_SECRET");
  const keyBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("waz-session-v6.1:" + secret));
  return crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function signSessionToken(env, payloadObj, expSec) {
  const payload = { ...payloadObj, exp: expSec };
  const payloadB64 = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await getSessionHmacKey(env);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64));
  return `${payloadB64}.${base64UrlEncode(sig)}`;
}

async function verifySessionToken(env, token) {
  if (!token || !token.includes(".")) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;
  try {
    const key = await getSessionHmacKey(env);
    const sigBytes = base64UrlDecodeToBytes(sigB64);
    const valid = await crypto.subtle.verify("HMAC", key, sigBytes, new TextEncoder().encode(payloadB64));
    if (!valid) return null;
    const payload = JSON.parse(new TextDecoder().decode(base64UrlDecodeToBytes(payloadB64)));
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    if (!payload.sid || !payload.uid) return null;
    return payload;
  } catch {
    return null;
  }
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMat = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, keyMat, 256);
  return `pbkdf2$100000$${base64UrlEncode(salt)}$${base64UrlEncode(derived)}`;
}

async function verifyPassword(password, storedHash) {
  try {
    const parts = storedHash.split("$");
    if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
    const iterations = parseInt(parts[1], 10);
    if (!Number.isFinite(iterations) || iterations < 10000 || iterations > 500000) return false;
    const salt = base64UrlDecodeToBytes(parts[2]);
    const expected = base64UrlDecodeToBytes(parts[3]);
    const keyMat = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
    const derived = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, keyMat, 256));
    if (derived.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < derived.length; i++) diff |= derived[i] ^ expected[i];
    return diff === 0;
  } catch {
    return false;
  }
}

function getCookie(cookieHeader, name) {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(name + "=")) return trimmed.slice(name.length + 1);
  }
  return null;
}

function makeSessionCookie(token, isHttps) {
  const secure = isHttps ? "; Secure" : "";
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SEC}${secure}`;
}

function clearSessionCookie(isHttps) {
  const secure = isHttps ? "; Secure" : "";
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

function jsonResponse(data, status = 200, extraHeaders = {}, noStore = false) {
  const headers = {
    "Content-Type": "application/json",
    ...SECURITY_HEADERS,
    ...(noStore ? { "Cache-Control": "no-store" } : {}),
    ...extraHeaders,
  };
  return new Response(JSON.stringify(data), { status, headers });
}

async function readJsonBody(request, maxBytes = 32768) {
  const lenHeader = request.headers.get("Content-Length");
  if (lenHeader && parseInt(lenHeader, 10) > maxBytes) {
    return { ok: false, response: jsonResponse({ error: "Payload too large." }, 413, {}, true) };
  }
  try {
    const raw = await request.text();
    if (raw.length > maxBytes) {
      return { ok: false, response: jsonResponse({ error: "Payload too large." }, 413, {}, true) };
    }
    if (!raw.trim()) return { ok: true, data: {} };
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, response: jsonResponse({ error: "Expected JSON object body." }, 400, {}, true) };
    }
    return { ok: true, data: parsed };
  } catch {
    return { ok: false, response: jsonResponse({ error: "Malformed JSON body." }, 400, {}, true) };
  }
}

function isValidEmail(email) {
  return typeof email === "string" && email.length >= 5 && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function validatePassword(pw) {
  if (typeof pw !== "string" || pw.length < MIN_PASSWORD_LEN || pw.length > MAX_PASSWORD_LEN) {
    return `Password must be ${MIN_PASSWORD_LEN}-${MAX_PASSWORD_LEN} characters.`;
  }
  return null;
}

function truncate(str, max) {
  if (typeof str !== "string") return null;
  const s = str.trim();
  return s ? s.slice(0, max) : null;
}

// ─── CSRF Origin Guard, Zero-PII IP Hashing, Rate Limiting & Audit Log ──────

function verifySameOrigin(request, url, requireExplicit = true) {
  const origin = request.headers.get("Origin");
  if (origin) {
    return origin === url.origin;
  }
  const referer = request.headers.get("Referer");
  if (referer) {
    try {
      return new URL(referer).origin === url.origin;
    } catch {
      return false;
    }
  }
  const secFetchSite = request.headers.get("Sec-Fetch-Site");
  if (secFetchSite === "same-origin") return true;
  if (secFetchSite && secFetchSite !== "same-origin") return false;
  return !requireExplicit;
}

async function getClientIpHash(request, env, mode = "daily") {
  const rawIp = request.headers.get("cf-connecting-ip") || "unknown";
  const salt = requireSecret(env, "IP_SALT");
  if (mode === "ratelimit") {
    return (await sha256Hex(`${rawIp}:${salt}:rl`)).slice(0, 24);
  }
  const today = new Date().toISOString().slice(0, 10);
  return (await sha256Hex(`${rawIp}:${today}:${salt}`)).slice(0, 20);
}

async function checkRateLimitBlocked(env, bucketKey) {
  const now = Date.now();
  const row = await env.waz_analytics
    .prepare("SELECT count, window_start, blocked_until FROM rate_limits WHERE bucket_key = ?")
    .bind(bucketKey)
    .first()
    .catch(() => null);
  if (row && row.blocked_until > now) {
    return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((row.blocked_until - now) / 1000)) };
  }
  return { blocked: false, row };
}

async function consumeRateLimit(env, bucketKey, maxHits, windowMs, blockMs = windowMs) {
  const now = Date.now();
  try {
    const row = await env.waz_analytics
      .prepare(
        `INSERT INTO rate_limits (bucket_key, count, window_start, blocked_until)
         VALUES (?, 1, ?, 0)
         ON CONFLICT(bucket_key) DO UPDATE SET
           count = CASE
             WHEN rate_limits.blocked_until > excluded.window_start THEN rate_limits.count
             WHEN excluded.window_start - rate_limits.window_start >= ? THEN 1
             ELSE rate_limits.count + 1
           END,
           window_start = CASE
             WHEN rate_limits.blocked_until > excluded.window_start THEN rate_limits.window_start
             WHEN excluded.window_start - rate_limits.window_start >= ? THEN excluded.window_start
             ELSE rate_limits.window_start
           END,
           blocked_until = CASE
             WHEN rate_limits.blocked_until > excluded.window_start THEN rate_limits.blocked_until
             WHEN excluded.window_start - rate_limits.window_start >= ? THEN 0
             WHEN rate_limits.count + 1 > ? THEN excluded.window_start + ?
             ELSE 0
           END
         RETURNING count, blocked_until`
      )
      .bind(bucketKey, now, windowMs, windowMs, windowMs, maxHits, blockMs)
      .first();

    if (row && Number(row.blocked_until || 0) > now) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((Number(row.blocked_until) - now) / 1000)),
      };
    }
    const count = Number(row?.count || 1);
    return { allowed: true, remaining: Math.max(0, maxHits - count) };
  } catch (err) {
    console.error("[rate_limit] D1 error:", err?.message || err);
    return { allowed: true, remaining: 1 };
  }
}

async function logAudit(env, entry) {
  try {
    await env.waz_analytics
      .prepare(
        `INSERT INTO auth_audit_log
         (timestamp, event_type, actor_user_id, actor_email, actor_type, target_user_id, target_email, ip_hash, user_agent, success, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        new Date().toISOString(),
        entry.eventType,
        entry.actorUserId || null,
        entry.actorEmail || null,
        entry.actorType || "user",
        entry.targetUserId || null,
        entry.targetEmail || null,
        entry.ipHash || null,
        truncate(entry.userAgent, 180),
        entry.success === false ? 0 : 1,
        truncate(entry.detail, 400)
      )
      .run();
  } catch (err) {
    console.error("[audit] Failed to write log:", err?.message || err);
  }
}

// ─── Server-Side Revocable Sessions & Auth Helpers ──────────────────────────

function formatUserProfile(row) {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role || "user",
    gpsAutoMode: row.gps_auto_mode === 1,
    tempUnits: row.temp_units || "F",
    defaultRadarLayer: row.default_radar_layer || "radar",
    lastLoginAt: row.last_login_at || null,
    createdAt: row.created_at || null,
  };
}

async function createSession(env, request, user, ipHash) {
  const sid = crypto.randomUUID();
  const nonce = base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expSec = Math.floor(nowMs / 1000) + SESSION_TTL_SEC;
  const expiresAtIso = new Date(expSec * 1000).toISOString();
  const token = await signSessionToken(env, { sid, uid: user.id, n: nonce }, expSec);
  const tokenHash = await sha256Hex(token);
  const cf = request.cf || {};
  const ua = truncate(request.headers.get("User-Agent") || "", 200);

  await env.waz_analytics
    .prepare(
      `INSERT INTO sessions (id, user_id, token_hash, user_agent, ip_hash, cf_city, cf_region, created_at, last_seen_at, expires_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
    )
    .bind(sid, user.id, tokenHash, ua, ipHash || null, cf.city || null, cf.region || null, nowIso, nowIso, expiresAtIso)
    .run();

  return { sid, token, expiresAt: expiresAtIso };
}

async function getAuthenticatedSession(request, env, ctx) {
  const token = getCookie(request.headers.get("Cookie"), SESSION_COOKIE);
  if (!token) return null;
  const claims = await verifySessionToken(env, token);
  if (!claims?.sid || !claims?.uid) return null;

  const row = await env.waz_analytics
    .prepare(
      `SELECT
         s.id AS sid, s.token_hash, s.expires_at, s.revoked_at, s.last_seen_at,
         u.id, u.email, u.display_name, u.role, u.is_disabled, u.gps_auto_mode,
         u.temp_units, u.default_radar_layer, u.last_login_at, u.created_at
       FROM sessions s
       INNER JOIN users u ON u.id = s.user_id
       WHERE s.id = ? AND s.user_id = ?`
    )
    .bind(claims.sid, claims.uid)
    .first();

  if (!row) return null;
  if (row.revoked_at) return null;
  if (row.is_disabled === 1) return null;
  const nowIso = new Date().toISOString();
  if (row.expires_at <= nowIso) return null;

  const presentedHash = await sha256Hex(token);
  if (!(await timingSafeStringEqual(presentedHash, row.token_hash))) return null;

  // Throttled last_seen_at touch
  const lastSeenMs = Date.parse(row.last_seen_at || "");
  if (!Number.isFinite(lastSeenMs) || Date.now() - lastSeenMs > SESSION_TOUCH_INTERVAL_MS) {
    ctx.waitUntil(
      env.waz_analytics
        .prepare("UPDATE sessions SET last_seen_at = ? WHERE id = ?")
        .bind(nowIso, row.sid)
        .run()
        .catch(() => {})
    );
  }

  return {
    sessionId: row.sid,
    user: {
      id: row.id,
      email: row.email,
      display_name: row.display_name,
      role: row.role || "user",
      is_disabled: row.is_disabled || 0,
      gps_auto_mode: row.gps_auto_mode || 0,
      temp_units: row.temp_units || "F",
      default_radar_layer: row.default_radar_layer || "radar",
      last_login_at: row.last_login_at,
      created_at: row.created_at,
    },
  };
}

async function getUserLocations(env, userId) {
  const { results } = await env.waz_analytics
    .prepare("SELECT id, label, city_name, zip_code, lat, lon, is_default, created_at FROM saved_locations WHERE user_id = ? ORDER BY is_default DESC, created_at ASC")
    .bind(userId)
    .all();
  return results || [];
}

async function authenticateAdmin(request, env, ctx, url) {
  const authHeader = request.headers.get("Authorization") || "";
  const ipHashDaily = await getClientIpHash(request, env, "daily");
  const ua = request.headers.get("User-Agent") || "";

  if (authHeader.startsWith("Bearer ")) {
    const rlKey = `ip_admin_fail:${await getClientIpHash(request, env, "ratelimit")}`;
    const blocked = await checkRateLimitBlocked(env, rlKey);
    if (blocked.blocked) {
      return {
        ok: false,
        response: jsonResponse({ error: "Too many failed admin authentication attempts. Try again later." }, 429, { "Retry-After": String(blocked.retryAfterSec) }, true),
      };
    }

    const expected = requireSecret(env, "ADMIN_SECRET");
    const provided = authHeader.slice("Bearer ".length).trim();
    if (!(await timingSafeStringEqual(provided, expected))) {
      await consumeRateLimit(env, rlKey, 10, 15 * 60 * 1000, 15 * 60 * 1000);
      await logAudit(env, {
        eventType: "admin_auth_failed",
        actorType: "admin_bearer",
        ipHash: ipHashDaily,
        userAgent: ua,
        success: false,
        detail: `Invalid Bearer secret on ${request.method} ${url.pathname}`,
      });
      return { ok: false, response: jsonResponse({ error: "Invalid admin credentials." }, 401, {}, true) };
    }

    return {
      ok: true,
      actor: {
        actorType: "admin_bearer",
        actorUserId: null,
        actorEmail: "operator@bearer",
        ipHash: ipHashDaily,
        userAgent: ua,
      },
    };
  }

  // Browser cookie admin session
  const auth = await getAuthenticatedSession(request, env, ctx);
  if (!auth) {
    return { ok: false, response: jsonResponse({ error: "Admin authentication required." }, 401, {}, true) };
  }
  if (auth.user.role !== "admin") {
    await logAudit(env, {
      eventType: "admin_auth_failed",
      actorUserId: auth.user.id,
      actorEmail: auth.user.email,
      actorType: "user",
      ipHash: ipHashDaily,
      userAgent: ua,
      success: false,
      detail: `Non-admin attempted ${request.method} ${url.pathname}`,
    });
    return { ok: false, response: jsonResponse({ error: "Forbidden: admin role required." }, 403, {}, true) };
  }

  const isMutating = request.method !== "GET" && request.method !== "HEAD";
  if (isMutating && !verifySameOrigin(request, url, true)) {
    return { ok: false, response: jsonResponse({ error: "Cross-origin admin mutation blocked." }, 403, {}, true) };
  }

  return {
    ok: true,
    actor: {
      actorType: "admin_session",
      actorUserId: auth.user.id,
      actorEmail: auth.user.email,
      sessionId: auth.sessionId,
      ipHash: ipHashDaily,
      userAgent: ua,
    },
  };
}

// ─── VAPID Web Push Helpers ─────────────────────────────────────────────────

async function createVapidToken(audience, privateJwk) {
  const header = { typ: "JWT", alg: "ES256" };
  const payload = { aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "mailto:john@dondlingergc.com" };
  const enc = (o) => base64UrlEncode(new TextEncoder().encode(JSON.stringify(o)));
  const dataToSign = new TextEncoder().encode(`${enc(header)}.${enc(payload)}`);
  const key = await crypto.subtle.importKey("jwk", privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: { name: "SHA-256" } }, key, dataToSign);
  return `${enc(header)}.${enc(payload)}.${base64UrlEncode(sig)}`;
}

async function pushToAll(env, title, body, preferenceColumn = null, link = "/") {
  const ts = Date.now();
  const insertRes = await env.waz_analytics
    .prepare("INSERT INTO notifications (title, message, timestamp, link) VALUES (?, ?, ?, ?)")
    .bind(title, body, ts, link || "/")
    .run();
  const notificationId = insertRes?.meta?.last_row_id ?? null;

  let query = "SELECT endpoint FROM subscriptions";
  if (preferenceColumn === "preferences_weather" || preferenceColumn === "preferences_river" || preferenceColumn === "preferences_aqi") {
    query += ` WHERE ${preferenceColumn} = 1`;
  }
  const { results: subs } = await env.waz_analytics.prepare(query).all();
  const totalTargeted = subs?.length || 0;
  if (!totalTargeted || !env.VAPID_PRIVATE_KEY) {
    return { sent: 0, totalTargeted, prunedGone: 0, notificationId };
  }

  const vapidPub = (env.VAPID_PUBLIC_KEY || DEFAULT_VAPID_PUB).trim();
  let privateJwk;
  try {
    privateJwk = JSON.parse(env.VAPID_PRIVATE_KEY.trim());
  } catch {
    return { sent: 0, totalTargeted, prunedGone: 0, notificationId };
  }

  let sent = 0;
  let prunedGone = 0;
  await Promise.allSettled(
    subs.map(async (row) => {
      try {
        const u = new URL(row.endpoint);
        const token = await createVapidToken(`${u.protocol}//${u.host}`, privateJwk);
        const res = await fetch(row.endpoint, {
          method: "POST",
          headers: { Authorization: `vapid t=${token}, k=${vapidPub}`, TTL: "86400", "Content-Length": "0" },
        });
        if (res.status === 410 || res.status === 404) {
          await env.waz_analytics.prepare("DELETE FROM subscriptions WHERE endpoint = ?").bind(row.endpoint).run();
          prunedGone++;
        } else if (res.ok) {
          sent++;
        }
      } catch {
        // ignore single push endpoint errors
      }
    })
  );
  return { sent, totalTargeted, prunedGone, notificationId };
}

// ─── D1 Cron State & Scheduled Telemetry Checks ─────────────────────────────

async function readState(env) {
  try {
    const row = await env.waz_analytics.prepare("SELECT val FROM cron_state WHERE key = ?").bind("state").first();
    return row ? JSON.parse(row.val) : {};
  } catch {
    return {};
  }
}

async function writeState(env, stateObj) {
  await env.waz_analytics
    .prepare("INSERT OR REPLACE INTO cron_state (key, val) VALUES (?, ?)")
    .bind("state", JSON.stringify(stateObj))
    .run();
}

async function generateAlertWithBudget(env, state, todayDate, rawText) {
  if (state.ai_budget_date !== todayDate) {
    state.ai_budget_date = todayDate;
    state.ai_calls_today = 0;
  }
  if (!env.AI || state.ai_calls_today >= MAX_DAILY_AI_CALLS) return rawText;
  try {
    state.ai_calls_today++;
    const resp = await env.AI.run("@cf/meta/llama-3.1-8b-instruct", {
      messages: [
        { role: "system", content: "Write a crisp 1-sentence local weather alert for Wood County / Lake Wazeecha, WI. Direct, practical, zero fluff." },
        { role: "user", content: rawText },
      ],
      max_tokens: 70,
    });
    return resp?.response?.trim() || rawText;
  } catch {
    return rawText;
  }
}

function parseUsgsHydrology(usgsJson) {
  const out = {
    siteId: "05400760",
    siteName: "Wisconsin River at Wisconsin Rapids, WI",
    currentCfs: null,
    currentStageFt: null,
    delta6hCfs: null,
    updatedAt: null,
    forecastCrestCfs: null,
    forecastCrestStageFt: null,
    forecastCrestTime: null,
    series: [],
  };
  const series = usgsJson?.value?.timeSeries;
  if (!Array.isArray(series)) return out;

  for (const ts of series) {
    const code = ts?.variable?.variableCode?.[0]?.value;
    const vals = ts?.values?.[0]?.value;
    if (!Array.isArray(vals) || !vals.length) continue;

    const valid = vals
      .map((v) => ({ t: v.dateTime, v: parseFloat(v.value) }))
      .filter((x) => Number.isFinite(x.v) && x.v > -9999);
    if (!valid.length) continue;

    const latest = valid[valid.length - 1];
    if (code === "00060") {
      out.currentCfs = Math.round(latest.v);
      out.updatedAt = latest.t;
      const idx6h = Math.max(0, valid.length - 25);
      out.delta6hCfs = Math.round(latest.v - valid[idx6h].v);
      const step = Math.max(1, Math.floor(valid.length / 56));
      for (let i = 0; i < valid.length; i += step) {
        out.series.push({ time: valid[i].t, cfs: Math.round(valid[i].v) });
      }
      if (out.series[out.series.length - 1]?.time !== latest.t) {
        out.series.push({ time: latest.t, cfs: Math.round(latest.v) });
      }
    } else if (code === "00065") {
      out.currentStageFt = Number(latest.v.toFixed(2));
    }
  }
  return out;
}

function parseNwpsHydrology(nwpsJson) {
  const out = {
    siteId: "WIRW3",
    siteName: "Wisconsin River at Wisconsin Rapids, WI",
    currentCfs: null,
    currentStageFt: null,
    delta6hCfs: null,
    updatedAt: null,
    forecastCrestCfs: null,
    forecastCrestStageFt: null,
    forecastCrestTime: null,
    series: [],
  };
  const obs = nwpsJson?.observed?.data;
  if (!Array.isArray(obs) || obs.length === 0) return null;

  const valid = obs.filter(
    (d) => d && Number.isFinite(d.secondary) && d.secondary > 0 && d.secondary < 500
  );
  if (valid.length === 0) return null;

  const latest = valid[valid.length - 1];
  out.currentCfs = Math.round(latest.secondary * 1000);
  out.currentStageFt =
    Number.isFinite(latest.primary) && latest.primary > -900
      ? Number(latest.primary.toFixed(2))
      : null;
  out.updatedAt = latest.validTime || null;

  const latestMs = Date.parse(latest.validTime || "");
  if (Number.isFinite(latestMs)) {
    const target6h = latestMs - 6 * 3600 * 1000;
    let refPt = valid[Math.max(0, valid.length - 73)];
    for (let i = valid.length - 1; i >= 0; i--) {
      const tMs = Date.parse(valid[i].validTime || "");
      if (Number.isFinite(tMs) && tMs <= target6h) {
        refPt = valid[i];
        break;
      }
    }
    if (refPt) {
      out.delta6hCfs = out.currentCfs - Math.round(refPt.secondary * 1000);
    }

    const cutoff7d = latestMs - 7 * 24 * 3600 * 1000;
    const recent = valid.filter((d) => {
      const tMs = Date.parse(d.validTime || "");
      return Number.isFinite(tMs) && tMs >= cutoff7d;
    });
    const pool = recent.length > 4 ? recent : valid;
    const step = Math.max(1, Math.floor(pool.length / 56));
    for (let i = 0; i < pool.length; i += step) {
      out.series.push({ time: pool[i].validTime, cfs: Math.round(pool[i].secondary * 1000) });
    }
    if (out.series[out.series.length - 1]?.time !== latest.validTime) {
      out.series.push({ time: latest.validTime, cfs: out.currentCfs });
    }
  }

  const fcst = nwpsJson?.forecast?.data;
  if (Array.isArray(fcst) && fcst.length > 0) {
    let peak = null;
    for (const f of fcst) {
      if (f && Number.isFinite(f.secondary) && f.secondary > 0 && f.secondary < 500) {
        if (!peak || f.secondary > peak.secondary) peak = f;
      }
    }
    if (peak) {
      out.forecastCrestCfs = Math.round(peak.secondary * 1000);
      out.forecastCrestStageFt =
        Number.isFinite(peak.primary) && peak.primary > -900
          ? Number(peak.primary.toFixed(2))
          : null;
      out.forecastCrestTime = peak.validTime || null;
    }
  }

  return out;
}

async function fetchHydrologyFast() {
  const nwps = await fetchJsonWithTimeout(
    "https://api.water.noaa.gov/nwps/v1/gauges/WIRW3/stageflow",
    {},
    3200
  );
  const parsedNwps = parseNwpsHydrology(nwps);
  if (parsedNwps && parsedNwps.currentCfs !== null) {
    return parsedNwps;
  }
  const usgs = await fetchJsonWithTimeout(
    "https://waterservices.usgs.gov/nwis/iv/?sites=05400760&parameterCd=00060,00065&format=json&period=PT36H",
    {},
    3800
  );
  return parseUsgsHydrology(usgs);
}

async function runChecks(env, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const report = {
    ok: true,
    dryRun,
    startedAt,
    durationMs: 0,
    conditions: null,
    fdd: null,
    decisions: [],
    aiBudget: null,
    pruned: { notifications: 0, sessions: 0, rateLimits: 0, analytics: 0, auditLog: 0, bundleCache: 0 },
    error: null,
  };

  const WEATHER_URL = `https://api.open-meteo.com/v1/forecast?latitude=${DEFAULT_LAT}&longitude=${DEFAULT_LON}&current=temperature_2m,precipitation,weather_code,wind_gusts_10m&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,weather_code&timezone=America%2FChicago&wind_speed_unit=mph&precipitation_unit=inch&temperature_unit=fahrenheit`;
  const NWS_URL = `https://api.weather.gov/alerts/active?point=${DEFAULT_LAT},${DEFAULT_LON}`;

  try {
    const [wxRes, hydro, nwsRes] = await Promise.all([
      fetch(WEATHER_URL),
      fetchHydrologyFast(),
      fetch(NWS_URL, { headers: { "User-Agent": "WaZWeather-v7.0 (john@dondlingergc.com)" } }).catch(() => null),
    ]);

    const wx = await wxRes.json();
    const nws = nwsRes ? await nwsRes.json().catch(() => null) : null;

    const current = wx?.current;
    const daily = wx?.daily;
    if (!current || !daily) {
      report.ok = false;
      report.error = "Upstream Open-Meteo returned incomplete payload.";
      report.durationMs = Date.now() - startedMs;
      return report;
    }

    const state = await readState(env);
    const [todayDate, timePart] = current.time.split("T");
    const localHour = parseInt(timePart.split(":")[0], 10);
    const now = Date.now();
    const activeNwsFeatures = nws?.features || [];

    report.conditions = {
      obsTime: current.time,
      tempF: current.temperature_2m,
      gustMph: current.wind_gusts_10m,
      precipIn: current.precipitation,
      highF: daily.temperature_2m_max?.[0] ?? null,
      lowF: daily.temperature_2m_min?.[0] ?? null,
      riverCfs: hydro.currentCfs,
      riverStageFt: hydro.currentStageFt,
      activeNwsCount: activeNwsFeatures.length,
    };

    // 1. Daily Freezing Degree Days (Nov-Apr ice season)
    const month = parseInt(todayDate.slice(5, 7), 10);
    const inIceSeason = month >= 11 || month <= 4;
    if (state.last_fdd_date !== todayDate && daily.temperature_2m_max?.length && daily.temperature_2m_min?.length) {
      if (inIceSeason) {
        const meanTemp = (daily.temperature_2m_max[0] + daily.temperature_2m_min[0]) / 2;
        const fddDelta = Number((32 - meanTemp).toFixed(1));
        const prev = await env.waz_analytics.prepare("SELECT cumulative_fdd FROM daily_fdd ORDER BY obs_date DESC LIMIT 1").first().catch(() => null);
        const base = prev ? Number(prev.cumulative_fdd) : 0;
        const nextCum = Number(Math.max(0, base + fddDelta).toFixed(1));
        report.fdd = { obsDate: todayDate, meanTempF: Number(meanTemp.toFixed(1)), fddDelta, cumulativeFdd: nextCum, action: dryRun ? "would_update" : "updated" };
        if (!dryRun) {
          await env.waz_analytics
            .prepare("INSERT OR REPLACE INTO daily_fdd (obs_date, mean_temp_f, fdd_delta, cumulative_fdd, updated_at) VALUES (?, ?, ?, ?, ?)")
            .bind(todayDate, Number(meanTemp.toFixed(1)), fddDelta, nextCum, new Date().toISOString())
            .run();
        }
      } else {
        report.fdd = { obsDate: todayDate, action: "skipped_off_season" };
      }
      if (!dryRun) state.last_fdd_date = todayDate;
    } else {
      report.fdd = { obsDate: todayDate, action: "already_recorded_today" };
    }

    // 2. Idempotent NWS Alerts (strictly once per unique alert ID)
    if (!state.sent_nws_ids) state.sent_nws_ids = {};
    let newNwsAlerts = 0;
    for (const feature of activeNwsFeatures) {
      const props = feature.properties || {};
      const alertId = props.id || feature.id;
      if (!alertId || state.sent_nws_ids[alertId]) continue;
      newNwsAlerts++;
      const raw = `NWS ${props.event} for Wood County / Lake Wazeecha: ${props.headline || ""}`.trim();
      if (dryRun) {
        report.decisions.push({ rule: "nws_alert", status: "would_send", detail: raw });
      } else {
        const body = await generateAlertWithBudget(env, state, todayDate, raw);
        const res = await pushToAll(env, `⚠️ ${props.event}`, body, "preferences_weather");
        state.sent_nws_ids[alertId] = now;
        report.decisions.push({ rule: "nws_alert", status: "sent", detail: `${props.event} (${res.sent}/${res.totalTargeted})` });
      }
    }
    if (newNwsAlerts === 0) {
      report.decisions.push({ rule: "nws_alert", status: "noop", detail: `${activeNwsFeatures.length} active (0 unsent)` });
    }
    if (!dryRun) {
      for (const [id, ts] of Object.entries(state.sent_nws_ids)) {
        if (now - ts > 48 * 3600 * 1000) delete state.sent_nws_ids[id];
      }
    }

    // 3. Morning Briefing (once daily at >= 7 AM local)
    if (localHour >= 7 && state.daily_forecast_sent_date !== todayDate) {
      const raw = `Lake Wazeecha today: High ${Math.round(daily.temperature_2m_max[0])}°F, Low ${Math.round(daily.temperature_2m_min[0])}°F, precip ${daily.precipitation_sum[0]} in.`;
      if (dryRun) {
        report.decisions.push({ rule: "morning_briefing", status: "would_send", detail: raw });
      } else {
        const body = await generateAlertWithBudget(env, state, todayDate, raw);
        const res = await pushToAll(env, "🌤️ Morning Briefing", body, "preferences_weather");
        state.daily_forecast_sent_date = todayDate;
        report.decisions.push({ rule: "morning_briefing", status: "sent", detail: `${res.sent}/${res.totalTargeted} delivered` });
      }
    } else {
      report.decisions.push({ rule: "morning_briefing", status: "noop", detail: state.daily_forecast_sent_date === todayDate ? "Already sent today" : `Local hour ${localHour} < 7` });
    }

    // 4. High Wind Transition (>= 35 mph, once per day)
    if (current.wind_gusts_10m >= 35 && state.last_high_wind_date !== todayDate) {
      const raw = `Wind gusts hit ${Math.round(current.wind_gusts_10m)} mph at Lake Wazeecha — secure loose materials and watch lake chop.`;
      if (dryRun) {
        report.decisions.push({ rule: "high_wind", status: "would_send", detail: raw });
      } else {
        const body = await generateAlertWithBudget(env, state, todayDate, raw);
        const res = await pushToAll(env, "💨 High Wind Gusts", body, "preferences_weather");
        state.last_high_wind_date = todayDate;
        report.decisions.push({ rule: "high_wind", status: "sent", detail: `${res.sent}/${res.totalTargeted} delivered` });
      }
    } else {
      report.decisions.push({ rule: "high_wind", status: "noop", detail: `Gust ${current.wind_gusts_10m} mph (< 35 or sent)` });
    }

    // 5. Wisconsin River High Flow (> 10,000 CFS, once per day)
    if (hydro.currentCfs && hydro.currentCfs > 10000 && state.last_high_river_date !== todayDate) {
      const raw = `Wisconsin River at Wisconsin Rapids reached ${hydro.currentCfs.toLocaleString()} CFS (Stage ${hydro.currentStageFt} ft).`;
      if (dryRun) {
        report.decisions.push({ rule: "high_river", status: "would_send", detail: raw });
      } else {
        const body = await generateAlertWithBudget(env, state, todayDate, raw);
        const res = await pushToAll(env, "🌊 High River Flow", body, "preferences_river");
        state.last_high_river_date = todayDate;
        report.decisions.push({ rule: "high_river", status: "sent", detail: `${res.sent}/${res.totalTargeted} delivered` });
      }
    } else {
      report.decisions.push({ rule: "high_river", status: "noop", detail: `${hydro.currentCfs ?? "--"} CFS (<= 10,000 or sent)` });
    }

    report.aiBudget = {
      date: state.ai_budget_date || todayDate,
      used: state.ai_budget_date === todayDate ? (state.ai_calls_today || 0) : 0,
      max: MAX_DAILY_AI_CALLS,
    };

    if (!dryRun) {
      state.last_run_at = startedAt;
      state.last_run_status = "ok";
      state.last_run_ms = Date.now() - startedMs;
      await writeState(env, state);

      // Routine hygiene pruning (bounded growth across all D1 tables)
      const notifCutoff = now - 30 * 24 * 3600 * 1000;
      const analyticsCutoffIso = new Date(now - 30 * 24 * 3600 * 1000).toISOString();
      const auditCutoffIso = new Date(now - 90 * 24 * 3600 * 1000).toISOString();
      const sessionCutoffIso = new Date(now - 7 * 24 * 3600 * 1000).toISOString();
      const rlCutoff = now - 24 * 3600 * 1000;
      const bundleCutoff = now - 24 * 3600 * 1000;
      const metaCutoff = now - 30 * 24 * 3600 * 1000;
      const vPrefix = `${BUNDLE_SCHEMA_VER}:%`;
      const afdPrefix = `afd:${BUNDLE_SCHEMA_VER}:%`;
      const spcPrefix = `spc:${BUNDLE_SCHEMA_VER}:%`;

      const [pNotif, pSess, pRl, pAn, pAudit, pCache] = await Promise.all([
        env.waz_analytics.prepare("DELETE FROM notifications WHERE timestamp < ?").bind(notifCutoff).run().catch(() => null),
        env.waz_analytics.prepare("DELETE FROM sessions WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?").bind(sessionCutoffIso, sessionCutoffIso).run().catch(() => null),
        env.waz_analytics.prepare("DELETE FROM rate_limits WHERE window_start < ? AND blocked_until < ?").bind(rlCutoff, now).run().catch(() => null),
        env.waz_analytics.prepare("DELETE FROM analytics WHERE timestamp < ?").bind(analyticsCutoffIso).run().catch(() => null),
        env.waz_analytics.prepare("DELETE FROM auth_audit_log WHERE timestamp < ?").bind(auditCutoffIso).run().catch(() => null),
        env.waz_analytics
          .prepare(
            `DELETE FROM bundle_cache
             WHERE (cache_key LIKE ? AND updated_at < ?)
                OR (cache_key LIKE 'meta:%' AND updated_at < ?)
                OR (cache_key NOT LIKE ? AND cache_key NOT LIKE 'meta:%' AND cache_key NOT LIKE ? AND cache_key NOT LIKE ?)`
          )
          .bind(vPrefix, bundleCutoff, metaCutoff, vPrefix, afdPrefix, spcPrefix)
          .run()
          .catch(() => null),
      ]);
      report.pruned = {
        notifications: pNotif?.meta?.changes || 0,
        sessions: pSess?.meta?.changes || 0,
        rateLimits: pRl?.meta?.changes || 0,
        analytics: pAn?.meta?.changes || 0,
        auditLog: pAudit?.meta?.changes || 0,
        bundleCache: pCache?.meta?.changes || 0,
      };
    }

    report.durationMs = Date.now() - startedMs;
    return report;
  } catch (err) {
    console.error("[cron] Fatal:", err?.message || err);
    report.ok = false;
    report.error = err?.message || String(err);
    report.durationMs = Date.now() - startedMs;
    return report;
  }
}

// ─── Unified Edge + D1 Stale-While-Revalidate Telemetry Bundle (/api/bundle) ─

const NWS_HEADERS = {
  "User-Agent": "WaZWeather-v7.0 (john@dondlingergc.com)",
  Accept: "application/geo+json, application/ld+json, application/json",
};

const WFO_NAMES = {
  GRB: "NWS Green Bay, WI",
  ARX: "NWS La Crosse, WI",
  MKX: "NWS Milwaukee/Sullivan, WI",
  MPX: "NWS Twin Cities, MN",
  DLH: "NWS Duluth, MN",
  MQT: "NWS Marquette, MI",
  LOT: "NWS Chicago, IL",
  DVN: "NWS Quad Cities, IA/IL",
  DMX: "NWS Des Moines, IA",
  GRR: "NWS Grand Rapids, MI",
  DTX: "NWS Detroit, MI",
  APX: "NWS Gaylord, MI",
};

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  try {
    const res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

function haversineMiles(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 3958.8;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function cleanStationName(rawName, stationId) {
  if (!rawName || typeof rawName !== "string") return stationId || "Local Airport";
  let s = rawName
    .replace(/,\s*South Wood County Airport/i, " Airport")
    .replace(/Municipal Airport/i, "Airport")
    .replace(/Regional Airport/i, "Airport")
    .replace(/International Airport/i, "Intl")
    .trim();
  if (s.includes(",")) {
    const parts = s.split(",").map((p) => p.trim()).filter(Boolean);
    s = parts[0].length >= 4 ? parts[0] : parts.join(" ");
  }
  return s.slice(0, 28);
}

async function resolveStationAndWfo(env, rLat, rLon) {
  const metaKey = `meta:${rLat},${rLon}`;
  try {
    const row = await env.waz_analytics
      .prepare("SELECT payload, updated_at FROM bundle_cache WHERE cache_key = ?")
      .bind(metaKey)
      .first();
    if (row?.payload && Date.now() - Number(row.updated_at || 0) < 30 * 24 * 3600 * 1000) {
      return JSON.parse(row.payload);
    }
  } catch {}

  const isWazDefault = Math.abs(rLat - 44.39) <= 0.06 && Math.abs(rLon - -89.82) <= 0.06;
  const fallback = isWazDefault
    ? {
        wfo: "GRB",
        state: "WI",
        stationId: "KISW",
        stationName: "WI Rapids Airport",
        distanceMiles: 2.5,
      }
    : {
        wfo: "GRB",
        state: "WI",
        stationId: null,
        stationName: null,
        distanceMiles: 999,
      };

  const pts = await fetchJsonWithTimeout(`https://api.weather.gov/points/${rLat},${rLon}`, { headers: NWS_HEADERS }, 2800);
  if (!pts?.properties) return fallback;

  const wfo = (pts.properties.cwa || fallback.wfo || "GRB").toUpperCase();
  const state = (pts.properties.relativeLocation?.properties?.state || fallback.state || "WI").toUpperCase();
  let stationId = fallback.stationId;
  let stationName = fallback.stationName;
  let distanceMiles = fallback.distanceMiles;

  if (pts.properties.observationStations) {
    const stJson = await fetchJsonWithTimeout(pts.properties.observationStations, { headers: NWS_HEADERS }, 2800);
    const features = Array.isArray(stJson?.features) ? stJson.features : [];
    if (features.length > 0) {
      // Prefer nearest official 4-letter ICAO airport station within top 3 candidates
      const top = features.slice(0, 3);
      const chosen =
        top.find((f) => /^[KP][A-Z0-9]{3}$/.test(f?.properties?.stationIdentifier || "")) || features[0];
      const id = chosen?.properties?.stationIdentifier || null;
      const coords = chosen?.geometry?.coordinates;
      if (id && Array.isArray(coords) && coords.length >= 2) {
        stationId = id;
        stationName = cleanStationName(chosen?.properties?.name, id);
        distanceMiles = Number(haversineMiles(rLat, rLon, coords[1], coords[0]).toFixed(1));
      }
    }
  }

  const resolved = { wfo, state, stationId, stationName, distanceMiles };
  try {
    await env.waz_analytics
      .prepare("INSERT OR REPLACE INTO bundle_cache (cache_key, payload, updated_at) VALUES (?, ?, ?)")
      .bind(metaKey, JSON.stringify(resolved), Date.now())
      .run();
  } catch {}
  return resolved;
}

async function fetchLiveAsos(meta) {
  if (!meta?.stationId) return null;
  const obs = await fetchJsonWithTimeout(
    `https://api.weather.gov/stations/${meta.stationId}/observations/latest`,
    { headers: NWS_HEADERS },
    3000
  );
  const p = obs?.properties;
  if (!p) return null;

  const cToF = (c) => (Number.isFinite(c) ? Number(((c * 9) / 5 + 32).toFixed(1)) : null);
  const kmhToMph = (k) => (Number.isFinite(k) ? Number((k * 0.621371).toFixed(1)) : null);
  const mToMi = (m) => (Number.isFinite(m) ? Number((m / 1609.344).toFixed(1)) : null);

  const tempF = cToF(p.temperature?.value);
  if (tempF === null) return null;

  const obsMs = Date.parse(p.timestamp || "");
  const ageMinutes = Number.isFinite(obsMs) ? Math.max(0, Math.round((Date.now() - obsMs) / 60000)) : 999;
  const dewPointF = cToF(p.dewpoint?.value);
  const windChillF = cToF(p.windChill?.value);
  const heatIndexF = cToF(p.heatIndex?.value);
  const windSpeedMph = kmhToMph(p.windSpeed?.value);
  const windGustMph = kmhToMph(p.windGust?.value);
  const windDirDeg = Number.isFinite(p.windDirection?.value) ? Number(p.windDirection.value) : null;
  const visibilityMiles = mToMi(p.visibility?.value);
  const pressureHpa = Number.isFinite(p.barometricPressure?.value)
    ? Number((p.barometricPressure.value / 100).toFixed(1))
    : null;
  const dist = Number.isFinite(meta.distanceMiles) ? meta.distanceMiles : 999;

  return {
    stationId: meta.stationId,
    stationName: meta.stationName || meta.stationId,
    distanceMiles: dist,
    observedAt: p.timestamp || null,
    ageMinutes,
    tempF,
    dewPointF,
    feelsLikeF: windChillF ?? heatIndexF ?? tempF,
    windSpeedMph,
    windGustMph,
    windDirDeg,
    visibilityMiles,
    pressureHpa,
    textDescription: (p.textDescription || "").trim(),
    isFreshAndLocal: ageMinutes <= 90 && dist <= 25,
  };
}

async function fetchModelEnsemble(rLat, rLon) {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${rLat}&longitude=${rLon}` +
    `&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,snowfall_sum` +
    `&models=gfs_seamless,ecmwf_ifs025,gem_seamless,icon_seamless` +
    `&forecast_days=7&timezone=auto&temperature_unit=fahrenheit&precipitation_unit=inch`;
  const res = await fetchJsonWithTimeout(url, {}, 3400);
  const d = res?.daily;
  if (!d || !Array.isArray(d.time) || d.time.length === 0) return null;
  const arr = (k) => (Array.isArray(d[k]) ? d[k].map((v) => (Number.isFinite(v) ? Number(v) : 0)) : []);
  return {
    time: d.time,
    gfsMax: arr("temperature_2m_max_gfs_seamless"),
    ecmwfMax: arr("temperature_2m_max_ecmwf_ifs025"),
    gemMax: arr("temperature_2m_max_gem_seamless"),
    iconMax: arr("temperature_2m_max_icon_seamless"),
    gfsMin: arr("temperature_2m_min_gfs_seamless"),
    ecmwfMin: arr("temperature_2m_min_ecmwf_ifs025"),
    gemMin: arr("temperature_2m_min_gem_seamless"),
    iconMin: arr("temperature_2m_min_icon_seamless"),
    gfsPrecip: arr("precipitation_sum_gfs_seamless"),
    ecmwfPrecip: arr("precipitation_sum_ecmwf_ifs025"),
    gemPrecip: arr("precipitation_sum_gem_seamless"),
    iconPrecip: arr("precipitation_sum_icon_seamless"),
    gfsSnow: arr("snowfall_sum_gfs_seamless"),
    ecmwfSnow: arr("snowfall_sum_ecmwf_ifs025"),
    gemSnow: arr("snowfall_sum_gem_seamless"),
    iconSnow: arr("snowfall_sum_icon_seamless"),
  };
}

function extractAfdFallbackBullets(productText) {
  if (!productText || typeof productText !== "string") return { keyBullets: [], discussionExcerpt: "" };
  const text = productText.replace(/\r/g, "");
  const keyBullets = [];

  const kmMatch = text.match(/\.KEY MESSAGES\.{2,3}([\s\S]*?)(?:&&|\n\.[A-Z])/i);
  if (kmMatch && kmMatch[1]) {
    const rawItems = kmMatch[1].split(/\n\s*[-*]\s+/).map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
    for (const item of rawItems) {
      if (item.length >= 18 && !item.startsWith(".")) {
        keyBullets.push(item.slice(0, 210));
      }
    }
  }

  const discMatch = text.match(/\.(?:DISCUSSION|SHORT TERM|NEAR TERM|SYNOPSIS)\.{2,3}([\s\S]*?)(?:&&|\n\.AVIATION|\$\$)/i);
  const discussionExcerpt = discMatch && discMatch[1]
    ? discMatch[1].replace(/\s+/g, " ").trim().slice(0, 1700)
    : text.replace(/\s+/g, " ").trim().slice(0, 1500);

  if (keyBullets.length < 3 && discussionExcerpt) {
    const sentences = discussionExcerpt
      .replace(/^Issued at[^.]+\.\s*/i, "")
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 32 && s.length <= 200 && !/^[A-Z0-9\s/.]+$/.test(s));
    for (const s of sentences) {
      if (keyBullets.length >= 3) break;
      if (!keyBullets.some((b) => b.slice(0, 24).toLowerCase() === s.slice(0, 24).toLowerCase())) {
        keyBullets.push(s);
      }
    }
  }

  return { keyBullets: keyBullets.slice(0, 3), discussionExcerpt };
}

async function getForecasterTake(env, wfo) {
  const officeCode = (wfo || "GRB").toUpperCase();
  const officeName = WFO_NAMES[officeCode] || `NWS ${officeCode}`;
  const cacheKey = `afd:v7:${officeCode}`;

  let cachedObj = null;
  let cachedAgeMs = Infinity;
  try {
    const row = await env.waz_analytics
      .prepare("SELECT payload, updated_at FROM bundle_cache WHERE cache_key = ?")
      .bind(cacheKey)
      .first();
    if (row?.payload) {
      cachedObj = JSON.parse(row.payload);
      cachedAgeMs = Date.now() - Number(row.updated_at || 0);
      if (cachedAgeMs < 30 * 60 * 1000 && cachedObj?.bullets?.length >= 2) {
        return cachedObj;
      }
    }
  } catch {}

  const afd = await fetchJsonWithTimeout(
    `https://api.weather.gov/products/types/AFD/locations/${officeCode}/latest`,
    { headers: NWS_HEADERS },
    2800
  );
  if (!afd?.productText) return cachedObj;

  if (cachedObj && cachedObj.productId === afd.id && cachedObj.bullets?.length >= 2) {
    try {
      await env.waz_analytics
        .prepare("UPDATE bundle_cache SET updated_at = ? WHERE cache_key = ?")
        .bind(Date.now(), cacheKey)
        .run();
    } catch {}
    return cachedObj;
  }

  const { keyBullets, discussionExcerpt } = extractAfdFallbackBullets(afd.productText);
  let bullets = keyBullets;
  let source = "nws_key_messages";

  if (env.AI && discussionExcerpt.length > 80) {
    try {
      const aiTask = env.AI.run("@cf/meta/llama-3.1-8b-instruct", {
        messages: [
          {
            role: "system",
            content:
              "Rewrite this National Weather Service forecaster discussion into EXACTLY 3 short plain-English bullet points for everyday residents. Rules: 12 to 22 words per bullet. No jargon (no VFR, MVFR, TAF, shortwave, CWA, P-type). Explain what weather to expect, timing, and any uncertainty. Output ONLY 3 lines starting with '- '.",
          },
          {
            role: "user",
            content:
              (keyBullets.length ? `Key messages:\n- ${keyBullets.join("\n- ")}\n\n` : "") +
              `Discussion:\n${discussionExcerpt}`,
          },
        ],
        max_tokens: 175,
      });
      const resp = await Promise.race([
        aiTask,
        new Promise((_, rej) => setTimeout(() => rej(new Error("ai_timeout")), 3000)),
      ]);
      const raw = (resp?.response || "").trim();
      const parsedAi = raw
        .split(/\n+/)
        .map((l) => l.replace(/^[\s\-*•\d.)]+/, "").trim())
        .filter((l) => l.length >= 18 && l.length <= 210);
      if (parsedAi.length >= 2) {
        bullets = parsedAi.slice(0, 3);
        source = "edge_ai_summary";
      }
    } catch {
      // keep clean deterministic NWS bullets
    }
  }

  if (!bullets || bullets.length === 0) return cachedObj;

  const result = {
    productId: afd.id || "",
    officeCode,
    officeName,
    issuedAt: afd.issuanceTime || new Date().toISOString(),
    bullets,
    source,
  };

  try {
    await env.waz_analytics
      .prepare("INSERT OR REPLACE INTO bundle_cache (cache_key, payload, updated_at) VALUES (?, ?, ?)")
      .bind(cacheKey, JSON.stringify(result), Date.now())
      .run();
  } catch {}
  return result;
}

async function fetchSpcDay1Cached(env) {
  const spcKey = "spc:v7:day1";
  try {
    const row = await env.waz_analytics
      .prepare("SELECT payload, updated_at FROM bundle_cache WHERE cache_key = ?")
      .bind(spcKey)
      .first();
    if (row?.payload && Date.now() - Number(row.updated_at || 0) < 20 * 60 * 1000) {
      return JSON.parse(row.payload);
    }
  } catch {}

  const spc = await fetchJsonWithTimeout(
    "https://www.spc.noaa.gov/products/outlook/day1otlk_cat.nolyr.geojson",
    {},
    2600
  );
  const safeSpc = spc && Array.isArray(spc.features) ? spc : { type: "FeatureCollection", features: [] };
  try {
    await env.waz_analytics
      .prepare("INSERT OR REPLACE INTO bundle_cache (cache_key, payload, updated_at) VALUES (?, ?, ?)")
      .bind(spcKey, JSON.stringify(safeSpc), Date.now())
      .run();
  } catch {}
  return safeSpc;
}

async function buildBundleJson(env, rLat, rLon) {
  const meta = await resolveStationAndWfo(env, rLat, rLon);
  const stateCode = meta.state || "WI";

  const omUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${rLat}&longitude=${rLon}` +
    `&current=temperature_2m,apparent_temperature,relative_humidity_2m,dew_point_2m,precipitation,rain,snowfall,weather_code,cloud_cover,pressure_msl,wind_speed_10m,wind_direction_10m,wind_gusts_10m` +
    `&minutely_15=precipitation,rain,snowfall,temperature_2m,dew_point_2m,wind_gusts_10m` +
    `&forecast_minutely_15=12` +
    `&hourly=temperature_2m,apparent_temperature,relative_humidity_2m,dew_point_2m,precipitation_probability,precipitation,snowfall,weather_code,pressure_msl,cloud_cover,wind_speed_10m,wind_direction_10m,wind_gusts_10m,uv_index` +
    `&daily=weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset,uv_index_max,precipitation_sum,snowfall_sum,precipitation_probability_max,wind_gusts_10m_max` +
    `&forecast_days=7&timezone=auto&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch`;

  const aqiUrl = `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${rLat}&longitude=${rLon}&current=us_aqi,pm2_5`;
  const nwsUrl = `https://api.weather.gov/alerts/active?point=${rLat},${rLon}`;
  const sbwUrl = `https://mesonet.agron.iastate.edu/geojson/sbw.geojson?states=${stateCode}`;
  const lsrUrl = `https://mesonet.agron.iastate.edu/geojson/lsr.geojson?states=${stateCode}`;

  const [
    omRes,
    aqiRes,
    hydroRes,
    nwsRes,
    sbwRes,
    lsrRes,
    fddRow,
    liveStation,
    ensemble,
    forecaster,
    spcGeoJson,
  ] = await Promise.all([
    fetchJsonWithTimeout(omUrl),
    fetchJsonWithTimeout(aqiUrl),
    fetchHydrologyFast(),
    fetchJsonWithTimeout(nwsUrl, { headers: NWS_HEADERS }),
    fetchJsonWithTimeout(sbwUrl),
    fetchJsonWithTimeout(lsrUrl),
    env.waz_analytics.prepare("SELECT obs_date, cumulative_fdd, fdd_delta FROM daily_fdd ORDER BY obs_date DESC LIMIT 1").first().catch(() => null),
    fetchLiveAsos(meta),
    fetchModelEnsemble(rLat, rLon),
    getForecasterTake(env, meta.wfo),
    fetchSpcDay1Cached(env),
  ]);

  const alerts = (nwsRes?.features || []).map((f) => ({
    id: f.properties?.id || f.id || "",
    event: f.properties?.event || "Weather Advisory",
    severity: f.properties?.severity || "Moderate",
    headline: f.properties?.headline || "",
    description: (f.properties?.description || "").slice(0, 600),
    expires: f.properties?.expires || null,
  }));

  const lsrFeatures = (lsrRes?.features || []).slice(0, 40).map((f) => ({
    type: "Feature",
    geometry: f.geometry,
    properties: {
      type: f.properties?.typetext || f.properties?.type || "Report",
      magnitude: f.properties?.magnitude ?? "",
      unit: f.properties?.unit || "",
      city: f.properties?.city || "",
      county: f.properties?.county || "",
      valid: f.properties?.valid || "",
      remark: (f.properties?.remark || "").slice(0, 180),
    },
  }));

  return JSON.stringify({
    generatedAt: new Date().toISOString(),
    lat: rLat,
    lon: rLon,
    weather: omRes,
    liveStation,
    ensemble,
    forecaster,
    airQuality: {
      usAqi: aqiRes?.current?.us_aqi ?? null,
      pm25: aqiRes?.current?.pm2_5 ?? null,
    },
    usgs: hydroRes,
    fdd: fddRow
      ? { obsDate: fddRow.obs_date, cumulativeFdd: fddRow.cumulative_fdd, lastDelta: fddRow.fdd_delta }
      : { obsDate: null, cumulativeFdd: 0, lastDelta: 0 },
    alerts,
    sbwGeoJson: sbwRes || { type: "FeatureCollection", features: [] },
    lsrGeoJson: { type: "FeatureCollection", features: lsrFeatures },
    spcGeoJson: spcGeoJson || { type: "FeatureCollection", features: [] },
  });
}

function makeBundleResponse(payloadJson, cacheStatus) {
  return new Response(payloadJson, {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=180, stale-while-revalidate=300",
      "X-Waz-Cache": cacheStatus,
      ...SECURITY_HEADERS,
    },
  });
}

async function persistBundleSnapshot(env, cache, cacheKey, d1Key, payloadJson) {
  const nowMs = Date.now();
  await Promise.allSettled([
    env.waz_analytics
      .prepare("INSERT OR REPLACE INTO bundle_cache (cache_key, payload, updated_at) VALUES (?, ?, ?)")
      .bind(d1Key, payloadJson, nowMs)
      .run(),
    cache ? cache.put(cacheKey, makeBundleResponse(payloadJson, "EDGE-HIT")) : Promise.resolve(),
  ]);
}

async function warmDefaultBundle(env) {
  const rLat = Number(DEFAULT_LAT.toFixed(2));
  const rLon = Number(DEFAULT_LON.toFixed(2));
  const d1Key = `${BUNDLE_SCHEMA_VER}:${rLat},${rLon}`;
  const cacheKey = new Request(`https://wazweather-cache.internal/api/bundle/${BUNDLE_SCHEMA_VER}?lat=${rLat}&lon=${rLon}`);
  const payloadJson = await buildBundleJson(env, rLat, rLon);
  await persistBundleSnapshot(env, caches.default, cacheKey, d1Key, payloadJson);
}

async function handleBundleRequest(request, env, ctx, lat, lon) {
  const rLat = Number(lat.toFixed(2));
  const rLon = Number(lon.toFixed(2));
  const d1Key = `${BUNDLE_SCHEMA_VER}:${rLat},${rLon}`;
  const cacheKey = new Request(`https://wazweather-cache.internal/api/bundle/${BUNDLE_SCHEMA_VER}?lat=${rLat}&lon=${rLon}`);
  const cache = caches.default;

  // Tier 1: Per-colo Cloudflare Edge Cache (~150ms)
  const cached = await cache.match(cacheKey);
  if (cached) {
    const hit = new Response(cached.body, cached);
    hit.headers.set("X-Waz-Cache", "EDGE-HIT");
    return hit;
  }

  // Tier 2: Global D1 Stale-While-Revalidate Cache (~170ms across all colos)
  const d1Row = await env.waz_analytics
    .prepare("SELECT payload, updated_at FROM bundle_cache WHERE cache_key = ?")
    .bind(d1Key)
    .first()
    .catch(() => null);

  if (d1Row && typeof d1Row.payload === "string") {
    const ageMs = Date.now() - Number(d1Row.updated_at || 0);
    if (ageMs < BUNDLE_FRESH_MS) {
      const resp = makeBundleResponse(d1Row.payload, "D1-HIT");
      ctx.waitUntil(cache.put(cacheKey, makeBundleResponse(d1Row.payload, "EDGE-HIT")));
      return resp;
    }
    if (ageMs < BUNDLE_STALE_MAX_MS) {
      ctx.waitUntil(
        buildBundleJson(env, rLat, rLon)
          .then((freshJson) => persistBundleSnapshot(env, cache, cacheKey, d1Key, freshJson))
          .catch(() => {})
      );
      return makeBundleResponse(d1Row.payload, "D1-STALE-REVALIDATING");
    }
  }

  // Tier 3: First-ever coordinate miss (timeout-bounded 4.5s max per upstream)
  const payloadJson = await buildBundleJson(env, rLat, rLon);
  ctx.waitUntil(persistBundleSnapshot(env, cache, cacheKey, d1Key, payloadJson));
  return makeBundleResponse(payloadJson, "MISS");
}

// ─── Admin API Router (/api/admin/*) ────────────────────────────────────────

async function handleAdminRoute(request, env, ctx, url, path) {
  const auth = await authenticateAdmin(request, env, ctx, url);
  if (!auth.ok) return auth.response;
  const actor = auth.actor;
  const nowIso = new Date().toISOString();
  const since24hIso = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const since7dIso = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();

  // GET /api/admin/overview
  if (path === "/api/admin/overview" && request.method === "GET") {
    const [
      countsRow,
      cronState,
      fddRows,
      analytics24hRow,
      topRegionsRows,
      eventBreakdownRows,
      recentNotifsRows,
      recentAuditRows,
    ] = await Promise.all([
      env.waz_analytics
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM users) AS users,
             (SELECT COUNT(*) FROM users WHERE role = 'admin' AND is_disabled = 0) AS active_admins,
             (SELECT COUNT(*) FROM users WHERE is_disabled = 1) AS disabled_users,
             (SELECT COUNT(*) FROM users WHERE locked_until IS NOT NULL AND locked_until > ?) AS locked_users,
             (SELECT COUNT(*) FROM sessions WHERE revoked_at IS NULL AND expires_at > ?) AS active_sessions,
             (SELECT COUNT(*) FROM saved_locations) AS saved_locations,
             (SELECT COUNT(*) FROM subscriptions) AS subscriptions,
             (SELECT COUNT(*) FROM notifications) AS notifications,
             (SELECT COUNT(*) FROM daily_fdd) AS daily_fdd,
             (SELECT COUNT(*) FROM analytics) AS analytics_total,
             (SELECT COUNT(*) FROM analytics WHERE timestamp >= ?) AS analytics_24h,
             (SELECT COUNT(*) FROM auth_audit_log WHERE timestamp >= ?) AS auth_events_24h,
             (SELECT COUNT(*) FROM auth_audit_log WHERE timestamp >= ? AND success = 0) AS auth_failures_24h`
        )
        .bind(nowIso, nowIso, since24hIso, since24hIso, since24hIso)
        .first(),
      readState(env),
      env.waz_analytics
        .prepare("SELECT obs_date, mean_temp_f, fdd_delta, cumulative_fdd, updated_at FROM daily_fdd ORDER BY obs_date DESC LIMIT 14")
        .all(),
      env.waz_analytics
        .prepare(
          `SELECT
             COUNT(*) AS loads,
             SUM(CASE WHEN pwa_installed = 1 THEN 1 ELSE 0 END) AS pwa_loads,
             COUNT(DISTINCT client_ip) AS unique_visitors,
             ROUND(AVG(latency_ms), 1) AS avg_latency_ms,
             ROUND(AVG(web_vitals_ttfb), 1) AS avg_ttfb_ms,
             ROUND(AVG(web_vitals_fcp), 1) AS avg_fcp_ms
           FROM analytics
           WHERE timestamp >= ?`
        )
        .bind(since24hIso)
        .first(),
      env.waz_analytics
        .prepare(
          `SELECT COALESCE(cf_city, 'Unknown') AS city, COALESCE(cf_region, '') AS region, COALESCE(cf_country, '') AS country, COUNT(*) AS hits
           FROM analytics
           WHERE timestamp >= ?
           GROUP BY cf_city, cf_region, cf_country
           ORDER BY hits DESC
           LIMIT 10`
        )
        .bind(since7dIso)
        .all(),
      env.waz_analytics
        .prepare(
          `SELECT COALESCE(event_type, 'page_load') AS event_type, COUNT(*) AS hits
           FROM analytics
           WHERE timestamp >= ?
           GROUP BY event_type
           ORDER BY hits DESC
           LIMIT 10`
        )
        .bind(since7dIso)
        .all(),
      env.waz_analytics
        .prepare("SELECT id, title, message, link, timestamp FROM notifications ORDER BY id DESC LIMIT 25")
        .all(),
      env.waz_analytics
        .prepare(
          `SELECT id, timestamp, event_type, actor_email, actor_type, target_email, ip_hash, success, detail
           FROM auth_audit_log
           ORDER BY id DESC
           LIMIT 40`
        )
        .all(),
    ]);

    const todayDate = nowIso.slice(0, 10);
    return jsonResponse(
      {
        actor: { type: actor.actorType, email: actor.actorEmail },
        runtime: {
          workerVersion: WORKER_VERSION,
          timestamp: nowIso,
          secretsConfigured: {
            sessionSecret: hasSecret(env, "SESSION_SECRET"),
            adminSecret: hasSecret(env, "ADMIN_SECRET"),
            cronSecret: hasSecret(env, "CRON_SECRET"),
            ipSalt: hasSecret(env, "IP_SALT"),
            vapidPublic: hasSecret(env, "VAPID_PUBLIC_KEY"),
            vapidPrivate: hasSecret(env, "VAPID_PRIVATE_KEY"),
            wis511ApiKey: hasSecret(env, "WIS511_API_KEY"),
          },
        },
        counts: {
          users: countsRow?.users || 0,
          activeAdmins: countsRow?.active_admins || 0,
          disabledUsers: countsRow?.disabled_users || 0,
          lockedUsers: countsRow?.locked_users || 0,
          activeSessions: countsRow?.active_sessions || 0,
          savedLocations: countsRow?.saved_locations || 0,
          subscriptions: countsRow?.subscriptions || 0,
          notifications: countsRow?.notifications || 0,
          dailyFdd: countsRow?.daily_fdd || 0,
          analyticsTotal: countsRow?.analytics_total || 0,
          analytics24h: countsRow?.analytics_24h || 0,
          authEvents24h: countsRow?.auth_events_24h || 0,
          authFailures24h: countsRow?.auth_failures_24h || 0,
        },
        cronState: {
          lastRunAt: cronState.last_run_at || null,
          lastRunStatus: cronState.last_run_status || null,
          lastRunMs: cronState.last_run_ms ?? null,
          lastFddDate: cronState.last_fdd_date || null,
          dailyForecastSentDate: cronState.daily_forecast_sent_date || null,
          lastHighWindDate: cronState.last_high_wind_date || null,
          lastHighRiverDate: cronState.last_high_river_date || null,
          aiBudgetDate: cronState.ai_budget_date || todayDate,
          aiCallsToday: cronState.ai_budget_date === todayDate ? (cronState.ai_calls_today || 0) : 0,
          maxDailyAiCalls: MAX_DAILY_AI_CALLS,
          trackedNwsAlertIds: cronState.sent_nws_ids ? Object.keys(cronState.sent_nws_ids).length : 0,
        },
        fddRecent: fddRows?.results || [],
        analyticsSummary: {
          loads24h: analytics24hRow?.loads || 0,
          pwaLoads24h: analytics24hRow?.pwa_loads || 0,
          uniqueVisitors24h: analytics24hRow?.unique_visitors || 0,
          avgLatencyMs: analytics24hRow?.avg_latency_ms ?? null,
          avgTtfbMs: analytics24hRow?.avg_ttfb_ms ?? null,
          avgFcpMs: analytics24hRow?.avg_fcp_ms ?? null,
          topRegions7d: topRegionsRows?.results || [],
          events7d: eventBreakdownRows?.results || [],
        },
        recentNotifications: recentNotifsRows?.results || [],
        recentAuditLog: recentAuditRows?.results || [],
      },
      200,
      {},
      true
    );
  }

  // GET /api/admin/users
  if (path === "/api/admin/users" && request.method === "GET") {
    const q = (url.searchParams.get("q") || "").trim().toLowerCase();
    let stmt;
    if (q) {
      const like = `%${q}%`;
      stmt = env.waz_analytics
        .prepare(
          `SELECT
             u.id, u.email, u.display_name, u.role, u.is_disabled, u.failed_login_attempts,
             u.locked_until, u.last_login_at, u.created_at, u.password_updated_at,
             u.gps_auto_mode, u.temp_units, u.default_radar_layer,
             (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.revoked_at IS NULL AND s.expires_at > ?) AS active_sessions,
             (SELECT COUNT(*) FROM saved_locations l WHERE l.user_id = u.id) AS saved_locations_count
           FROM users u
           WHERE LOWER(u.email) LIKE ? OR LOWER(u.display_name) LIKE ?
           ORDER BY u.created_at DESC`
        )
        .bind(nowIso, like, like);
    } else {
      stmt = env.waz_analytics
        .prepare(
          `SELECT
             u.id, u.email, u.display_name, u.role, u.is_disabled, u.failed_login_attempts,
             u.locked_until, u.last_login_at, u.created_at, u.password_updated_at,
             u.gps_auto_mode, u.temp_units, u.default_radar_layer,
             (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.revoked_at IS NULL AND s.expires_at > ?) AS active_sessions,
             (SELECT COUNT(*) FROM saved_locations l WHERE l.user_id = u.id) AS saved_locations_count
           FROM users u
           ORDER BY u.created_at DESC`
        )
        .bind(nowIso);
    }
    const { results } = await stmt.all();
    const users = (results || []).map((r) => ({
      id: r.id,
      email: r.email,
      displayName: r.display_name,
      role: r.role || "user",
      isDisabled: r.is_disabled === 1,
      failedLoginAttempts: r.failed_login_attempts || 0,
      lockedUntil: r.locked_until || null,
      lastLoginAt: r.last_login_at || null,
      createdAt: r.created_at,
      passwordUpdatedAt: r.password_updated_at || null,
      activeSessions: r.active_sessions || 0,
      savedLocationsCount: r.saved_locations_count || 0,
    }));
    return jsonResponse({ users }, 200, {}, true);
  }

  // POST /api/admin/users (Admin-provisioned user or admin bootstrap)
  if (path === "/api/admin/users" && request.method === "POST") {
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    const email = (body.email || "").trim().toLowerCase();
    const displayName = (body.displayName || "").trim().slice(0, 60);
    const password = body.password || "";
    const role = body.role === "admin" ? "admin" : "user";

    if (!isValidEmail(email) || displayName.length < 1) {
      return jsonResponse({ error: "Valid email and displayName are required." }, 400, {}, true);
    }
    const pwErr = validatePassword(password);
    if (pwErr) return jsonResponse({ error: pwErr }, 400, {}, true);

    const existing = await env.waz_analytics.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
    if (existing) return jsonResponse({ error: "An account with this email already exists." }, 409, {}, true);

    const userId = crypto.randomUUID();
    const pwHash = await hashPassword(password);
    await env.waz_analytics
      .prepare(
        `INSERT INTO users (id, email, display_name, password_hash, role, is_disabled, failed_login_attempts, gps_auto_mode, temp_units, default_radar_layer, created_at, password_updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 0, 0, 'F', 'radar', ?, ?)`
      )
      .bind(userId, email, displayName, pwHash, role, nowIso, nowIso)
      .run();

    await env.waz_analytics
      .prepare("INSERT INTO saved_locations (id, user_id, label, city_name, zip_code, lat, lon, is_default, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)")
      .bind(crypto.randomUUID(), userId, "Lake Wazeecha", "Wisconsin Rapids, WI", "54494", DEFAULT_LAT, DEFAULT_LON, nowIso)
      .run();

    await logAudit(env, {
      eventType: "admin_user_create",
      ...actor,
      targetUserId: userId,
      targetEmail: email,
      detail: `Created account with role=${role}`,
    });

    return jsonResponse({ ok: true, id: userId, email, displayName, role }, 201, {}, true);
  }

  // GET /api/admin/sessions
  if (path === "/api/admin/sessions" && request.method === "GET") {
    const { results } = await env.waz_analytics
      .prepare(
        `SELECT s.id, s.user_id, u.email, u.display_name, u.role, s.user_agent, s.ip_hash, s.cf_city, s.cf_region, s.created_at, s.last_seen_at, s.expires_at
         FROM sessions s
         INNER JOIN users u ON u.id = s.user_id
         WHERE s.revoked_at IS NULL AND s.expires_at > ?
         ORDER BY s.last_seen_at DESC
         LIMIT 100`
      )
      .bind(nowIso)
      .all();
    const sessions = (results || []).map((s) => ({
      id: s.id,
      userId: s.user_id,
      email: s.email,
      displayName: s.display_name,
      role: s.role || "user",
      userAgent: s.user_agent || "",
      ipHash: s.ip_hash ? s.ip_hash.slice(0, 10) : "",
      city: s.cf_city || "",
      region: s.cf_region || "",
      createdAt: s.created_at,
      lastSeenAt: s.last_seen_at,
      expiresAt: s.expires_at,
      isCurrent: actor.sessionId ? s.id === actor.sessionId : false,
    }));
    return jsonResponse({ sessions }, 200, {}, true);
  }

  // DELETE /api/admin/sessions/:sid
  if (path.startsWith("/api/admin/sessions/") && request.method === "DELETE") {
    const sid = path.slice("/api/admin/sessions/".length).trim();
    if (!sid) return jsonResponse({ error: "Missing session ID." }, 400, {}, true);
    const target = await env.waz_analytics
      .prepare("SELECT s.id, s.user_id, u.email FROM sessions s LEFT JOIN users u ON u.id = s.user_id WHERE s.id = ?")
      .bind(sid)
      .first();
    if (!target) return jsonResponse({ error: "Session not found." }, 404, {}, true);

    await env.waz_analytics.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(nowIso, sid).run();
    await logAudit(env, {
      eventType: "admin_session_revoked",
      ...actor,
      targetUserId: target.user_id,
      targetEmail: target.email,
      detail: `Revoked session ${sid.slice(0, 8)}`,
    });
    return jsonResponse({ ok: true, revokedSessionId: sid }, 200, {}, true);
  }

  // User-specific admin routes: /api/admin/users/:id[/action]
  if (path.startsWith("/api/admin/users/")) {
    const tail = path.slice("/api/admin/users/".length);
    const parts = tail.split("/").filter(Boolean);
    const targetId = parts[0];
    const subAction = parts[1] || null;
    if (!targetId) return jsonResponse({ error: "Missing user ID." }, 400, {}, true);

    const target = await env.waz_analytics
      .prepare("SELECT id, email, display_name, role, is_disabled FROM users WHERE id = ?")
      .bind(targetId)
      .first();
    if (!target) return jsonResponse({ error: "User not found." }, 404, {}, true);

    // POST /api/admin/users/:id/revoke-sessions
    if (subAction === "revoke-sessions" && request.method === "POST") {
      const res = await env.waz_analytics
        .prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
        .bind(nowIso, target.id)
        .run();
      const revokedCount = res?.meta?.changes || 0;
      await logAudit(env, {
        eventType: "admin_sessions_revoked",
        ...actor,
        targetUserId: target.id,
        targetEmail: target.email,
        detail: `Revoked ${revokedCount} active session(s)`,
      });
      return jsonResponse({ ok: true, revokedCount }, 200, {}, true);
    }

    // POST /api/admin/users/:id/reset-password
    if (subAction === "reset-password" && request.method === "POST") {
      const parsed = await readJsonBody(request);
      if (!parsed.ok) return parsed.response;
      const newPassword = parsed.data.newPassword || "";
      const pwErr = validatePassword(newPassword);
      if (pwErr) return jsonResponse({ error: pwErr }, 400, {}, true);

      const newHash = await hashPassword(newPassword);
      await env.waz_analytics
        .prepare("UPDATE users SET password_hash = ?, password_updated_at = ?, failed_login_attempts = 0, locked_until = NULL WHERE id = ?")
        .bind(newHash, nowIso, target.id)
        .run();
      const rev = await env.waz_analytics
        .prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
        .bind(nowIso, target.id)
        .run();

      await logAudit(env, {
        eventType: "admin_password_reset",
        ...actor,
        targetUserId: target.id,
        targetEmail: target.email,
        detail: `Reset password, cleared lockout, revoked ${rev?.meta?.changes || 0} session(s)`,
      });
      return jsonResponse({ ok: true, revokedSessions: rev?.meta?.changes || 0 }, 200, {}, true);
    }

    // PATCH /api/admin/users/:id
    if (!subAction && request.method === "PATCH") {
      const parsed = await readJsonBody(request);
      if (!parsed.ok) return parsed.response;
      const body = parsed.data;

      const nextRole = body.role === "admin" || body.role === "user" ? body.role : target.role;
      const nextDisabled = typeof body.isDisabled === "boolean" ? (body.isDisabled ? 1 : 0) : target.is_disabled;
      const nextName = typeof body.displayName === "string" && body.displayName.trim() ? body.displayName.trim().slice(0, 60) : target.display_name;
      const unlock = body.unlock === true;

      // Guard against disabling or demoting the last active admin
      const losesAdmin = target.role === "admin" && target.is_disabled === 0 && (nextRole !== "admin" || nextDisabled === 1);
      if (losesAdmin) {
        const otherAdmins = await env.waz_analytics
          .prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND is_disabled = 0 AND id != ?")
          .bind(target.id)
          .first();
        if ((otherAdmins?.cnt || 0) === 0 && actor.actorType !== "admin_bearer") {
          return jsonResponse({ error: "Cannot demote or disable the last active admin account." }, 400, {}, true);
        }
      }

      if (unlock) {
        await env.waz_analytics
          .prepare("UPDATE users SET role = ?, is_disabled = ?, display_name = ?, failed_login_attempts = 0, locked_until = NULL WHERE id = ?")
          .bind(nextRole, nextDisabled, nextName, target.id)
          .run();
      } else {
        await env.waz_analytics
          .prepare("UPDATE users SET role = ?, is_disabled = ?, display_name = ? WHERE id = ?")
          .bind(nextRole, nextDisabled, nextName, target.id)
          .run();
      }

      let revokedOnDisable = 0;
      if (nextDisabled === 1) {
        const rev = await env.waz_analytics
          .prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
          .bind(nowIso, target.id)
          .run();
        revokedOnDisable = rev?.meta?.changes || 0;
      }

      const changes = [];
      if (nextRole !== target.role) changes.push(`role:${target.role}->${nextRole}`);
      if (nextDisabled !== target.is_disabled) changes.push(`disabled:${nextDisabled === 1}`);
      if (nextName !== target.display_name) changes.push("name_updated");
      if (unlock) changes.push("unlocked");
      if (revokedOnDisable > 0) changes.push(`revoked:${revokedOnDisable}`);

      await logAudit(env, {
        eventType: "admin_user_update",
        ...actor,
        targetUserId: target.id,
        targetEmail: target.email,
        detail: changes.join(", ") || "no_change",
      });

      return jsonResponse({ ok: true, id: target.id, role: nextRole, isDisabled: nextDisabled === 1, revokedSessions: revokedOnDisable }, 200, {}, true);
    }

    // DELETE /api/admin/users/:id
    if (!subAction && request.method === "DELETE") {
      if (actor.actorUserId && actor.actorUserId === target.id) {
        return jsonResponse({ error: "Cannot delete your own active admin account." }, 400, {}, true);
      }
      if (target.role === "admin" && target.is_disabled === 0) {
        const otherAdmins = await env.waz_analytics
          .prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND is_disabled = 0 AND id != ?")
          .bind(target.id)
          .first();
        if ((otherAdmins?.cnt || 0) === 0 && actor.actorType !== "admin_bearer") {
          return jsonResponse({ error: "Cannot delete the last active admin account." }, 400, {}, true);
        }
      }

      await env.waz_analytics.batch([
        env.waz_analytics.prepare("DELETE FROM sessions WHERE user_id = ?").bind(target.id),
        env.waz_analytics.prepare("DELETE FROM saved_locations WHERE user_id = ?").bind(target.id),
        env.waz_analytics.prepare("DELETE FROM users WHERE id = ?").bind(target.id),
      ]);

      await logAudit(env, {
        eventType: "admin_user_delete",
        ...actor,
        targetUserId: target.id,
        targetEmail: target.email,
        detail: `Deleted user (${target.role}) and cascaded sessions/locations`,
      });
      return jsonResponse({ ok: true, deletedId: target.id }, 200, {}, true);
    }
  }

  // GET /api/admin/subscriptions (Redacted — zero raw push crypto keys)
  if (path === "/api/admin/subscriptions" && request.method === "GET") {
    const { results } = await env.waz_analytics
      .prepare("SELECT endpoint, preferences_weather, preferences_river, preferences_aqi, created_at FROM subscriptions ORDER BY created_at DESC LIMIT 100")
      .all();
    const subscriptions = await Promise.all(
      (results || []).map(async (r) => {
        let host = "unknown";
        try {
          host = new URL(r.endpoint).host;
        } catch {}
        const epHash = (await sha256Hex(r.endpoint)).slice(0, 12);
        return {
          endpointHash: epHash,
          providerHost: host,
          weather: r.preferences_weather === 1,
          river: r.preferences_river === 1,
          aqi: r.preferences_aqi === 1,
          createdAt: r.created_at,
        };
      })
    );
    return jsonResponse({ subscriptions }, 200, {}, true);
  }

  // POST /api/admin/push (Manual Broadcast Push)
  if (path === "/api/admin/push" && request.method === "POST") {
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const title = truncate(parsed.data.title || "", 80);
    const message = truncate(parsed.data.message || parsed.data.body || "", 320);
    const channel = parsed.data.channel || "all";
    const rawLink = truncate(parsed.data.link || "/", 200) || "/";
    const link = rawLink.startsWith("/") && !rawLink.startsWith("//") ? rawLink : "/";

    if (!title || !message) {
      return jsonResponse({ error: "Both title and message are required." }, 400, {}, true);
    }

    const prefCol =
      channel === "weather" ? "preferences_weather" :
      channel === "river" ? "preferences_river" :
      channel === "aqi" ? "preferences_aqi" : null;

    const result = await pushToAll(env, title, message, prefCol, link);
    await logAudit(env, {
      eventType: "admin_push_broadcast",
      ...actor,
      detail: `channel=${channel} sent=${result.sent}/${result.totalTargeted} pruned=${result.prunedGone} title="${title}"`,
    });
    return jsonResponse({ ok: true, channel, ...result }, 200, {}, true);
  }

  // POST /api/admin/cron/run (Manual Cron + Dry-Run Diagnostics)
  if (path === "/api/admin/cron/run" && request.method === "POST") {
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const dryRun = Boolean(parsed.data.dryRun);
    const report = await runChecks(env, { dryRun });
    await logAudit(env, {
      eventType: "admin_cron_run",
      ...actor,
      success: report.ok,
      detail: `dryRun=${dryRun} durationMs=${report.durationMs} decisions=${report.decisions.length}`,
    });
    return jsonResponse(report, report.ok ? 200 : 500, {}, true);
  }

  // POST /api/admin/prune (D1 Stale-Data Pruning)
  if (path === "/api/admin/prune" && request.method === "POST") {
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    const dryRun = Boolean(body.dryRun);
    const analyticsDays = Math.min(365, Math.max(1, parseInt(body.analyticsDays ?? 30, 10) || 30));
    const notificationDays = Math.min(365, Math.max(1, parseInt(body.notificationDays ?? 30, 10) || 30));
    const auditDays = Math.min(365, Math.max(7, parseInt(body.auditDays ?? 90, 10) || 90));

    const nowMs = Date.now();
    const analyticsCutoffIso = new Date(nowMs - analyticsDays * 24 * 3600 * 1000).toISOString();
    const notifCutoffMs = nowMs - notificationDays * 24 * 3600 * 1000;
    const auditCutoffIso = new Date(nowMs - auditDays * 24 * 3600 * 1000).toISOString();
    const sessionCutoffIso = new Date(nowMs - 7 * 24 * 3600 * 1000).toISOString();
    const rlCutoffMs = nowMs - 24 * 3600 * 1000;
    const bundleCutoffMs = nowMs - 24 * 3600 * 1000;
    const metaCutoffMs = nowMs - 30 * 24 * 3600 * 1000;
    const vPrefix = `${BUNDLE_SCHEMA_VER}:%`;
    const afdPrefix = `afd:${BUNDLE_SCHEMA_VER}:%`;
    const spcPrefix = `spc:${BUNDLE_SCHEMA_VER}:%`;

    if (dryRun) {
      const counts = await env.waz_analytics
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM analytics WHERE timestamp < ?) AS analytics,
             (SELECT COUNT(*) FROM notifications WHERE timestamp < ?) AS notifications,
             (SELECT COUNT(*) FROM auth_audit_log WHERE timestamp < ?) AS audit_log,
             (SELECT COUNT(*) FROM sessions WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?) AS sessions,
             (SELECT COUNT(*) FROM rate_limits WHERE window_start < ? AND blocked_until < ?) AS rate_limits,
             (SELECT COUNT(*) FROM bundle_cache
              WHERE (cache_key LIKE ? AND updated_at < ?)
                 OR (cache_key LIKE 'meta:%' AND updated_at < ?)
                 OR (cache_key NOT LIKE ? AND cache_key NOT LIKE 'meta:%' AND cache_key NOT LIKE ? AND cache_key NOT LIKE ?)) AS bundle_cache`
        )
        .bind(analyticsCutoffIso, notifCutoffMs, auditCutoffIso, sessionCutoffIso, sessionCutoffIso, rlCutoffMs, nowMs, vPrefix, bundleCutoffMs, metaCutoffMs, vPrefix, afdPrefix, spcPrefix)
        .first();
      return jsonResponse({ ok: true, dryRun: true, wouldDelete: counts, retentionDays: { analyticsDays, notificationDays, auditDays } }, 200, {}, true);
    }

    const [rAnalytics, rNotifs, rAudit, rSessions, rRl, rCache] = await Promise.all([
      env.waz_analytics.prepare("DELETE FROM analytics WHERE timestamp < ?").bind(analyticsCutoffIso).run(),
      env.waz_analytics.prepare("DELETE FROM notifications WHERE timestamp < ?").bind(notifCutoffMs).run(),
      env.waz_analytics.prepare("DELETE FROM auth_audit_log WHERE timestamp < ?").bind(auditCutoffIso).run(),
      env.waz_analytics.prepare("DELETE FROM sessions WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?").bind(sessionCutoffIso, sessionCutoffIso).run(),
      env.waz_analytics.prepare("DELETE FROM rate_limits WHERE window_start < ? AND blocked_until < ?").bind(rlCutoffMs, nowMs).run(),
      env.waz_analytics
        .prepare(
          `DELETE FROM bundle_cache
           WHERE (cache_key LIKE ? AND updated_at < ?)
              OR (cache_key LIKE 'meta:%' AND updated_at < ?)
              OR (cache_key NOT LIKE ? AND cache_key NOT LIKE 'meta:%' AND cache_key NOT LIKE ? AND cache_key NOT LIKE ?)`
        )
        .bind(vPrefix, bundleCutoffMs, metaCutoffMs, vPrefix, afdPrefix, spcPrefix)
        .run(),
    ]);

    const deleted = {
      analytics: rAnalytics?.meta?.changes || 0,
      notifications: rNotifs?.meta?.changes || 0,
      auditLog: rAudit?.meta?.changes || 0,
      sessions: rSessions?.meta?.changes || 0,
      rateLimits: rRl?.meta?.changes || 0,
      bundleCache: rCache?.meta?.changes || 0,
    };

    await logAudit(env, {
      eventType: "admin_prune",
      ...actor,
      detail: `Deleted analytics=${deleted.analytics} notifs=${deleted.notifications} audit=${deleted.auditLog} sessions=${deleted.sessions} rl=${deleted.rateLimits} cache=${deleted.bundleCache}`,
    });
    return jsonResponse({ ok: true, dryRun: false, deleted, retentionDays: { analyticsDays, notificationDays, auditDays } }, 200, {}, true);
  }

  // GET /api/admin/audit
  if (path === "/api/admin/audit" && request.method === "GET") {
    const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get("limit") || "60", 10) || 60));
    const eventFilter = (url.searchParams.get("event") || "").trim();
    const stmt = eventFilter
      ? env.waz_analytics
          .prepare("SELECT id, timestamp, event_type, actor_email, actor_type, target_email, ip_hash, user_agent, success, detail FROM auth_audit_log WHERE event_type = ? ORDER BY id DESC LIMIT ?")
          .bind(eventFilter, limit)
      : env.waz_analytics
          .prepare("SELECT id, timestamp, event_type, actor_email, actor_type, target_email, ip_hash, user_agent, success, detail FROM auth_audit_log ORDER BY id DESC LIMIT ?")
          .bind(limit);
    const { results } = await stmt.all();
    return jsonResponse({ events: results || [] }, 200, {}, true);
  }

  // GET /api/admin/spotter (List active live spotter pins + connected WS count)
  if (path === "/api/admin/spotter" && request.method === "GET") {
    const stub = getSpotterStub(env);
    if (!stub) return jsonResponse({ reports: [], connectedClients: 0 }, 200, {}, true);
    const resp = await stub.fetch("https://spotter.internal/reports");
    const data = await resp.json().catch(() => ({ reports: [], connectedClients: 0 }));
    return jsonResponse(data, 200, {}, true);
  }

  // DELETE /api/admin/spotter/:id (Remove single spotter pin)
  if (path.startsWith("/api/admin/spotter/") && request.method === "DELETE") {
    const id = decodeURIComponent(path.slice("/api/admin/spotter/".length)).trim();
    if (!id) return jsonResponse({ error: "Report ID required." }, 400, {}, true);
    const stub = getSpotterStub(env);
    if (!stub) return jsonResponse({ error: "SpotterDO not bound." }, 503, {}, true);
    const resp = await stub.fetch("https://spotter.internal/admin/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    const data = await resp.json().catch(() => ({ ok: false }));
    await logAudit(env, {
      eventType: "admin_spotter_delete",
      ...actor,
      detail: `Removed spotter pin ${id}`,
    });
    return jsonResponse(data, resp.status, {}, true);
  }

  // POST /api/admin/spotter/clear (Clear all active spotter pins)
  if (path === "/api/admin/spotter/clear" && request.method === "POST") {
    const stub = getSpotterStub(env);
    if (!stub) return jsonResponse({ error: "SpotterDO not bound." }, 503, {}, true);
    const resp = await stub.fetch("https://spotter.internal/admin/clear", { method: "POST" });
    const data = await resp.json().catch(() => ({ ok: false }));
    await logAudit(env, {
      eventType: "admin_spotter_clear",
      ...actor,
      detail: `Cleared ${data?.clearedCount ?? 0} active spotter pin(s)`,
    });
    return jsonResponse(data, resp.status, {}, true);
  }

  return jsonResponse({ error: "Unknown admin endpoint." }, 404, {}, true);
}

// ─── v7.1 SpotterDO (Hibernating SQLite Durable Object, $0 Idle) ────────────

const SPOTTER_CATEGORIES = {
  police: { label: "Speed Trap", emoji: "🚔", ttlMs: 30 * 60 * 1000 },
  ice: { label: "Black Ice / Slick", emoji: "🧊", ttlMs: 2 * 60 * 60 * 1000 },
  road: { label: "Road Closed / Plow", emoji: "🚧", ttlMs: 2 * 60 * 60 * 1000 },
  hazard: { label: "Hazard / Crash", emoji: "🦌", ttlMs: 45 * 60 * 1000 },
  tree: { label: "Tree Down", emoji: "🌳", ttlMs: 4 * 60 * 60 * 1000 },
  power: { label: "Power Out", emoji: "⚡", ttlMs: 6 * 60 * 60 * 1000 },
  flood: { label: "Flooding", emoji: "🌊", ttlMs: 4 * 60 * 60 * 1000 },
};

const SPOTTER_MERGE_MILES = 0.3;
const SPOTTER_STILL_EXTEND_MS = 15 * 60 * 1000;
const SPOTTER_RL_WINDOW_MS = 15 * 60 * 1000;
const SPOTTER_RL_MAX = 3;
const SPOTTER_VOTE_RL_MAX = 30;
const SPOTTER_MIN_LAT = 42.4;
const SPOTTER_MAX_LAT = 47.1;
const SPOTTER_MIN_LON = -92.9;
const SPOTTER_MAX_LON = -86.2;

function headingDegToLabel(deg) {
  if (!Number.isFinite(deg) || deg < 0 || deg > 360) return null;
  const dirs = ["North", "NE", "East", "SE", "South", "SW", "West", "NW"];
  const idx = Math.round((((deg % 360) + 360) % 360) / 45) % 8;
  return `Heading ${dirs[idx]}`;
}

function getSpotterStub(env) {
  if (!env?.SPOTTER_DO) return null;
  const id = env.SPOTTER_DO.idFromName("wood-county-wi-v1");
  return env.SPOTTER_DO.get(id);
}

export class SpotterDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this._schemaReady = false;
  }

  ensureSchema() {
    if (this._schemaReady) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS spotter_reports (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        lat REAL NOT NULL,
        lon REAL NOT NULL,
        heading_deg REAL,
        heading_label TEXT,
        note TEXT,
        confirmations INTEGER NOT NULL DEFAULT 1,
        gone_votes INTEGER NOT NULL DEFAULT 0,
        reporter_hash TEXT NOT NULL,
        voter_hashes TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_spotter_expires ON spotter_reports(expires_at);
      CREATE TABLE IF NOT EXISTS spotter_rate_limits (
        ip_hash TEXT NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_spotter_rl ON spotter_rate_limits(ip_hash, ts);
    `);
    this._schemaReady = true;
  }

  pruneExpired(now) {
    const expired = this.ctx.storage.sql
      .exec("SELECT id FROM spotter_reports WHERE expires_at <= ?", now)
      .toArray();
    if (expired.length > 0) {
      this.ctx.storage.sql.exec("DELETE FROM spotter_reports WHERE expires_at <= ?", now);
    }
    this.ctx.storage.sql.exec("DELETE FROM spotter_rate_limits WHERE ts < ?", now - SPOTTER_RL_WINDOW_MS);
    return expired.map((r) => r.id);
  }

  async scheduleNextAlarm() {
    try {
      const next = this.ctx.storage.sql
        .exec("SELECT MIN(expires_at) AS next_exp FROM spotter_reports")
        .toArray();
      const nextExp = Number(next[0]?.next_exp || 0);
      if (nextExp > 0) {
        await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, nextExp));
      } else {
        await this.ctx.storage.deleteAlarm();
      }
    } catch {}
  }

  async alarm() {
    this.ensureSchema();
    const now = Date.now();
    const removedIds = this.pruneExpired(now);
    for (const id of removedIds) {
      this.broadcast({ type: "report_remove", id, serverTime: now });
    }
    await this.scheduleNextAlarm();
  }

  formatRow(r) {
    const meta = SPOTTER_CATEGORIES[r.category] || { label: r.category, emoji: "⚠️", ttlMs: 60 * 60 * 1000 };
    return {
      id: r.id,
      category: r.category,
      label: meta.label,
      emoji: meta.emoji,
      lat: Number(r.lat),
      lon: Number(r.lon),
      headingDeg: r.heading_deg !== null && r.heading_deg !== undefined ? Number(r.heading_deg) : null,
      headingLabel: r.heading_label || null,
      note: r.note || null,
      confirmations: Number(r.confirmations || 1),
      goneVotes: Number(r.gone_votes || 0),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      expiresAt: Number(r.expires_at),
    };
  }

  listActive(now) {
    this.pruneExpired(now);
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT id, category, lat, lon, heading_deg, heading_label, note, confirmations, gone_votes, created_at, updated_at, expires_at
         FROM spotter_reports
         WHERE expires_at > ?
         ORDER BY updated_at DESC
         LIMIT 200`,
        now
      )
      .toArray();
    return rows.map((r) => this.formatRow(r));
  }

  broadcast(payload) {
    const msg = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(msg);
      } catch {
        try { ws.close(1011, "send failed"); } catch {}
      }
    }
  }

  webSocketMessage(ws, message) {
    try {
      const text = typeof message === "string" ? message : new TextDecoder().decode(message);
      if (text === "ping") {
        ws.send("pong");
        return;
      }
      const parsed = JSON.parse(text);
      if (parsed?.type === "sync" || parsed?.type === "ping") {
        this.ensureSchema();
        const now = Date.now();
        ws.send(JSON.stringify({ type: "snapshot", reports: this.listActive(now), serverTime: now }));
      }
    } catch {
      // ignore malformed client frame
    }
  }

  webSocketClose(ws) {
    try { ws.close(); } catch {}
  }

  webSocketError(ws) {
    try { ws.close(); } catch {}
  }

  async fetch(request) {
    this.ensureSchema();
    const url = new URL(request.url);
    const path = url.pathname;
    const now = Date.now();

    // WebSocket upgrade (Hibernating WebSockets API)
    if (path === "/ws") {
      if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      const reports = this.listActive(now);
      try {
        server.send(JSON.stringify({ type: "snapshot", reports, serverTime: now }));
      } catch {}
      return new Response(null, { status: 101, webSocket: client });
    }

    // List active reports
    if (path === "/reports" && request.method === "GET") {
      const reports = this.listActive(now);
      return jsonResponse({
        reports,
        connectedClients: this.ctx.getWebSockets().length,
        serverTime: now,
      });
    }

    // Create or proximity-merge (<= 0.3 mi) a spotter report
    if (path === "/report" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      if (!body) return jsonResponse({ error: "Malformed JSON" }, 400);

      const category = String(body.category || "").toLowerCase().trim();
      const meta = SPOTTER_CATEGORIES[category];
      if (!meta) return jsonResponse({ error: "Invalid report category." }, 400);

      const lat = Number(body.lat);
      const lon = Number(body.lon);
      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lon) ||
        lat < SPOTTER_MIN_LAT ||
        lat > SPOTTER_MAX_LAT ||
        lon < SPOTTER_MIN_LON ||
        lon > SPOTTER_MAX_LON
      ) {
        return jsonResponse({ error: "GPS coordinates must be within Wisconsin coverage area." }, 400);
      }

      const ipHash = String(body.ipHash || "anon").slice(0, 32);
      const rawHeading = body.headingDeg;
      const headingDeg =
        rawHeading !== null && rawHeading !== undefined && rawHeading !== "" && Number.isFinite(Number(rawHeading)) && Number(rawHeading) >= 0
          ? Number(rawHeading)
          : null;
      const headingLabel = headingDeg !== null ? headingDegToLabel(headingDeg) : null;
      const note = truncate(body.note || "", 120);

      this.pruneExpired(now);

      // Anti-spam hashed-IP rate limit: max 3 reports / 15 min
      const rlRows = this.ctx.storage.sql
        .exec("SELECT COUNT(*) AS cnt FROM spotter_rate_limits WHERE ip_hash = ? AND ts >= ?", ipHash, now - SPOTTER_RL_WINDOW_MS)
        .toArray();
      const recentCount = Number(rlRows[0]?.cnt || 0);
      if (recentCount >= SPOTTER_RL_MAX) {
        return jsonResponse({ error: "Rate limit: max 3 reports per 15 minutes." }, 429);
      }

      // Check proximity merge within 0.3 mi for same category
      const candidates = this.ctx.storage.sql
        .exec(
          `SELECT id, category, lat, lon, heading_deg, heading_label, note, confirmations, gone_votes, reporter_hash, voter_hashes, created_at, updated_at, expires_at
           FROM spotter_reports
           WHERE category = ? AND expires_at > ?`,
          category,
          now
        )
        .toArray();

      let nearest = null;
      let nearestDist = Infinity;
      for (const row of candidates) {
        const d = haversineMiles(lat, lon, Number(row.lat), Number(row.lon));
        if (d <= SPOTTER_MERGE_MILES && d < nearestDist) {
          nearest = row;
          nearestDist = d;
        }
      }

      this.ctx.storage.sql.exec("INSERT INTO spotter_rate_limits (ip_hash, ts) VALUES (?, ?)", ipHash, now);

      if (nearest) {
        const nextConf = Number(nearest.confirmations || 1) + 1;
        const nextExpires = Math.max(Number(nearest.expires_at), now + meta.ttlMs);
        const nextHeadingDeg = nearest.heading_deg ?? headingDeg;
        const nextHeadingLbl = nearest.heading_label || headingLabel;
        let voters = [];
        try { voters = JSON.parse(nearest.voter_hashes || "[]"); } catch { voters = []; }
        const mergeKey = `merge:${ipHash}`;
        const stillKey = `still:${ipHash}`;
        if (!voters.includes(mergeKey)) voters.push(mergeKey);
        if (!voters.includes(stillKey)) voters.push(stillKey);
        if (voters.length > 80) voters = voters.slice(-80);
        this.ctx.storage.sql.exec(
          `UPDATE spotter_reports
           SET confirmations = ?, updated_at = ?, expires_at = ?, heading_deg = ?, heading_label = ?, voter_hashes = ?
           WHERE id = ?`,
          nextConf,
          now,
          nextExpires,
          nextHeadingDeg,
          nextHeadingLbl,
          JSON.stringify(voters),
          nearest.id
        );
        const updated = this.formatRow({
          ...nearest,
          confirmations: nextConf,
          updated_at: now,
          expires_at: nextExpires,
          heading_deg: nextHeadingDeg,
          heading_label: nextHeadingLbl,
        });
        await this.scheduleNextAlarm();
        this.broadcast({ type: "report_upsert", report: updated, serverTime: now });
        return jsonResponse({ ok: true, merged: true, report: updated });
      }

      const id = crypto.randomUUID();
      const expiresAt = now + meta.ttlMs;
      const initialVoters = JSON.stringify([`still:${ipHash}`]);
      this.ctx.storage.sql.exec(
        `INSERT INTO spotter_reports
         (id, category, lat, lon, heading_deg, heading_label, note, confirmations, gone_votes, reporter_hash, voter_hashes, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?)`,
        id,
        category,
        lat,
        lon,
        headingDeg,
        headingLabel,
        note,
        ipHash,
        initialVoters,
        now,
        now,
        expiresAt
      );

      const created = this.formatRow({
        id,
        category,
        lat,
        lon,
        heading_deg: headingDeg,
        heading_label: headingLabel,
        note,
        confirmations: 1,
        gone_votes: 0,
        created_at: now,
        updated_at: now,
        expires_at: expiresAt,
      });
      await this.scheduleNextAlarm();
      this.broadcast({ type: "report_upsert", report: created, serverTime: now });
      return jsonResponse({ ok: true, merged: false, report: created }, 201);
    }

    // 1-tap vote: "still" (+15m TTL & confirm) or "gone" (clears after 2 votes)
    if (path === "/vote" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const id = String(body?.id || "").trim();
      const action = String(body?.action || "").toLowerCase().trim();
      const ipHash = String(body?.ipHash || "anon").slice(0, 32);
      if (!id || (action !== "still" && action !== "gone")) {
        return jsonResponse({ error: "Valid id and action ('still' | 'gone') required." }, 400);
      }

      this.pruneExpired(now);
      const voteRlKey = `vote:${ipHash}`;
      const voteRlRows = this.ctx.storage.sql
        .exec("SELECT COUNT(*) AS cnt FROM spotter_rate_limits WHERE ip_hash = ? AND ts >= ?", voteRlKey, now - SPOTTER_RL_WINDOW_MS)
        .toArray();
      if (Number(voteRlRows[0]?.cnt || 0) >= SPOTTER_VOTE_RL_MAX) {
        return jsonResponse({ error: "Too many votes. Please wait before voting again." }, 429);
      }

      const rows = this.ctx.storage.sql
        .exec(
          `SELECT id, category, lat, lon, heading_deg, heading_label, note, confirmations, gone_votes, reporter_hash, voter_hashes, created_at, updated_at, expires_at
           FROM spotter_reports WHERE id = ?`,
          id
        )
        .toArray();
      if (rows.length === 0) {
        return jsonResponse({ error: "Report already expired or removed." }, 404);
      }
      const row = rows[0];
      let voters = [];
      try { voters = JSON.parse(row.voter_hashes || "[]"); } catch { voters = []; }
      const voteKey = `${action}:${ipHash}`;
      if (voters.includes(voteKey)) {
        return jsonResponse({ ok: true, alreadyVoted: true, removed: false, report: this.formatRow(row) });
      }
      this.ctx.storage.sql.exec("INSERT INTO spotter_rate_limits (ip_hash, ts) VALUES (?, ?)", voteRlKey, now);
      voters.push(voteKey);
      if (voters.length > 80) voters = voters.slice(-80);

      if (action === "still") {
        const meta = SPOTTER_CATEGORIES[row.category] || { ttlMs: 60 * 60 * 1000 };
        const maxExp = now + meta.ttlMs;
        const nextExp = Math.min(maxExp, Math.max(now, Number(row.expires_at)) + SPOTTER_STILL_EXTEND_MS);
        const nextConf = Number(row.confirmations || 1) + 1;
        this.ctx.storage.sql.exec(
          "UPDATE spotter_reports SET confirmations = ?, expires_at = ?, updated_at = ?, voter_hashes = ? WHERE id = ?",
          nextConf,
          nextExp,
          now,
          JSON.stringify(voters),
          id
        );
        const updated = this.formatRow({ ...row, confirmations: nextConf, expires_at: nextExp, updated_at: now });
        await this.scheduleNextAlarm();
        this.broadcast({ type: "report_upsert", report: updated, serverTime: now });
        return jsonResponse({ ok: true, removed: false, report: updated });
      }

      // action === "gone"
      const nextGone = Number(row.gone_votes || 0) + 1;
      if (nextGone >= 2) {
        this.ctx.storage.sql.exec("DELETE FROM spotter_reports WHERE id = ?", id);
        this.broadcast({ type: "report_remove", id, serverTime: now });
        return jsonResponse({ ok: true, removed: true, id });
      }

      this.ctx.storage.sql.exec(
        "UPDATE spotter_reports SET gone_votes = ?, updated_at = ?, voter_hashes = ? WHERE id = ?",
        nextGone,
        now,
        JSON.stringify(voters),
        id
      );
      const updated = this.formatRow({ ...row, gone_votes: nextGone, updated_at: now });
      this.broadcast({ type: "report_upsert", report: updated, serverTime: now });
      return jsonResponse({ ok: true, removed: false, report: updated });
    }

    // 5-second Undo by original reporter
    if (path === "/undo" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const id = String(body?.id || "").trim();
      const merged = Boolean(body?.merged);
      const ipHash = String(body?.ipHash || "anon").slice(0, 32);
      if (!id) return jsonResponse({ error: "Report id required." }, 400);

      const rows = this.ctx.storage.sql
        .exec(
          `SELECT id, category, lat, lon, heading_deg, heading_label, note, confirmations, gone_votes, reporter_hash, voter_hashes, created_at, updated_at, expires_at
           FROM spotter_reports WHERE id = ?`,
          id
        )
        .toArray();
      if (rows.length === 0) return jsonResponse({ error: "Report not found or already expired." }, 404);
      const row = rows[0];

      if (merged) {
        let voters = [];
        try { voters = JSON.parse(row.voter_hashes || "[]"); } catch { voters = []; }
        const mergeKey = `merge:${ipHash}`;
        if (!voters.includes(mergeKey) || now - Number(row.updated_at) > 60 * 1000 || Number(row.confirmations || 1) <= 1) {
          return jsonResponse({ error: "Undo window expired." }, 403);
        }
        const nextVoters = voters.filter((v) => v !== mergeKey && v !== `still:${ipHash}`);
        const nextConf = Math.max(1, Number(row.confirmations) - 1);
        this.ctx.storage.sql.exec(
          "UPDATE spotter_reports SET confirmations = ?, updated_at = ?, voter_hashes = ? WHERE id = ?",
          nextConf,
          now,
          JSON.stringify(nextVoters),
          id
        );
        this.ctx.storage.sql.exec(
          "DELETE FROM spotter_rate_limits WHERE rowid IN (SELECT rowid FROM spotter_rate_limits WHERE ip_hash = ? ORDER BY ts DESC LIMIT 1)",
          ipHash
        );
        const updated = this.formatRow({ ...row, confirmations: nextConf, updated_at: now });
        this.broadcast({ type: "report_upsert", report: updated, serverTime: now });
        return jsonResponse({ ok: true, removed: false, report: updated });
      }

      if (row.reporter_hash !== ipHash || now - Number(row.created_at) > 60 * 1000) {
        return jsonResponse({ error: "Undo window expired." }, 403);
      }

      this.ctx.storage.sql.exec("DELETE FROM spotter_reports WHERE id = ?", id);
      this.ctx.storage.sql.exec(
        "DELETE FROM spotter_rate_limits WHERE rowid IN (SELECT rowid FROM spotter_rate_limits WHERE ip_hash = ? ORDER BY ts DESC LIMIT 1)",
        ipHash
      );
      await this.scheduleNextAlarm();
      this.broadcast({ type: "report_remove", id, serverTime: now });
      return jsonResponse({ ok: true, removed: true, id });
    }

    // Admin delete single pin
    if (path === "/admin/delete" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const id = String(body?.id || "").trim();
      if (!id) return jsonResponse({ error: "ID required" }, 400);
      this.ctx.storage.sql.exec("DELETE FROM spotter_reports WHERE id = ?", id);
      this.broadcast({ type: "report_remove", id, serverTime: now });
      return jsonResponse({ ok: true, removedId: id });
    }

    // Admin clear all active pins
    if (path === "/admin/clear" && request.method === "POST") {
      const countRows = this.ctx.storage.sql.exec("SELECT COUNT(*) AS cnt FROM spotter_reports").toArray();
      const clearedCount = Number(countRows[0]?.cnt || 0);
      this.ctx.storage.sql.exec("DELETE FROM spotter_reports");
      this.broadcast({ type: "clear_all", serverTime: now });
      return jsonResponse({ ok: true, clearedCount });
    }

    return new Response("Not Found", { status: 404 });
  }
}

// ─── Lightweight Widget Telemetry Helper (/api/widget) ──────────────────────

function describeWmoSimple(code) {
  if (code === 0) return "Clear";
  if (code === 1) return "Mostly Clear";
  if (code === 2) return "Partly Cloudy";
  if (code === 3) return "Overcast";
  if (code === 45 || code === 48) return "Fog";
  if (code >= 51 && code <= 57) return "Drizzle";
  if (code >= 61 && code <= 67) return "Rain";
  if (code >= 71 && code <= 77) return "Snow";
  if (code >= 80 && code <= 82) return "Rain Showers";
  if (code === 85 || code === 86) return "Snow Showers";
  if (code >= 95) return "Thunderstorms";
  return "Cloudy";
}

function computeWidgetConfidence(ensemble) {
  if (!ensemble || !Array.isArray(ensemble.gfsMax) || ensemble.gfsMax.length === 0) {
    return { pct: null, label: "4-Model Sync" };
  }
  const vals = [ensemble.gfsMax[0], ensemble.ecmwfMax?.[0], ensemble.gemMax?.[0], ensemble.iconMax?.[0]]
    .filter((v) => Number.isFinite(v));
  if (vals.length < 2) return { pct: null, label: "4-Model Sync" };
  const spread = Math.max(...vals) - Math.min(...vals);
  const pct = Math.max(35, Math.min(98, Math.round(96 - spread * 5.5)));
  const label = pct >= 85 ? `High (${pct}%)` : pct >= 65 ? `Moderate (${pct}%)` : `Split (${pct}%)`;
  return { pct, label };
}

function computeWidgetRainEta(minutely15) {
  const arr = minutely15?.precipitation;
  if (!Array.isArray(arr) || arr.length === 0) {
    return { eta: "Dry next 2h", totalIn: 0 };
  }
  const slice = arr.slice(0, 8);
  const totalIn = Number(slice.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0).toFixed(2));
  const firstIdx = slice.findIndex((v) => Number(v) >= 0.01);
  if (firstIdx === -1) return { eta: "Dry next 2h", totalIn };
  if (firstIdx === 0) return { eta: "Precip now", totalIn };
  return { eta: `Precip in ~${firstIdx * 15}m`, totalIn };
}

async function handleWidgetRequest(request, env, ctx, lat, lon) {
  const bundleResp = await handleBundleRequest(request, env, ctx, lat, lon);
  const bundle = await bundleResp.json().catch(() => null);
  if (!bundle) {
    return jsonResponse({ error: "Telemetry unavailable" }, 503, { "Access-Control-Allow-Origin": "*" }, true);
  }

  let spotterCount = 0;
  try {
    const stub = getSpotterStub(env);
    if (stub) {
      const sResp = await stub.fetch("https://spotter.internal/reports");
      const sData = await sResp.json();
      spotterCount = Array.isArray(sData?.reports) ? sData.reports.length : 0;
    }
  } catch {}

  const ls = bundle.liveStation;
  const cur = bundle.weather?.current;
  const usePhysical = Boolean(ls && ls.isFreshAndLocal && Number.isFinite(ls.tempF));
  const tempF = usePhysical ? ls.tempF : (Number.isFinite(cur?.temperature_2m) ? Number(cur.temperature_2m.toFixed(1)) : null);
  const feelsLikeF = usePhysical ? (ls.feelsLikeF ?? ls.tempF) : (Number.isFinite(cur?.apparent_temperature) ? Number(cur.apparent_temperature.toFixed(1)) : tempF);
  const windMph = usePhysical && Number.isFinite(ls.windSpeedMph) ? ls.windSpeedMph : (Number.isFinite(cur?.wind_speed_10m) ? Number(cur.wind_speed_10m.toFixed(1)) : null);
  const windGustMph = usePhysical && Number.isFinite(ls.windGustMph) ? ls.windGustMph : (Number.isFinite(cur?.wind_gusts_10m) ? Number(cur.wind_gusts_10m.toFixed(1)) : null);
  const condition = (usePhysical && ls.textDescription) ? ls.textDescription : describeWmoSimple(cur?.weather_code ?? 0);

  const rain = computeWidgetRainEta(bundle.weather?.minutely_15);
  const conf = computeWidgetConfidence(bundle.ensemble);
  const cfs = bundle.usgs?.currentCfs ?? null;
  const riverStatus = cfs === null ? "Unknown" : cfs >= 14000 ? "High Flow" : cfs >= 8000 ? "Elevated" : "Normal";
  const nwsTake = Array.isArray(bundle.forecaster?.bullets) && bundle.forecaster.bullets.length > 0
    ? bundle.forecaster.bullets[0]
    : "Steady conditions — tap for full radar & 4-model forecast.";
  const activeAlerts = Array.isArray(bundle.alerts) ? bundle.alerts.map((a) => a.event).filter(Boolean) : [];

  const cf = request.cf || {};
  const isDefault = Math.abs(lat - DEFAULT_LAT) < 0.05 && Math.abs(lon - DEFAULT_LON) < 0.05;
  const locationName = isDefault
    ? "Lake Wazeecha"
    : (cf.city ? `${cf.city}${cf.regionCode ? `, ${cf.regionCode}` : ""}` : `${lat.toFixed(2)}, ${lon.toFixed(2)}`);

  return jsonResponse(
    {
      version: WORKER_VERSION,
      location: locationName,
      lat: bundle.lat,
      lon: bundle.lon,
      updatedAt: bundle.generatedAt,
      tempF,
      feelsLikeF,
      condition,
      isPhysicalSensor: usePhysical,
      sensorId: usePhysical ? ls.stationId : null,
      windMph,
      windGustMph,
      rainEta: rain.eta,
      precipNext2hIn: rain.totalIn,
      riverCfs: cfs,
      riverStageFt: bundle.usgs?.currentStageFt ?? null,
      riverStatus,
      confidencePct: conf.pct,
      confidenceLabel: conf.label,
      nwsTake,
      activeAlerts,
      spotterCount,
    },
    200,
    {
      "Cache-Control": "public, max-age=120, stale-while-revalidate=180",
      "Access-Control-Allow-Origin": "*",
    }
  );
}

// ─── WisDOT 511WI Winter Roads, Closures & Contextual Nearest-Cam (/api/roads) ──

const WIS511_BASE = "https://511wi.gov/api/v2/get";
const WIS511_ROADS_TTL_SEC = 300;   // 5 min edge cache (max 0.4 req/min = 4% of 511WI quota)
const WIS511_CAMS_TTL_SEC = 86400;  // 24h edge cache (1 req/day; poles don't move)
const WIS511_CAM_MATCH_MAX_MI = 6.0;

function decodeEncodedPolyline(encoded) {
  if (typeof encoded !== "string" || encoded.length === 0) return [];
  const coords = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  const len = encoded.length;
  while (index < len) {
    let b;
    let shift = 0;
    let result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < len);
    lat += (result & 1) ? ~(result >> 1) : (result >> 1);

    shift = 0;
    result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < len);
    lng += (result & 1) ? ~(result >> 1) : (result >> 1);

    coords.push([Number((lng * 1e-5).toFixed(5)), Number((lat * 1e-5).toFixed(5))]);
  }
  return coords;
}

function classifyWinterRoadTier(condStr) {
  const s = String(condStr || "").toLowerCase();
  if (s.includes("impassable") || s.includes("not advised") || s.includes("closed")) return "severe";
  if (s.includes("ice") || s.includes("completely") || s.includes("snow covered")) return "heavy";
  return "moderate";
}

function findNearestCamera(cameras, lat, lon, maxMiles = WIS511_CAM_MATCH_MAX_MI) {
  if (!Array.isArray(cameras) || cameras.length === 0 || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  let best = null;
  let bestDist = maxMiles;
  for (let i = 0; i < cameras.length; i++) {
    const c = cameras[i];
    if (Math.abs(c.lat - lat) > 0.12 || Math.abs(c.lon - lon) > 0.16) continue;
    const d = haversineMiles(lat, lon, c.lat, c.lon);
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }
  if (!best) return null;
  return {
    loc: best.loc,
    img: best.img,
    hls: best.hls || null,
    distMi: Number(bestDist.toFixed(1)),
  };
}

async function getWis511CameraIndex(env, apiKey) {
  const cache = caches.default;
  const cacheKey = new Request("https://wazweather-cache.internal/wis511/cameras/v1");
  const cached = await cache.match(cacheKey).catch(() => null);
  if (cached) {
    try {
      return await cached.json();
    } catch {}
  }

  try {
    const res = await fetch(`${WIS511_BASE}/cameras?key=${encodeURIComponent(apiKey)}&format=json`, {
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      headers: { Accept: "application/json", "User-Agent": "WaZWeather/7.4 (wazweather.dondlingergc.com)" },
    });
    if (!res.ok) return [];
    const raw = await res.json();
    if (!Array.isArray(raw)) return [];
    const compact = [];
    for (const cam of raw) {
      const lat = Number(cam?.Latitude);
      const lon = Number(cam?.Longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const views = Array.isArray(cam?.Views) ? cam.Views : [];
      const activeView = views.find((v) => v?.Status === "Enabled" && v?.Url) || views[0];
      if (!activeView?.Url) continue;
      compact.push({
        loc: truncate(cam?.Location || cam?.Roadway || "WisDOT Camera", 90),
        lat: Number(lat.toFixed(5)),
        lon: Number(lon.toFixed(5)),
        img: activeView.Url,
        hls: activeView.VideoUrl || null,
      });
    }
    const resp = new Response(JSON.stringify(compact), {
      headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${WIS511_CAMS_TTL_SEC}` },
    });
    await cache.put(cacheKey, resp).catch(() => {});
    return compact;
  } catch {
    return [];
  }
}

async function handleWis511RoadsRequest(request, env, ctx) {
  if (!hasSecret(env, "WIS511_API_KEY")) {
    return jsonResponse(
      {
        enabled: false,
        updatedAt: new Date().toISOString(),
        counts: { winterSegments: 0, closures: 0, incidents: 0, camerasIndexed: 0 },
        roads: { type: "FeatureCollection", features: [] },
        incidents: { type: "FeatureCollection", features: [] },
      },
      200,
      { "Cache-Control": "public, max-age=60" }
    );
  }

  const cache = caches.default;
  const cacheKey = new Request("https://wazweather-cache.internal/wis511/roads/v1");
  const cached = await cache.match(cacheKey).catch(() => null);
  if (cached) {
    const hitHeaders = new Headers(cached.headers);
    hitHeaders.set("X-Waz-Cache", "HIT");
    return new Response(cached.body, { status: cached.status, headers: hitHeaders });
  }

  const apiKey = requireSecret(env, "WIS511_API_KEY");
  const reqHeaders = { Accept: "application/json", "User-Agent": "WaZWeather/7.4 (wazweather.dondlingergc.com)" };

  const [winterRes, eventsRes, cameras] = await Promise.all([
    fetch(`${WIS511_BASE}/winterroads?key=${encodeURIComponent(apiKey)}&format=json`, {
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      headers: reqHeaders,
    }).then((r) => (r.ok ? r.json() : [])).catch(() => []),
    fetch(`${WIS511_BASE}/event?key=${encodeURIComponent(apiKey)}&format=json`, {
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      headers: reqHeaders,
    }).then((r) => (r.ok ? r.json() : [])).catch(() => []),
    getWis511CameraIndex(env, apiKey),
  ]);

  const roadFeatures = [];
  if (Array.isArray(winterRes)) {
    for (const seg of winterRes) {
      const cond = String(seg?.["Overall Condition"] || "").trim();
      if (!cond || cond.toLowerCase() === "normal") continue;
      const coords = decodeEncodedPolyline(seg?.EncodedPolyline);
      if (coords.length < 2) continue;
      const mid = coords[Math.floor(coords.length / 2)];
      const cam = findNearestCamera(cameras, mid[1], mid[0]);
      roadFeatures.push({
        type: "Feature",
        geometry: { type: "LineString", coordinates: coords },
        properties: {
          id: seg?.Id ?? null,
          road: truncate(seg?.RoadwayName || "Highway", 40),
          area: truncate(seg?.AreaName || "", 40),
          cond: truncate(cond, 60),
          tier: classifyWinterRoadTier(cond),
          desc: truncate(seg?.LocationDescription || "", 140),
          updated: Number.isFinite(Number(seg?.LastUpdated)) ? Number(seg.LastUpdated) : null,
          camLoc: cam?.loc || null,
          camImg: cam?.img || null,
          camHls: cam?.hls || null,
          camDistMi: cam?.distMi ?? null,
        },
      });
    }
  }

  const incidentFeatures = [];
  let closuresCount = 0;
  let incidentsCount = 0;
  if (Array.isArray(eventsRes)) {
    for (const ev of eventsRes) {
      const eType = String(ev?.EventType || "");
      const isIncident = eType === "accidentsAndIncidents";
      const isClosure = ev?.IsFullClosure === true || eType === "closures";
      if (!isIncident && !isClosure) continue;
      const lat = Number(ev?.Latitude);
      const lon = Number(ev?.Longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      if (isIncident) incidentsCount++;
      else closuresCount++;
      const cam = findNearestCamera(cameras, lat, lon);
      incidentFeatures.push({
        type: "Feature",
        geometry: { type: "Point", coordinates: [Number(lon.toFixed(5)), Number(lat.toFixed(5))] },
        properties: {
          id: ev?.ID ?? null,
          kind: isIncident ? "incident" : "closure",
          subType: truncate(ev?.EventSubType || (isIncident ? "Incident" : "Closure"), 50),
          road: truncate(ev?.RoadwayName || "Roadway", 40),
          dir: truncate(ev?.DirectionOfTravel || "", 12),
          desc: truncate(ev?.Description || "", 220),
          fullClosure: Boolean(ev?.IsFullClosure),
          camLoc: cam?.loc || null,
          camImg: cam?.img || null,
          camHls: cam?.hls || null,
          camDistMi: cam?.distMi ?? null,
        },
      });
    }
  }

  const payload = {
    enabled: true,
    updatedAt: new Date().toISOString(),
    counts: {
      winterSegments: roadFeatures.length,
      closures: closuresCount,
      incidents: incidentsCount,
      camerasIndexed: cameras.length,
    },
    roads: { type: "FeatureCollection", features: roadFeatures },
    incidents: { type: "FeatureCollection", features: incidentFeatures },
  };

  const resp = jsonResponse(payload, 200, {
    "Cache-Control": `public, max-age=${WIS511_ROADS_TTL_SEC}, stale-while-revalidate=600`,
    "X-Waz-Cache": "MISS",
  });
  ctx.waitUntil(cache.put(cacheKey, resp.clone()).catch(() => {}));
  return resp;
}

// ─── Main Worker Fetch & Scheduled Entrypoints ──────────────────────────────

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const isHttps = url.protocol === "https:";
    const path = url.pathname;

    try {
      // 0. Edge Build Version Endpoint (Zero-Cache Forced PWA Update Check)
      if (path === "/api/version" && request.method === "GET") {
        return jsonResponse(
          { version: APP_BUILD_VERSION, workerVersion: WORKER_VERSION },
          200,
          { "Cache-Control": "no-cache, no-store, must-revalidate" },
          true
        );
      }

      // 0b. Zero-Prompt Cloudflare Edge Location Hint (request.cf, Lake Wazeecha fallback)
      if (path === "/api/cf" && request.method === "GET") {
        const cf = request.cf || {};
        const cfLat = parseFloat(cf.latitude);
        const cfLon = parseFloat(cf.longitude);
        const hasValidCf = Number.isFinite(cfLat) && Number.isFinite(cfLon) && (Math.abs(cfLat) > 0.01 || Math.abs(cfLon) > 0.01) && Boolean(cf.city);
        return jsonResponse(
          {
            city: hasValidCf ? cf.city : "Lake Wazeecha",
            region: hasValidCf ? (cf.regionCode || cf.region || "") : "WI",
            country: hasValidCf ? (cf.country || "US") : "US",
            lat: hasValidCf ? Number(cfLat.toFixed(4)) : DEFAULT_LAT,
            lon: hasValidCf ? Number(cfLon.toFixed(4)) : DEFAULT_LON,
            isFallback: !hasValidCf,
          },
          200,
          { "Cache-Control": "no-store" },
          true
        );
      }

      // 0c. Lightweight Widget JSON Endpoint (/api/widget for iOS Scriptable & quick clients)
      if (path === "/api/widget" && request.method === "GET") {
        const cf = request.cf || {};
        const qLat = url.searchParams.get("lat");
        const qLon = url.searchParams.get("lon");
        const lat = qLat !== null ? parseFloat(qLat) : (Number.isFinite(parseFloat(cf.latitude)) ? parseFloat(cf.latitude) : DEFAULT_LAT);
        const lon = qLon !== null ? parseFloat(qLon) : (Number.isFinite(parseFloat(cf.longitude)) ? parseFloat(cf.longitude) : DEFAULT_LON);
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
          return jsonResponse({ error: "Invalid lat/lon" }, 400, { "Access-Control-Allow-Origin": "*" }, true);
        }
        return handleWidgetRequest(request, env, ctx, lat, lon);
      }

      // 0d. Live Spotter Real-Time WebSocket & REST API (SpotterDO)
      if (path === "/api/spotter/ws") {
        if (!verifySameOrigin(request, url, true)) {
          return jsonResponse({ error: "Cross-origin WebSocket blocked." }, 403, {}, true);
        }
        const stub = getSpotterStub(env);
        if (!stub) return jsonResponse({ error: "Spotter service unavailable." }, 503, {}, true);
        return stub.fetch(new Request("https://spotter.internal/ws", { headers: request.headers }));
      }

      if (path === "/api/spotter/reports" && request.method === "GET") {
        const stub = getSpotterStub(env);
        if (!stub) return jsonResponse({ reports: [], connectedClients: 0 }, 200, {}, true);
        return stub.fetch("https://spotter.internal/reports");
      }

      if (path === "/api/spotter/report" && request.method === "POST") {
        if (!verifySameOrigin(request, url, true)) {
          return jsonResponse({ error: "Cross-origin spotter report blocked." }, 403, {}, true);
        }
        const stub = getSpotterStub(env);
        if (!stub) return jsonResponse({ error: "Spotter service unavailable." }, 503, {}, true);
        const parsed = await readJsonBody(request, 8192);
        if (!parsed.ok) return parsed.response;
        const ipHash = await getClientIpHash(request, env, "ratelimit");
        return stub.fetch("https://spotter.internal/report", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...parsed.data, ipHash }),
        });
      }

      if (path === "/api/spotter/vote" && request.method === "POST") {
        if (!verifySameOrigin(request, url, true)) {
          return jsonResponse({ error: "Cross-origin spotter vote blocked." }, 403, {}, true);
        }
        const stub = getSpotterStub(env);
        if (!stub) return jsonResponse({ error: "Spotter service unavailable." }, 503, {}, true);
        const parsed = await readJsonBody(request, 4096);
        if (!parsed.ok) return parsed.response;
        const ipHash = await getClientIpHash(request, env, "ratelimit");
        return stub.fetch("https://spotter.internal/vote", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...parsed.data, ipHash }),
        });
      }

      if (path === "/api/spotter/undo" && request.method === "POST") {
        if (!verifySameOrigin(request, url, true)) {
          return jsonResponse({ error: "Cross-origin undo blocked." }, 403, {}, true);
        }
        const stub = getSpotterStub(env);
        if (!stub) return jsonResponse({ error: "Spotter service unavailable." }, 503, {}, true);
        const parsed = await readJsonBody(request, 4096);
        if (!parsed.ok) return parsed.response;
        const ipHash = await getClientIpHash(request, env, "ratelimit");
        return stub.fetch("https://spotter.internal/undo", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...parsed.data, ipHash }),
        });
      }

      // 1b. Edge-Cached WisDOT 511WI Winter Roads, Closures & Contextual Nearest-Cam
      if (path === "/api/roads" && request.method === "GET") {
        return handleWis511RoadsRequest(request, env, ctx);
      }

      // 1. Unified Edge-Cached Telemetry Bundle
      if (path === "/api/bundle" && request.method === "GET") {
        const lat = parseFloat(url.searchParams.get("lat") || String(DEFAULT_LAT));
        const lon = parseFloat(url.searchParams.get("lon") || String(DEFAULT_LON));
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
          return jsonResponse({ error: "Invalid lat/lon" }, 400);
        }
        return handleBundleRequest(request, env, ctx, lat, lon);
      }

      // 2. US City / ZIP Geocoding Proxy
      if (path === "/api/geocode" && request.method === "GET") {
        const q = (url.searchParams.get("q") || "").trim().slice(0, 80);
        if (q.length < 2) return jsonResponse({ results: [] });
        const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=6&language=en&format=json&countryCode=US`;
        try {
          const res = await fetch(geoUrl);
          const data = await res.json();
          const results = (data?.results || []).map((r) => ({
            name: r.name,
            admin1: r.admin1 || "",
            countryCode: r.country_code || "US",
            postcodes: r.postcodes || [],
            lat: r.latitude,
            lon: r.longitude,
          }));
          return jsonResponse({ results }, 200, { "Cache-Control": "public, max-age=86400" });
        } catch {
          return jsonResponse({ results: [] }, 200);
        }
      }

      // 3. Secured Admin API (/api/admin/*)
      if (path.startsWith("/api/admin/")) {
        return await handleAdminRoute(request, env, ctx, url, path);
      }

      // 4. Hardened User Accounts & Revocable Sessions (/api/auth/*)
      if (path === "/api/auth/register" && request.method === "POST") {
        if (!verifySameOrigin(request, url, true)) {
          return jsonResponse({ error: "Cross-origin registration blocked." }, 403, {}, true);
        }
        const rlIp = await getClientIpHash(request, env, "ratelimit");
        const rl = await consumeRateLimit(env, `ip_reg:${rlIp}`, 6, 60 * 60 * 1000, 60 * 60 * 1000);
        if (!rl.allowed) {
          return jsonResponse({ error: "Too many registration attempts. Please try again later." }, 429, { "Retry-After": String(rl.retryAfterSec) }, true);
        }

        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        const body = parsed.data;
        const email = (body.email || "").trim().toLowerCase();
        const displayName = (body.displayName || "").trim().slice(0, 60);
        const password = body.password || "";
        const ipHash = await getClientIpHash(request, env, "daily");
        const ua = request.headers.get("User-Agent") || "";

        if (!isValidEmail(email) || displayName.length < 1) {
          return jsonResponse({ error: "Valid email and display name are required." }, 400, {}, true);
        }
        const pwErr = validatePassword(password);
        if (pwErr) return jsonResponse({ error: pwErr }, 400, {}, true);

        const existing = await env.waz_analytics.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
        if (existing) {
          await verifyPassword(password, DUMMY_PBKDF2_HASH);
          await logAudit(env, { eventType: "register_failed", actorEmail: email, actorType: "anonymous", ipHash, userAgent: ua, success: false, detail: "Duplicate email" });
          return jsonResponse({ error: "An account with this email already exists." }, 409, {}, true);
        }

        const userId = crypto.randomUUID();
        const pwHash = await hashPassword(password);
        const nowIso = new Date().toISOString();

        await env.waz_analytics
          .prepare(
            `INSERT INTO users (id, email, display_name, password_hash, role, is_disabled, failed_login_attempts, gps_auto_mode, temp_units, default_radar_layer, last_login_at, created_at, password_updated_at)
             VALUES (?, ?, ?, ?, 'user', 0, 0, 0, 'F', 'radar', ?, ?, ?)`
          )
          .bind(userId, email, displayName, pwHash, nowIso, nowIso, nowIso)
          .run();

        await env.waz_analytics
          .prepare("INSERT INTO saved_locations (id, user_id, label, city_name, zip_code, lat, lon, is_default, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)")
          .bind(crypto.randomUUID(), userId, "Lake Wazeecha", "Wisconsin Rapids, WI", "54494", DEFAULT_LAT, DEFAULT_LON, nowIso)
          .run();

        const userRow = {
          id: userId,
          email,
          display_name: displayName,
          role: "user",
          gps_auto_mode: 0,
          temp_units: "F",
          default_radar_layer: "radar",
          last_login_at: nowIso,
          created_at: nowIso,
        };
        const session = await createSession(env, request, userRow, ipHash);
        const locations = await getUserLocations(env, userId);

        await logAudit(env, {
          eventType: "register_success",
          actorUserId: userId,
          actorEmail: email,
          actorType: "user",
          ipHash,
          userAgent: ua,
          detail: `Session ${session.sid.slice(0, 8)} issued`,
        });

        return jsonResponse(
          { authenticated: true, user: formatUserProfile(userRow), sessionId: session.sid, locations },
          201,
          { "Set-Cookie": makeSessionCookie(session.token, isHttps) },
          true
        );
      }

      if (path === "/api/auth/login" && request.method === "POST") {
        if (!verifySameOrigin(request, url, true)) {
          return jsonResponse({ error: "Cross-origin login blocked." }, 403, {}, true);
        }
        const rlIp = await getClientIpHash(request, env, "ratelimit");
        const rl = await consumeRateLimit(env, `ip_login:${rlIp}`, 20, 15 * 60 * 1000, 15 * 60 * 1000);
        if (!rl.allowed) {
          return jsonResponse({ error: "Too many login attempts from this network. Please wait before retrying." }, 429, { "Retry-After": String(rl.retryAfterSec) }, true);
        }

        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        const email = (parsed.data.email || "").trim().toLowerCase();
        const password = parsed.data.password || "";
        const ipHash = await getClientIpHash(request, env, "daily");
        const ua = request.headers.get("User-Agent") || "";

        if (!email || !password || password.length > MAX_PASSWORD_LEN) {
          return jsonResponse({ error: "Invalid email or password." }, 401, {}, true);
        }

        const row = await env.waz_analytics
          .prepare(
            `SELECT id, email, display_name, password_hash, role, is_disabled, failed_login_attempts,
                    locked_until, gps_auto_mode, temp_units, default_radar_layer, last_login_at, created_at
             FROM users WHERE email = ?`
          )
          .bind(email)
          .first();

        if (!row) {
          // Mitigate account enumeration timing
          await verifyPassword(password, DUMMY_PBKDF2_HASH);
          await logAudit(env, { eventType: "login_failed", actorEmail: email, actorType: "anonymous", ipHash, userAgent: ua, success: false, detail: "Unknown email" });
          return jsonResponse({ error: "Invalid email or password." }, 401, {}, true);
        }

        if (row.is_disabled === 1) {
          await verifyPassword(password, DUMMY_PBKDF2_HASH);
          await logAudit(env, { eventType: "login_disabled", actorUserId: row.id, actorEmail: row.email, actorType: "user", ipHash, userAgent: ua, success: false, detail: "Account disabled" });
          return jsonResponse({ error: "Invalid email or password." }, 401, {}, true);
        }

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        if (row.locked_until && row.locked_until > nowIso) {
          await verifyPassword(password, DUMMY_PBKDF2_HASH);
          const remainMin = Math.max(1, Math.ceil((Date.parse(row.locked_until) - nowMs) / 60000));
          await logAudit(env, { eventType: "login_locked", actorUserId: row.id, actorEmail: row.email, actorType: "user", ipHash, userAgent: ua, success: false, detail: `Locked (${remainMin}m left)` });
          return jsonResponse({ error: "Invalid email or password." }, 401, {}, true);
        }

        const passwordOk = await verifyPassword(password, row.password_hash);
        if (!passwordOk) {
          const inc = await env.waz_analytics
            .prepare("UPDATE users SET failed_login_attempts = failed_login_attempts + 1 WHERE id = ? RETURNING failed_login_attempts")
            .bind(row.id)
            .first();
          const nextFails = Number(inc?.failed_login_attempts || (row.failed_login_attempts || 0) + 1);
          let lockUntilIso = null;
          let lockMinutes = 0;
          if (nextFails >= 10) lockMinutes = 24 * 60;
          else if (nextFails >= 8) lockMinutes = 60;
          else if (nextFails >= 5) lockMinutes = 15;

          if (lockMinutes > 0) {
            lockUntilIso = new Date(nowMs + lockMinutes * 60 * 1000).toISOString();
            await env.waz_analytics
              .prepare("UPDATE users SET locked_until = ? WHERE id = ?")
              .bind(lockUntilIso, row.id)
              .run();
          }

          await logAudit(env, {
            eventType: lockUntilIso ? "login_locked" : "login_failed",
            actorUserId: row.id,
            actorEmail: row.email,
            actorType: "user",
            ipHash,
            userAgent: ua,
            success: false,
            detail: lockUntilIso ? `Failed #${nextFails}; locked ${lockMinutes}m` : `Failed #${nextFails}`,
          });

          return jsonResponse({ error: "Invalid email or password." }, 401, {}, true);
        }

        await env.waz_analytics
          .prepare("UPDATE users SET failed_login_attempts = 0, locked_until = NULL, last_login_at = ? WHERE id = ?")
          .bind(nowIso, row.id)
          .run();
        row.last_login_at = nowIso;

        const session = await createSession(env, request, row, ipHash);
        const locations = await getUserLocations(env, row.id);

        await logAudit(env, {
          eventType: "login_success",
          actorUserId: row.id,
          actorEmail: row.email,
          actorType: row.role === "admin" ? "admin_session" : "user",
          ipHash,
          userAgent: ua,
          detail: `Session ${session.sid.slice(0, 8)} issued`,
        });

        return jsonResponse(
          { authenticated: true, user: formatUserProfile(row), sessionId: session.sid, locations },
          200,
          { "Set-Cookie": makeSessionCookie(session.token, isHttps) },
          true
        );
      }

      if (path === "/api/auth/logout" && request.method === "POST") {
        if (!verifySameOrigin(request, url, true)) {
          return jsonResponse({ error: "Cross-origin logout blocked." }, 403, {}, true);
        }
        const auth = await getAuthenticatedSession(request, env, ctx);
        if (auth) {
          const nowIso = new Date().toISOString();
          await env.waz_analytics.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ?").bind(nowIso, auth.sessionId).run();
          await logAudit(env, {
            eventType: "logout",
            actorUserId: auth.user.id,
            actorEmail: auth.user.email,
            actorType: auth.user.role === "admin" ? "admin_session" : "user",
            ipHash: await getClientIpHash(request, env, "daily"),
            userAgent: request.headers.get("User-Agent") || "",
            detail: `Revoked session ${auth.sessionId.slice(0, 8)}`,
          });
        }
        return jsonResponse({ ok: true }, 200, { "Set-Cookie": clearSessionCookie(isHttps) }, true);
      }

      if (path === "/api/auth/logout-all" && request.method === "POST") {
        if (!verifySameOrigin(request, url, true)) {
          return jsonResponse({ error: "Cross-origin request blocked." }, 403, {}, true);
        }
        const auth = await getAuthenticatedSession(request, env, ctx);
        if (!auth) return jsonResponse({ error: "Unauthorized" }, 401, {}, true);
        const nowIso = new Date().toISOString();
        const rev = await env.waz_analytics
          .prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
          .bind(nowIso, auth.user.id)
          .run();
        await logAudit(env, {
          eventType: "logout_all",
          actorUserId: auth.user.id,
          actorEmail: auth.user.email,
          actorType: auth.user.role === "admin" ? "admin_session" : "user",
          ipHash: await getClientIpHash(request, env, "daily"),
          userAgent: request.headers.get("User-Agent") || "",
          detail: `Revoked ${rev?.meta?.changes || 0} active session(s)`,
        });
        return jsonResponse({ ok: true, revokedCount: rev?.meta?.changes || 0 }, 200, { "Set-Cookie": clearSessionCookie(isHttps) }, true);
      }

      if (path === "/api/auth/me" && request.method === "GET") {
        const auth = await getAuthenticatedSession(request, env, ctx);
        if (!auth) return jsonResponse({ authenticated: false, user: null, sessionId: null, locations: [] }, 200, {}, true);
        const locations = await getUserLocations(env, auth.user.id);
        return jsonResponse({ authenticated: true, user: formatUserProfile(auth.user), sessionId: auth.sessionId, locations }, 200, {}, true);
      }

      if (path === "/api/auth/sessions" && request.method === "GET") {
        const auth = await getAuthenticatedSession(request, env, ctx);
        if (!auth) return jsonResponse({ error: "Unauthorized" }, 401, {}, true);
        const nowIso = new Date().toISOString();
        const { results } = await env.waz_analytics
          .prepare("SELECT id, user_agent, cf_city, cf_region, created_at, last_seen_at, expires_at FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY last_seen_at DESC")
          .bind(auth.user.id, nowIso)
          .all();
        const sessions = (results || []).map((s) => ({
          id: s.id,
          userAgent: s.user_agent || "",
          city: s.cf_city || "",
          region: s.cf_region || "",
          createdAt: s.created_at,
          lastSeenAt: s.last_seen_at,
          expiresAt: s.expires_at,
          isCurrent: s.id === auth.sessionId,
        }));
        return jsonResponse({ sessions }, 200, {}, true);
      }

      if (path === "/api/auth/password" && request.method === "POST") {
        if (!verifySameOrigin(request, url, true)) {
          return jsonResponse({ error: "Cross-origin password change blocked." }, 403, {}, true);
        }
        const rlIp = await getClientIpHash(request, env, "ratelimit");
        const rl = await consumeRateLimit(env, `ip_pw:${rlIp}`, 10, 15 * 60 * 1000, 15 * 60 * 1000);
        if (!rl.allowed) {
          return jsonResponse({ error: "Too many password change attempts. Try again later." }, 429, { "Retry-After": String(rl.retryAfterSec) }, true);
        }

        const auth = await getAuthenticatedSession(request, env, ctx);
        if (!auth) return jsonResponse({ error: "Unauthorized" }, 401, {}, true);

        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        const currentPassword = parsed.data.currentPassword || "";
        const newPassword = parsed.data.newPassword || "";

        const pwErr = validatePassword(newPassword);
        if (pwErr) return jsonResponse({ error: pwErr }, 400, {}, true);
        if (currentPassword === newPassword) {
          return jsonResponse({ error: "New password must differ from current password." }, 400, {}, true);
        }

        const stored = await env.waz_analytics.prepare("SELECT password_hash FROM users WHERE id = ?").bind(auth.user.id).first();
        if (!stored || !(await verifyPassword(currentPassword, stored.password_hash))) {
          return jsonResponse({ error: "Current password is incorrect." }, 401, {}, true);
        }

        const nowIso = new Date().toISOString();
        const ipHash = await getClientIpHash(request, env, "daily");
        const newHash = await hashPassword(newPassword);

        // Atomically update password + revoke ALL existing sessions, then rotate to a fresh session
        const [, rev] = await env.waz_analytics.batch([
          env.waz_analytics.prepare("UPDATE users SET password_hash = ?, password_updated_at = ? WHERE id = ?").bind(newHash, nowIso, auth.user.id),
          env.waz_analytics.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(nowIso, auth.user.id),
        ]);
        const newSession = await createSession(env, request, auth.user, ipHash);

        await logAudit(env, {
          eventType: "password_changed",
          actorUserId: auth.user.id,
          actorEmail: auth.user.email,
          actorType: auth.user.role === "admin" ? "admin_session" : "user",
          ipHash,
          userAgent: request.headers.get("User-Agent") || "",
          detail: `Rotated session; revoked ${rev?.meta?.changes || 0} prior session(s)`,
        });

        return jsonResponse(
          { ok: true, sessionId: newSession.sid, revokedPriorSessions: rev?.meta?.changes || 0 },
          200,
          { "Set-Cookie": makeSessionCookie(newSession.token, isHttps) },
          true
        );
      }

      if (path === "/api/auth/preferences" && request.method === "PATCH") {
        if (!verifySameOrigin(request, url, true)) {
          return jsonResponse({ error: "Cross-origin request blocked." }, 403, {}, true);
        }
        const auth = await getAuthenticatedSession(request, env, ctx);
        if (!auth) return jsonResponse({ error: "Unauthorized" }, 401, {}, true);
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        const body = parsed.data;
        const gpsAuto = typeof body.gpsAutoMode === "boolean" ? (body.gpsAutoMode ? 1 : 0) : auth.user.gps_auto_mode;
        const units = body.tempUnits === "C" ? "C" : body.tempUnits === "F" ? "F" : auth.user.temp_units;
        const layer = ["radar", "velocity", "ir"].includes(body.defaultRadarLayer) ? body.defaultRadarLayer : auth.user.default_radar_layer;
        await env.waz_analytics
          .prepare("UPDATE users SET gps_auto_mode = ?, temp_units = ?, default_radar_layer = ? WHERE id = ?")
          .bind(gpsAuto, units, layer, auth.user.id)
          .run();
        return jsonResponse({ ok: true, gpsAutoMode: gpsAuto === 1, tempUnits: units, defaultRadarLayer: layer }, 200, {}, true);
      }

      // 5. Saved Locations CRUD (Authenticated + CSRF Protected)
      if (path === "/api/locations" && request.method === "GET") {
        const auth = await getAuthenticatedSession(request, env, ctx);
        if (!auth) return jsonResponse({ error: "Unauthorized" }, 401, {}, true);
        return jsonResponse({ locations: await getUserLocations(env, auth.user.id) }, 200, {}, true);
      }

      if (path === "/api/locations" && request.method === "POST") {
        if (!verifySameOrigin(request, url, true)) {
          return jsonResponse({ error: "Cross-origin request blocked." }, 403, {}, true);
        }
        const auth = await getAuthenticatedSession(request, env, ctx);
        if (!auth) return jsonResponse({ error: "Unauthorized" }, 401, {}, true);

        const existingCount = await env.waz_analytics
          .prepare("SELECT COUNT(*) AS cnt FROM saved_locations WHERE user_id = ?")
          .bind(auth.user.id)
          .first();
        if ((existingCount?.cnt || 0) >= MAX_LOCATIONS_PER_USER) {
          return jsonResponse({ error: `Maximum of ${MAX_LOCATIONS_PER_USER} saved locations reached.` }, 400, {}, true);
        }

        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        const body = parsed.data;
        const label = (body.label || "").trim().slice(0, 40);
        const cityName = (body.cityName || label || "Saved Spot").trim().slice(0, 60);
        const zipCode = (body.zipCode || "").trim().slice(0, 12);
        const lat = Number(body.lat);
        const lon = Number(body.lon);
        const isDefault = body.isDefault ? 1 : 0;
        if (!label || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
          return jsonResponse({ error: "Valid label, lat (-90..90), and lon (-180..180) are required." }, 400, {}, true);
        }
        const id = crypto.randomUUID();
        const insertLocStmt = env.waz_analytics
          .prepare("INSERT INTO saved_locations (id, user_id, label, city_name, zip_code, lat, lon, is_default, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .bind(id, auth.user.id, label, cityName, zipCode || null, lat, lon, isDefault, new Date().toISOString());
        if (isDefault) {
          await env.waz_analytics.batch([
            env.waz_analytics.prepare("UPDATE saved_locations SET is_default = 0 WHERE user_id = ?").bind(auth.user.id),
            insertLocStmt,
          ]);
        } else {
          await insertLocStmt.run();
        }
        return jsonResponse({ id, locations: await getUserLocations(env, auth.user.id) }, 201, {}, true);
      }

      if (path.startsWith("/api/locations/") && path.endsWith("/default") && request.method === "PUT") {
        if (!verifySameOrigin(request, url, true)) {
          return jsonResponse({ error: "Cross-origin request blocked." }, 403, {}, true);
        }
        const auth = await getAuthenticatedSession(request, env, ctx);
        if (!auth) return jsonResponse({ error: "Unauthorized" }, 401, {}, true);
        const id = path.slice("/api/locations/".length, -"/default".length);
        await env.waz_analytics.batch([
          env.waz_analytics.prepare("UPDATE saved_locations SET is_default = 0 WHERE user_id = ?").bind(auth.user.id),
          env.waz_analytics.prepare("UPDATE saved_locations SET is_default = 1 WHERE id = ? AND user_id = ?").bind(id, auth.user.id),
        ]);
        return jsonResponse({ locations: await getUserLocations(env, auth.user.id) }, 200, {}, true);
      }

      if (path.startsWith("/api/locations/") && request.method === "DELETE") {
        if (!verifySameOrigin(request, url, true)) {
          return jsonResponse({ error: "Cross-origin request blocked." }, 403, {}, true);
        }
        const auth = await getAuthenticatedSession(request, env, ctx);
        if (!auth) return jsonResponse({ error: "Unauthorized" }, 401, {}, true);
        const id = path.slice("/api/locations/".length);
        await env.waz_analytics.prepare("DELETE FROM saved_locations WHERE id = ? AND user_id = ?").bind(id, auth.user.id).run();
        return jsonResponse({ locations: await getUserLocations(env, auth.user.id) }, 200, {}, true);
      }

      // 6. Web Push Subscriptions (CSRF Protected)
      if (path === "/subscribe" && request.method === "POST") {
        if (!verifySameOrigin(request, url, true)) {
          return jsonResponse({ error: "Cross-origin subscription blocked." }, 403, {}, true);
        }
        const rlIp = await getClientIpHash(request, env, "ratelimit");
        const rl = await consumeRateLimit(env, `ip_sub:${rlIp}`, 15, 15 * 60 * 1000, 15 * 60 * 1000);
        if (!rl.allowed) {
          return jsonResponse({ error: "Too many subscription requests." }, 429, { "Retry-After": String(rl.retryAfterSec) }, true);
        }
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        const { endpoint, keys, preferences } = parsed.data;
        if (!endpoint || !keys?.p256dh || !keys?.auth) return jsonResponse({ error: "Invalid subscription" }, 400, {}, true);
        try {
          const u = new URL(endpoint);
          if (u.protocol !== "https:") return jsonResponse({ error: "HTTPS push endpoint required" }, 400, {}, true);
        } catch {
          return jsonResponse({ error: "Invalid endpoint URL" }, 400, {}, true);
        }
        await env.waz_analytics
          .prepare(
            `INSERT INTO subscriptions (endpoint, p256dh, auth, preferences_river, preferences_aqi, preferences_weather, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(endpoint) DO UPDATE SET
               p256dh = excluded.p256dh, auth = excluded.auth,
               preferences_river = excluded.preferences_river, preferences_aqi = excluded.preferences_aqi,
               preferences_weather = excluded.preferences_weather, created_at = excluded.created_at`
          )
          .bind(
            endpoint,
            keys.p256dh,
            keys.auth,
            preferences?.river ? 1 : 0,
            preferences?.aqi ? 1 : 0,
            preferences?.weather !== false ? 1 : 0,
            new Date().toISOString()
          )
          .run();
        return jsonResponse({ success: true }, 200, {}, true);
      }

      if (path === "/unsubscribe" && request.method === "POST") {
        if (!verifySameOrigin(request, url, true)) {
          return jsonResponse({ error: "Cross-origin request blocked." }, 403, {}, true);
        }
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        const endpoint = parsed.data?.endpoint;
        const authKey = parsed.data?.keys?.auth ?? parsed.data?.auth;
        if (!endpoint || !authKey) return jsonResponse({ error: "Invalid request" }, 400, {}, true);
        const stored = await env.waz_analytics.prepare("SELECT auth FROM subscriptions WHERE endpoint = ?").bind(endpoint).first();
        if (!stored) return jsonResponse({ success: true }, 200, {}, true);
        if (!(await timingSafeStringEqual(stored.auth, authKey))) return jsonResponse({ error: "Forbidden" }, 403, {}, true);
        await env.waz_analytics.prepare("DELETE FROM subscriptions WHERE endpoint = ?").bind(endpoint).run();
        return jsonResponse({ success: true }, 200, {}, true);
      }

      if (path === "/api/latest-notification" && request.method === "GET") {
        const row = await env.waz_analytics.prepare("SELECT title, message AS body, link, timestamp FROM notifications ORDER BY id DESC LIMIT 1").first();
        return jsonResponse(row || { title: "WaZWeather", body: "New weather update available.", link: "/" });
      }

      // 7. Hardened Analytics (Zero Raw PII + Admin-Gated GET)
      if (path === "/api/analytics") {
        if (request.method === "POST") {
          if (!verifySameOrigin(request, url, true)) {
            return jsonResponse({ error: "Cross-origin telemetry blocked." }, 403, {}, true);
          }
          const rlIp = await getClientIpHash(request, env, "ratelimit");
          const rl = await consumeRateLimit(env, `ip_an:${rlIp}`, 60, 60 * 1000, 60 * 1000);
          if (!rl.allowed) {
            return jsonResponse({ error: "Telemetry rate limited." }, 429, { "Retry-After": String(rl.retryAfterSec) }, true);
          }
          const parsed = await readJsonBody(request, 8192);
          if (!parsed.ok) return parsed.response;
          const payload = parsed.data;
          const cf = request.cf || {};
          const hashedIp = await getClientIpHash(request, env, "daily");
          await env.waz_analytics
            .prepare(
              `INSERT INTO analytics (timestamp, endpoint, latency_ms, status_code, client_ip, cf_city, cf_region, cf_country, pwa_installed, event_type, web_vitals_ttfb, web_vitals_fcp, user_uuid)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              new Date().toISOString(),
              truncate(payload.endpoint || path, 120),
              Number.isFinite(Number(payload.latency_ms)) ? Number(payload.latency_ms) : null,
              Number.isFinite(Number(payload.status_code)) ? Number(payload.status_code) : 200,
              hashedIp,
              cf.city || null,
              cf.region || null,
              cf.country || null,
              payload.pwa_installed ? 1 : 0,
              truncate(payload.event_type || "page_load", 60),
              Number.isFinite(Number(payload.web_vitals_ttfb)) ? Number(payload.web_vitals_ttfb) : null,
              Number.isFinite(Number(payload.web_vitals_fcp)) ? Number(payload.web_vitals_fcp) : null,
              truncate(payload.user_uuid || "", 64)
            )
            .run();
          return jsonResponse({ success: true }, 200, {}, true);
        }
        if (request.method === "GET") {
          const auth = await authenticateAdmin(request, env, ctx, url);
          if (!auth.ok) return auth.response;
          const { results } = await env.waz_analytics
            .prepare("SELECT id, timestamp, cf_city, cf_region, cf_country, pwa_installed, event_type, latency_ms, web_vitals_ttfb, web_vitals_fcp FROM analytics ORDER BY timestamp DESC LIMIT 100")
            .all();
          return jsonResponse(results || [], 200, {}, true);
        }
      }

      // 8. Fail-Closed Manual Cron Trigger (Dedicated CRON_SECRET, Constant-Time Compare)
      if (path === "/check-weather") {
        const provided = (request.headers.get("X-Cron-Secret") || "").trim();
        const expected = requireSecret(env, "CRON_SECRET");
        if (!provided || !(await timingSafeStringEqual(provided, expected))) {
          return jsonResponse({ error: "Unauthorized" }, 401, {}, true);
        }
        const dryRun = url.searchParams.get("dryRun") === "1";
        if (url.searchParams.get("sync") === "1" || dryRun) {
          const report = await runChecks(env, { dryRun });
          return jsonResponse(report, report.ok ? 200 : 500, {}, true);
        }
        ctx.waitUntil(runChecks(env, { dryRun: false }));
        return jsonResponse({ ok: true, triggered: new Date().toISOString() }, 200, {}, true);
      }

      // 9. Static Blazor WASM Assets + SPA Fallback
      try {
        const assetResp = await env.ASSETS.fetch(request);
        const headers = new Headers(assetResp.headers);
        for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
          if (!headers.has(k)) headers.set(k, v);
        }
        const ct = headers.get("Content-Type") || "";
        if (path === "/sw.js" || path === "/index.html" || path === "/" || ct.includes("text/html")) {
          headers.set("Cache-Control", "no-cache, no-store, must-revalidate");
        }
        // Keep index.html waz-build meta tag guaranteed in sync with APP_BUILD_VERSION (zero forced-reload drift)
        if (assetResp.ok && ct.includes("text/html")) {
          const html = await assetResp.text();
          const synced = html.replace(
            /<meta\s+name="waz-build"\s+content="[^"]*"\s*\/?>/i,
            `<meta name="waz-build" content="${APP_BUILD_VERSION}" />`
          );
          headers.delete("Content-Length");
          return new Response(synced, {
            status: assetResp.status,
            statusText: assetResp.statusText,
            headers,
          });
        }
        return new Response(assetResp.body, {
          status: assetResp.status,
          statusText: assetResp.statusText,
          headers,
        });
      } catch {
        return new Response("Not Found", { status: 404, headers: SECURITY_HEADERS });
      }
    } catch (err) {
      console.error("[worker] Unhandled error:", err?.message || err);
      const isMissingSecret = typeof err?.message === "string" && err.message.startsWith("Required Worker secret");
      return jsonResponse({ error: isMissingSecret ? "Service security configuration incomplete." : "Internal server error." }, isMissingSecret ? 503 : 500, {}, true);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      Promise.allSettled([
        runChecks(env, { dryRun: false }),
        warmDefaultBundle(env),
      ])
    );
  },
};

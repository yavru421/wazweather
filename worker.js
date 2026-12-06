// WaZWeather v6.1 — Production-Hardened Cloudflare Worker
// Features: Edge-Cached Telemetry Bundle, Dedicated Secrets (Zero Fallbacks), PBKDF2 + Server-Side Revocable Sessions,
// Account Lockout + D1 IP Rate Limiting, CSRF Origin Enforcement, Auth Audit Log, Secured /api/admin/* API, Idempotent Cron

const WORKER_VERSION = "v6.2-swr-bundle";
const APP_BUILD_VERSION = "20261205-230500";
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
  const state = await checkRateLimitBlocked(env, bucketKey);
  if (state.blocked) {
    return { allowed: false, retryAfterSec: state.retryAfterSec };
  }
  const row = state.row;
  if (!row || now - row.window_start >= windowMs) {
    await env.waz_analytics
      .prepare("INSERT OR REPLACE INTO rate_limits (bucket_key, count, window_start, blocked_until) VALUES (?, 1, ?, 0)")
      .bind(bucketKey, now)
      .run()
      .catch(() => {});
    return { allowed: true, remaining: maxHits - 1 };
  }
  const nextCount = row.count + 1;
  if (nextCount > maxHits) {
    const blockedUntil = now + blockMs;
    await env.waz_analytics
      .prepare("UPDATE rate_limits SET count = ?, blocked_until = ? WHERE bucket_key = ?")
      .bind(nextCount, blockedUntil, bucketKey)
      .run()
      .catch(() => {});
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil(blockMs / 1000)) };
  }
  await env.waz_analytics
    .prepare("UPDATE rate_limits SET count = ? WHERE bucket_key = ?")
    .bind(nextCount, bucketKey)
    .run()
    .catch(() => {});
  return { allowed: true, remaining: maxHits - nextCount };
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
    pruned: { notifications: 0, sessions: 0, rateLimits: 0 },
    error: null,
  };

  const WEATHER_URL = `https://api.open-meteo.com/v1/forecast?latitude=${DEFAULT_LAT}&longitude=${DEFAULT_LON}&current=temperature_2m,precipitation,weather_code,wind_gusts_10m&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,weather_code&timezone=America%2FChicago&wind_speed_unit=mph&precipitation_unit=inch&temperature_unit=fahrenheit`;
  const USGS_URL = "https://waterservices.usgs.gov/nwis/iv/?format=json&sites=05400760&parameterCd=00060,00065&siteStatus=all";
  const NWS_URL = `https://api.weather.gov/alerts/active?point=${DEFAULT_LAT},${DEFAULT_LON}`;

  try {
    const [wxRes, usgsRes, nwsRes] = await Promise.all([
      fetch(WEATHER_URL),
      fetch(USGS_URL).catch(() => null),
      fetch(NWS_URL, { headers: { "User-Agent": "WaZWeather-v6.1 (john@dondlingergc.com)" } }).catch(() => null),
    ]);

    const wx = await wxRes.json();
    const usgs = usgsRes ? await usgsRes.json().catch(() => null) : null;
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
    const hydro = parseUsgsHydrology(usgs);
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

      // Routine hygiene pruning
      const notifCutoff = now - 30 * 24 * 3600 * 1000;
      const sessionCutoffIso = new Date(now - 7 * 24 * 3600 * 1000).toISOString();
      const rlCutoff = now - 24 * 3600 * 1000;

      const [pNotif, pSess, pRl] = await Promise.all([
        env.waz_analytics.prepare("DELETE FROM notifications WHERE timestamp < ?").bind(notifCutoff).run().catch(() => null),
        env.waz_analytics.prepare("DELETE FROM sessions WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?").bind(sessionCutoffIso, sessionCutoffIso).run().catch(() => null),
        env.waz_analytics.prepare("DELETE FROM rate_limits WHERE window_start < ? AND blocked_until < ?").bind(rlCutoff, now).run().catch(() => null),
      ]);
      report.pruned = {
        notifications: pNotif?.meta?.changes || 0,
        sessions: pSess?.meta?.changes || 0,
        rateLimits: pRl?.meta?.changes || 0,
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

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  try {
    const res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

async function buildBundleJson(env, rLat, rLon) {
  const omUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${rLat}&longitude=${rLon}` +
    `&current=temperature_2m,apparent_temperature,relative_humidity_2m,dew_point_2m,precipitation,rain,snowfall,weather_code,cloud_cover,pressure_msl,wind_speed_10m,wind_direction_10m,wind_gusts_10m` +
    `&minutely_15=precipitation,rain,snowfall,temperature_2m,dew_point_2m,wind_gusts_10m` +
    `&forecast_minutely_15=12` +
    `&hourly=temperature_2m,apparent_temperature,relative_humidity_2m,dew_point_2m,precipitation_probability,precipitation,snowfall,weather_code,pressure_msl,cloud_cover,wind_speed_10m,wind_direction_10m,wind_gusts_10m,uv_index` +
    `&daily=weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset,uv_index_max,precipitation_sum,snowfall_sum,precipitation_probability_max,wind_gusts_10m_max` +
    `&forecast_days=7&timezone=auto&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch`;

  const aqiUrl = `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${rLat}&longitude=${rLon}&current=us_aqi,pm2_5`;
  const usgsUrl = `https://waterservices.usgs.gov/nwis/iv/?sites=05400760&parameterCd=00060,00065&format=json&period=P7D`;
  const nwsUrl = `https://api.weather.gov/alerts/active?point=${rLat},${rLon}`;
  const sbwUrl = `https://mesonet.agron.iastate.edu/geojson/sbw.geojson?states=WI`;
  const lsrUrl = `https://mesonet.agron.iastate.edu/geojson/lsr.geojson?states=WI`;

  const [omRes, aqiRes, usgsRes, nwsRes, sbwRes, lsrRes, fddRow] = await Promise.all([
    fetchJsonWithTimeout(omUrl),
    fetchJsonWithTimeout(aqiUrl),
    fetchJsonWithTimeout(usgsUrl),
    fetchJsonWithTimeout(nwsUrl, { headers: { "User-Agent": "WaZWeather-v6.2 (john@dondlingergc.com)" } }),
    fetchJsonWithTimeout(sbwUrl),
    fetchJsonWithTimeout(lsrUrl),
    env.waz_analytics.prepare("SELECT obs_date, cumulative_fdd, fdd_delta FROM daily_fdd ORDER BY obs_date DESC LIMIT 1").first().catch(() => null),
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
    airQuality: {
      usAqi: aqiRes?.current?.us_aqi ?? null,
      pm25: aqiRes?.current?.pm2_5 ?? null,
    },
    usgs: parseUsgsHydrology(usgsRes),
    fdd: fddRow
      ? { obsDate: fddRow.obs_date, cumulativeFdd: fddRow.cumulative_fdd, lastDelta: fddRow.fdd_delta }
      : { obsDate: null, cumulativeFdd: 0, lastDelta: 0 },
    alerts,
    sbwGeoJson: sbwRes || { type: "FeatureCollection", features: [] },
    lsrGeoJson: { type: "FeatureCollection", features: lsrFeatures },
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
  const d1Key = `${rLat},${rLon}`;
  const cacheKey = new Request(`https://wazweather-cache.internal/api/bundle?lat=${rLat}&lon=${rLon}`);
  const payloadJson = await buildBundleJson(env, rLat, rLon);
  await persistBundleSnapshot(env, caches.default, cacheKey, d1Key, payloadJson);
}

async function handleBundleRequest(request, env, ctx, lat, lon) {
  const rLat = Number(lat.toFixed(2));
  const rLon = Number(lon.toFixed(2));
  const d1Key = `${rLat},${rLon}`;
  const cacheKey = new Request(`https://wazweather-cache.internal/api/bundle?lat=${rLat}&lon=${rLon}`);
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

      await env.waz_analytics.prepare("DELETE FROM sessions WHERE user_id = ?").bind(target.id).run();
      await env.waz_analytics.prepare("DELETE FROM saved_locations WHERE user_id = ?").bind(target.id).run();
      await env.waz_analytics.prepare("DELETE FROM users WHERE id = ?").bind(target.id).run();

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
    const link = truncate(parsed.data.link || "/", 200) || "/";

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

    if (dryRun) {
      const counts = await env.waz_analytics
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM analytics WHERE timestamp < ?) AS analytics,
             (SELECT COUNT(*) FROM notifications WHERE timestamp < ?) AS notifications,
             (SELECT COUNT(*) FROM auth_audit_log WHERE timestamp < ?) AS audit_log,
             (SELECT COUNT(*) FROM sessions WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?) AS sessions,
             (SELECT COUNT(*) FROM rate_limits WHERE window_start < ? AND blocked_until < ?) AS rate_limits`
        )
        .bind(analyticsCutoffIso, notifCutoffMs, auditCutoffIso, sessionCutoffIso, sessionCutoffIso, rlCutoffMs, nowMs)
        .first();
      return jsonResponse({ ok: true, dryRun: true, wouldDelete: counts, retentionDays: { analyticsDays, notificationDays, auditDays } }, 200, {}, true);
    }

    const [rAnalytics, rNotifs, rAudit, rSessions, rRl] = await Promise.all([
      env.waz_analytics.prepare("DELETE FROM analytics WHERE timestamp < ?").bind(analyticsCutoffIso).run(),
      env.waz_analytics.prepare("DELETE FROM notifications WHERE timestamp < ?").bind(notifCutoffMs).run(),
      env.waz_analytics.prepare("DELETE FROM auth_audit_log WHERE timestamp < ?").bind(auditCutoffIso).run(),
      env.waz_analytics.prepare("DELETE FROM sessions WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?").bind(sessionCutoffIso, sessionCutoffIso).run(),
      env.waz_analytics.prepare("DELETE FROM rate_limits WHERE window_start < ? AND blocked_until < ?").bind(rlCutoffMs, nowMs).run(),
    ]);

    const deleted = {
      analytics: rAnalytics?.meta?.changes || 0,
      notifications: rNotifs?.meta?.changes || 0,
      auditLog: rAudit?.meta?.changes || 0,
      sessions: rSessions?.meta?.changes || 0,
      rateLimits: rRl?.meta?.changes || 0,
    };

    await logAudit(env, {
      eventType: "admin_prune",
      ...actor,
      detail: `Deleted analytics=${deleted.analytics} notifs=${deleted.notifications} audit=${deleted.auditLog} sessions=${deleted.sessions} rl=${deleted.rateLimits}`,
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

  return jsonResponse({ error: "Unknown admin endpoint." }, 404, {}, true);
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
          await logAudit(env, { eventType: "login_disabled", actorUserId: row.id, actorEmail: row.email, actorType: "user", ipHash, userAgent: ua, success: false, detail: "Account disabled" });
          return jsonResponse({ error: "This account has been disabled. Contact the administrator." }, 403, {}, true);
        }

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        if (row.locked_until && row.locked_until > nowIso) {
          const remainMin = Math.max(1, Math.ceil((Date.parse(row.locked_until) - nowMs) / 60000));
          await logAudit(env, { eventType: "login_locked", actorUserId: row.id, actorEmail: row.email, actorType: "user", ipHash, userAgent: ua, success: false, detail: `Locked (${remainMin}m left)` });
          return jsonResponse({ error: `Account temporarily locked due to repeated failed attempts. Try again in ${remainMin} min.` }, 423, {}, true);
        }

        const passwordOk = await verifyPassword(password, row.password_hash);
        if (!passwordOk) {
          const nextFails = (row.failed_login_attempts || 0) + 1;
          let lockUntilIso = null;
          let lockMinutes = 0;
          if (nextFails >= 10) lockMinutes = 24 * 60;
          else if (nextFails >= 8) lockMinutes = 60;
          else if (nextFails >= 5) lockMinutes = 15;

          if (lockMinutes > 0) {
            lockUntilIso = new Date(nowMs + lockMinutes * 60 * 1000).toISOString();
          }

          await env.waz_analytics
            .prepare("UPDATE users SET failed_login_attempts = ?, locked_until = ? WHERE id = ?")
            .bind(nextFails, lockUntilIso, row.id)
            .run();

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

          if (lockUntilIso) {
            return jsonResponse({ error: `Too many failed attempts. Account locked for ${lockMinutes} minutes.` }, 423, {}, true);
          }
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

        await env.waz_analytics
          .prepare("UPDATE users SET password_hash = ?, password_updated_at = ? WHERE id = ?")
          .bind(newHash, nowIso, auth.user.id)
          .run();

        // Revoke ALL existing sessions (including old current session) and rotate to a fresh session
        const rev = await env.waz_analytics
          .prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
          .bind(nowIso, auth.user.id)
          .run();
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
        if (isDefault) {
          await env.waz_analytics.prepare("UPDATE saved_locations SET is_default = 0 WHERE user_id = ?").bind(auth.user.id).run();
        }
        const id = crypto.randomUUID();
        await env.waz_analytics
          .prepare("INSERT INTO saved_locations (id, user_id, label, city_name, zip_code, lat, lon, is_default, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .bind(id, auth.user.id, label, cityName, zipCode || null, lat, lon, isDefault, new Date().toISOString())
          .run();
        return jsonResponse({ id, locations: await getUserLocations(env, auth.user.id) }, 201, {}, true);
      }

      if (path.startsWith("/api/locations/") && path.endsWith("/default") && request.method === "PUT") {
        if (!verifySameOrigin(request, url, true)) {
          return jsonResponse({ error: "Cross-origin request blocked." }, 403, {}, true);
        }
        const auth = await getAuthenticatedSession(request, env, ctx);
        if (!auth) return jsonResponse({ error: "Unauthorized" }, 401, {}, true);
        const id = path.slice("/api/locations/".length, -"/default".length);
        await env.waz_analytics.prepare("UPDATE saved_locations SET is_default = 0 WHERE user_id = ?").bind(auth.user.id).run();
        await env.waz_analytics.prepare("UPDATE saved_locations SET is_default = 1 WHERE id = ? AND user_id = ?").bind(id, auth.user.id).run();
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
        if (path === "/sw.js" || path === "/index.html" || path === "/") {
          const headers = new Headers(assetResp.headers);
          headers.set("Cache-Control", "no-cache, no-store, must-revalidate");
          return new Response(assetResp.body, {
            status: assetResp.status,
            statusText: assetResp.statusText,
            headers,
          });
        }
        return assetResp;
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

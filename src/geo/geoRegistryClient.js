const { getRedisClient } = require("../db/redisClient");
const { mapLimit } = require("../utils/parallel");
const { toRow, project } = require("./mapProfile");

// Reads the map profile (mapData) from the state's Geo Registry API. Two calls are involved:
//   1. a token call (user name + password -> a bearer token that lasts about a day), and
//   2. a geometry call (village LGD code + survey number -> geometry and centroid).
// The URLs differ from state to state, so everything is set in .env:
//   GEO_REGISTRY_TOKEN_URL, GEO_REGISTRY_API_URL, GEO_REGISTRY_USERNAME, GEO_REGISTRY_PASSWORD   (all four are needed)
//   GEO_REGISTRY_TIMEOUT_MS=8000            how long one call may take
//   GEO_REGISTRY_CACHE_TTL_SECONDS=86400    how long a geometry is remembered in Redis (0 = do not remember)
//   MAX_PARALLEL_GEO_CALLS=5                how many geometry calls one request may have in flight
// The token is remembered in Redis until shortly before it expires, and renewed once if the registry refuses it.
class GeoRegistryError extends Error {
  constructor(message) {
    super(message);
    this.name = "GeoRegistryError";
    this.code = "GEO_REGISTRY_UNAVAILABLE";
    this.httpStatus = 502;
  }
}

function wholeNumber(value, fallback, min) {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

// Read at every call (not once at start) so a change in .env needs only a restart, and tests can set it freely.
function settings() {
  return {
    tokenUrl: (process.env.GEO_REGISTRY_TOKEN_URL || "").trim(),
    apiUrl: (process.env.GEO_REGISTRY_API_URL || "").trim(),
    user: process.env.GEO_REGISTRY_USERNAME || "",
    password: process.env.GEO_REGISTRY_PASSWORD || "",
    timeoutMs: wholeNumber(process.env.GEO_REGISTRY_TIMEOUT_MS, 8000, 1),
    cacheTtl: wholeNumber(process.env.GEO_REGISTRY_CACHE_TTL_SECONDS, 86400, 0),
    maxParallel: wholeNumber(process.env.MAX_PARALLEL_GEO_CALLS, 5, 1),
  };
}

function isConfigured() {
  const s = settings();
  return Boolean(s.tokenUrl && s.apiUrl && s.user && s.password);
}

function startupLine() {
  if (!isConfigured()) return "  Geo registry (mapData): NOT configured -- services with a mapData profile will be refused (set GEO_REGISTRY_*)";
  let host = "configured";
  try { host = new URL(settings().apiUrl).host; } catch (e) { /* shown as just configured */ }
  return `  Geo registry (mapData): ${host}`;
}

// One HTTP call that gives up after timeoutMs. Network errors and timeouts become a GeoRegistryError whose message never
// carries the URL or the credentials.
async function timedFetch(url, options, timeoutMs, what) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    throw new GeoRegistryError(err.name === "AbortError" ? `${what} timed out after ${timeoutMs} ms` : `${what} could not be reached (${err.cause?.code || err.message})`);
  } finally {
    clearTimeout(timer);
  }
}

const TOKEN_KEY = "dpe:geo:token";
let tokenInFlight = null; // one token call at a time, however many requests need a token together

// Seconds to remember a token: until 5 minutes before its own expiry (the "exp" inside it), at least 60 s; an hour if it
// carries no readable expiry.
function ttlFromToken(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    const left = Number(payload.exp) - Math.floor(Date.now() / 1000) - 300;
    return Number.isFinite(left) ? Math.max(60, left) : 3600;
  } catch (e) {
    return 3600;
  }
}

async function requestNewToken(s) {
  const res = await timedFetch(s.tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "*/*" },
    body: JSON.stringify({ userName: s.user, userPassword: s.password }),
  }, s.timeoutMs, "the geo registry token call");
  const body = await res.json().catch(() => null);
  const token = body?.data?.token;
  if (!res.ok || !token) throw new GeoRegistryError(`the geo registry did not give a token (HTTP ${res.status})`);
  return token;
}

async function getToken(forceNew) {
  const redis = await getRedisClient();
  if (!forceNew) {
    const cached = await redis.get(TOKEN_KEY);
    if (cached) return cached;
  }
  if (!tokenInFlight) {
    tokenInFlight = (async () => {
      try {
        const token = await requestNewToken(settings());
        await redis.set(TOKEN_KEY, token, { EX: ttlFromToken(token) });
        return token;
      } finally {
        tokenInFlight = null;
      }
    })();
  }
  return tokenInFlight;
}

// The raw rows of one village + survey number (before the service's attribute list is applied). Remembered in Redis.
async function fetchRows(villageLgdCode, surveyNumber) {
  const s = settings();
  const redis = await getRedisClient();
  const key = `dpe:geo:geometry:${villageLgdCode}:${encodeURIComponent(surveyNumber)}`;
  if (s.cacheTtl > 0) {
    const hit = await redis.get(key);
    if (hit) return JSON.parse(hit);
  }
  let token = await getToken(false);
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await timedFetch(s.apiUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "*/*" },
      body: JSON.stringify({ villageLgdCode: Number(villageLgdCode), surveyNumber: String(surveyNumber) }),
    }, s.timeoutMs, "the geo registry geometry call");
    if (res.status === 401 && attempt === 1) { // an expired or revoked token: renew it once and try again
      token = await getToken(true);
      continue;
    }
    if (res.status === 404) return [];
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new GeoRegistryError(`the geo registry geometry call failed (HTTP ${res.status})`);
    if (!body || !Array.isArray(body.data)) {
      if (body && body.code === 404) return [];
      throw new GeoRegistryError("the geo registry geometry call returned an unexpected answer");
    }
    const rows = body.data.map(toRow);
    if (s.cacheTtl > 0 && rows.length > 0) await redis.set(key, JSON.stringify(rows), { EX: s.cacheTtl });
    return rows;
  }
  throw new GeoRegistryError("the geo registry refused the token twice");
}

// Map rows for a list of { villageLgdCode, surveyNumber } pairs, each pair asked once, up to MAX_PARALLEL_GEO_CALLS at a
// time, in the order the pairs were given. Only the listed attributes are returned.
async function fetchMapRows(pairs, attributes) {
  const seen = new Set();
  const unique = pairs.filter((p) => {
    const id = `${p.villageLgdCode}|${p.surveyNumber}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const parts = await mapLimit(unique, settings().maxParallel, (p) => fetchRows(p.villageLgdCode, p.surveyNumber));
  return project(parts.flat(), attributes);
}

module.exports = { GeoRegistryError, isConfigured, startupLine, fetchMapRows };

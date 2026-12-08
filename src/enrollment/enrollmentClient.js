const { toRow, project } = require('./enrollmentProfile');

// Reads the enrollment details (profile enrollmentDetails) from the state's Farmer Registry API:
//   POST <ENROLLMENT_API_URL>   headers: x-api-key, Referer      body: { state_lgd_code, hash_aadhaar }
// One deployment serves one state, so the URL is a setting of this deployment (.env), like the Geo Registry:
//   ENROLLMENT_API_URL=https://<state farmer registry>/.../agristack/v1/api/farmerRegistry/getFarmerStatus
//   ENROLLMENT_API_KEY=<the state's API key>
//   ENROLLMENT_REFERER=https://<state farmer registry host>      (optional; default: the host of the URL)
//   ENROLLMENT_TIMEOUT_MS=8000
// Nothing from the request is remembered or logged: an Aadhaar hash is personal data, so no cache, and no message
// below carries the hash, the URL or the key.
class EnrollmentApiError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EnrollmentApiError';
    this.code = 'ENROLLMENT_API_UNAVAILABLE';
    this.httpStatus = 502;
  }
}

function settings() {
  const url = (process.env.ENROLLMENT_API_URL || '').trim();
  let referer = (process.env.ENROLLMENT_REFERER || '').trim();
  if (!referer && url) {
    try { referer = new URL(url).origin; } catch (e) { /* the call will fail with a clear message */ }
  }
  const t = Number(process.env.ENROLLMENT_TIMEOUT_MS);
  return {
    url,
    key: process.env.ENROLLMENT_API_KEY || '',
    referer,
    timeoutMs: Number.isInteger(t) && t >= 1 ? t : 8000,
  };
}

const isConfigured = () => {
  const s = settings();
  return Boolean(s.url && s.key);
};

function startupLine() {
  if (!isConfigured()) return '  Enrollment API (enrollmentDetails): NOT configured -- services with an enrollmentDetails profile will be refused (set ENROLLMENT_API_*)';
  let host = 'configured';
  try { host = new URL(settings().url).host; } catch (e) { /* shown as just configured */ }
  return `  Enrollment API (enrollmentDetails): ${host}`;
}

// The state this deployment serves, or '' when STATE_LGD_CODE is not set.
const deploymentState = () => (process.env.STATE_LGD_CODE || '').trim();

// The enrollment rows for one Aadhaar hash (zero or one), with only the listed attributes.
async function fetchEnrollmentRows(stateLgdCode, hashAadhaar, attributes) {
  const s = settings();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), s.timeoutMs);
  let res;
  try {
    res = await fetch(s.url, {
      method: 'POST',
      headers: { 'x-api-key': s.key, Referer: s.referer, 'Content-Type': 'application/json', Accept: '*/*' },
      body: JSON.stringify({ state_lgd_code: String(stateLgdCode), hash_aadhaar: String(hashAadhaar) }),
      signal: controller.signal,
    });
  } catch (err) {
    throw new EnrollmentApiError(err.name === 'AbortError' ? `the enrollment API timed out after ${s.timeoutMs} ms` : `the enrollment API could not be reached (${err.cause?.code || 'network error'})`);
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 404) return [];
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new EnrollmentApiError(`the enrollment API call failed (HTTP ${res.status})`);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new EnrollmentApiError('the enrollment API returned an unexpected answer');
  const row = toRow(body);
  // An answer with none of the four fields means no enrollment was found.
  if (Object.values(row).every((v) => v === null)) return [];
  return project([row], attributes);
}

module.exports = { EnrollmentApiError, isConfigured, startupLine, deploymentState, fetchEnrollmentRows };

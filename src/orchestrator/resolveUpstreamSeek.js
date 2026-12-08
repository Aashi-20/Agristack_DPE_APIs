const crypto = require('crypto');
const fetch = require('node-fetch');
const { v4: uuidv4 } = require('uuid');
const { isSenderMappedToService } = require('../config/senderServiceMap');
const { getAiuPublicKey } = require('../encryption/keyRegistry');
const { encryptForAiu, toPemPublicKey } = require('../encryption/envelopeEncrypt');
const { parseRequestAttributes } = require('./resolveLookupSeek');
const { errorBody } = require('../utils/apiError');

// UPSTREAM SERVICES: answer a request by calling another API and returning what it
// says, encrypted -- instead of querying our own database. Defined entirely in the
// database, so another service like this is rows, not code.
//
// A service is an upstream service when its aiu_service_config row has a non-empty
// upstream_config, a small JSON object:
//     {"url": "https://host/path",          required; the API to call (POST, JSON)
//      "auth": "forward",                   optional; how to authenticate to it:
//                                             "forward"   send the caller's own bearer token (default)
//                                             "env:NAME"  send the token held in server variable NAME
//                                             "none"      send no Authorization header
//      "timeoutMs": 15000}                  optional; 1000..60000, default 15000
// Everything else about the service uses the tables that already exist:
//     aiu_sender_service_map  who may call it
//     aiu_public_key          the public key the answer is encrypted with, per sender
//     request_attributes      (same row as upstream_config) the query_param fields it
//                             accepts; if empty, no checking
//
// What is sent upstream: the caller's request, exactly as received. What comes back: the
// upstream's whole JSON answer, encrypted with the public key REGISTERED for the calling
// sender (aiu_public_key) and returned inside our usual envelope. The caller does not
// choose the key -- nothing in the request can redirect the data to another key -- and a
// response is NEVER returned in plaintext.
function isUpstreamService(config) {
  return typeof config?.upstream === 'string' && config.upstream.trim() !== '';
}

const DEFAULT_TIMEOUT_MS = 15000;

function parseUpstream(raw) {
  let cfg;
  try { cfg = JSON.parse(raw); } catch { return { problem: 'upstream_config is not valid JSON' }; }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { problem: 'upstream_config must be a JSON object' };
  let url;
  try { url = new URL(cfg.url); } catch { return { problem: 'upstream_config.url is missing or not a valid URL' }; }
  if (!['http:', 'https:'].includes(url.protocol)) return { problem: 'upstream_config.url must start with http:// or https://' };
  const auth = cfg.auth === undefined ? 'forward' : cfg.auth;
  if (!(auth === 'forward' || auth === 'none' || (typeof auth === 'string' && /^env:[A-Za-z_]\w*$/.test(auth)))) {
    return { problem: 'upstream_config.auth must be "forward", "none" or "env:<VARIABLE_NAME>"' };
  }
  const timeoutMs = cfg.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : Number(cfg.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) {
    return { problem: 'upstream_config.timeoutMs must be a number from 1000 to 60000' };
  }
  return { url: cfg.url, auth, timeoutMs };
}

function normalizeQueryParam(queryParam) {
  if (Array.isArray(queryParam)) {
    const obj = {};
    for (const { field, value } of queryParam) obj[field] = value;
    return obj;
  }
  return queryParam && typeof queryParam === 'object' ? queryParam : {};
}

const unique = (list) => [...new Set(list)].sort();

// context: { authorization } (the caller's Authorization header; absent on async) and apiMode.
async function resolveUpstreamSeek(requestBody, config, context = {}) {
  const { header, message } = requestBody;
  const serviceId = message?.seek_request?.service_id;
  const senderId = header.sender_id;

  function fail(httpStatus, code, msg) {
    return {
      httpStatus,
      body: {
        header: { ...header, status: 'failed', status_reason_code: code },
        message: { transaction_id: message.transaction_id },
        error: errorBody(code, msg),
      },
    };
  }

  // 1. Same sender -> service authorization as every other flow, and first.
  if (!(await isSenderMappedToService(senderId, serviceId))) {
    return fail(403, 'SENDER_NOT_MAPPED_TO_SERVICE', `sender_id '${senderId}' is not authorized to use service_id '${serviceId}'.`);
  }

  // 2. Is the service itself set up sensibly?
  const up = parseUpstream(config.upstream);
  const attr = { names: [], problems: [] };
  for (const list of Object.values(config.requestAttributes || {})) {
    const parsed = parseRequestAttributes(list);
    attr.names.push(...parsed.mappings.map((m) => m.requestField));
    attr.problems.push(...parsed.problems);
  }
  const problems = [...(up.problem ? [up.problem] : []), ...attr.problems];
  if (problems.length) {
    console.error(`[upstream] service_id=${serviceId} is misconfigured: ${problems.join('; ')}`);
    return fail(500, 'SERVICE_MISCONFIGURED', `service_id '${serviceId}' is not set up correctly: ${problems.join('; ')}. Check aiu_service_config.`);
  }

  // 3. Validate query_param against request_attributes (if the service defines any).
  const qp = normalizeQueryParam(message.seek_request.query_param);
  const accepted = unique(attr.names);
  if (accepted.length) {
    const unknown = Object.keys(qp).filter((k) => !accepted.includes(k));
    if (unknown.length) {
      return fail(400, 'INVALID_INPUT', `Unknown query_param field(s): ${unknown.join(', ')}. This service accepts: ${accepted.join(', ')}.`);
    }
    const missing = accepted.filter((f) => qp[f] === undefined || qp[f] === null || String(qp[f]).trim() === '');
    if (missing.length) {
      return fail(400, 'MISSING_INPUT', `query_param must include ${accepted.join(', ')} (missing: ${missing.join(', ')}).`);
    }
  }

  // 4. The key that encrypts the answer: the one REGISTERED for this sender. Settled (and
  //    checked to be usable) BEFORE calling upstream, so we never fetch data we could not
  //    then return. A missing or unusable key is a setup problem the caller cannot fix by
  //    changing the request, so it is reported as such (and the detail is logged, not sent).
  const publicKey = await getAiuPublicKey(senderId);
  if (!publicKey) {
    console.error(`[upstream] service_id=${serviceId}: no public key is registered for sender_id=${senderId}.`);
    return fail(500, 'SERVICE_MISCONFIGURED', `No public key is registered for sender_id '${senderId}', so this service cannot return its data. Contact AgriStack.`);
  }
  try {
    crypto.createPublicKey(toPemPublicKey(publicKey));
  } catch (err) {
    console.error(`[upstream] service_id=${serviceId}: the public key registered for sender_id=${senderId} is not usable: ${err.message}`);
    return fail(500, 'SERVICE_MISCONFIGURED', `The public key registered for sender_id '${senderId}' could not be used. Contact AgriStack.`);
  }

  // 5. Authentication towards the upstream API.
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (up.auth === 'forward') {
    if (!context.authorization) {
      return fail(400, 'UNSUPPORTED_MODE', 'This service forwards the caller\'s access token, so it can only be called through the synchronous API.');
    }
    headers.Authorization = context.authorization;
  } else if (up.auth.startsWith('env:')) {
    const name = up.auth.slice(4);
    if (!process.env[name]) {
      console.error(`[upstream] service_id=${serviceId}: server variable ${name} (upstream_config.auth) is not set.`);
      return fail(500, 'SERVICE_MISCONFIGURED', `service_id '${serviceId}' is not set up correctly: the server variable named in upstream_config.auth is not set.`);
    }
    headers.Authorization = /^Bearer /i.test(process.env[name]) ? process.env[name] : `Bearer ${process.env[name]}`;
  }

  // 6. Call the upstream API (with a timeout: an unreachable host must fail fast, not hang).
  const target = new URL(up.url);
  console.log(`[upstream] service_id=${serviceId} -- calling ${target.host}${target.pathname} (auth: ${up.auth === 'forward' || up.auth === 'none' ? up.auth : 'env'}, timeout ${up.timeoutMs} ms)`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), up.timeoutMs);
  const startedAt = Date.now();
  let status; let text;
  try {
    const res = await fetch(up.url, { method: 'POST', headers, body: JSON.stringify(requestBody), signal: controller.signal });
    status = res.status;
    text = await res.text();
  } catch (err) {
    const why = err.name === 'AbortError' ? `timed out after ${up.timeoutMs} ms` : err.message;
    console.error(`[upstream] service_id=${serviceId} FAILED after ${Date.now() - startedAt} ms: ${why}`);
    return fail(502, 'UPSTREAM_ERROR', `Could not reach the upstream service: ${why}`);
  } finally {
    clearTimeout(timer);
  }
  if (status < 200 || status >= 300) {
    console.error(`[upstream] service_id=${serviceId} answered ${status} after ${Date.now() - startedAt} ms`);
    return fail(502, 'UPSTREAM_ERROR', `The upstream service responded ${status}: ${String(text).slice(0, 200)}`);
  }
  let upstreamBody;
  try {
    upstreamBody = JSON.parse(text);
  } catch {
    return fail(502, 'UPSTREAM_ERROR', 'The upstream service did not return valid JSON.');
  }
  console.log(`[upstream] service_id=${serviceId} answered ${status} in ${Date.now() - startedAt} ms -- encrypting the whole response for sender ${senderId}.`);

  // 7. Encrypt the upstream's whole answer and return it in our usual envelope.
  let envelope;
  try {
    envelope = encryptForAiu(upstreamBody, publicKey);
  } catch (err) {
    console.error(`[upstream] service_id=${serviceId}: encryption failed: ${err.message}`);
    return fail(500, 'SERVICE_MISCONFIGURED', `The public key registered for sender_id '${senderId}' could not be used. Contact AgriStack.`);
  }
  const farmerIds = qp.farmerId ? [String(qp.farmerId)] : [];
  return {
    httpStatus: 200,
    body: {
      header: {
        completed_count: 1,
        is_msg_encrypted: true,
        message_id: uuidv4(),
        message_ts: new Date().toISOString(),
        // Echoed exactly as the caller sent them -- not swapped.
        receiver_id: header.receiver_id,
        sender_id: header.sender_id,
        status: 'succeed',
        status_reason_code: 'NA',
        total_count: 1,
        version: header.version,
      },
      message: {
        transaction_id: message.transaction_id,
        encrypted_data: envelope.encryptedData,
        encrypted_key: envelope.encryptedKey,
        iv: envelope.iv,
        auth_tag: envelope.authTag,
        encryption_alg: envelope.algorithm,
      },
      signature: '',
    },
    // The audit trail records THAT a response was shared and with whom, not its content:
    // the upstream's payload is not copied into our logs.
    auditMeta: {
      farmerIds,
      sharedData: ['upstreamResponse'],
      recordCount: 1,
      farmerPayloads: farmerIds.map((id) => ({ frCentralId: id, payload: { upstreamService: serviceId } })),
    },
  };
}

module.exports = { resolveUpstreamSeek, isUpstreamService, parseUpstream };

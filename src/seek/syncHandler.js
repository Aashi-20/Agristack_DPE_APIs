const { resolveAndPublishSeek } = require('../telemetry/resolveAndPublish');
const { isDuplicateTransaction } = require('../orchestrator/transactionDedup');
const { getAiuPublicKey } = require('../encryption/keyRegistry');
const { encryptForAiu } = require('../encryption/envelopeEncrypt');
const { shouldEncrypt } = require('../encryption/policy');
const { sendError } = require('../utils/apiError');
const { validateRequestHeader } = require('../utils/validateRequestHeader');

// Envelope-encrypts message.seek_response (the actual farmer data) in place,
// when encryption/policy.js says this door should: the gateway door does
// (unless GATEWAY_RESPONSE_ENCRYPTION=false), the direct door never does.
// Header/status metadata stays plaintext -- only the sensitive payload is
// protected. When encryption IS due, this deliberately FAILS (rather than
// silently falling back to plaintext) if the requesting AIU has no registered
// public key -- sending plaintext by accident would defeat the point.
async function maybeEncryptResponse(body, senderId, { isGateway = false } = {}) {
  // A response can already be fully encrypted before this runs -- the
  // SD-JWT flow (resolveSdjwtSeek.js) always encrypts, unconditionally,
  // using a public key supplied IN THE REQUEST rather than the AIU's
  // registered key. Re-encrypting it here (or worse, encrypting the
  // now-absent seek_response and silently dropping the real payload)
  // would be wrong, so any response that already carries encrypted_data
  // is left untouched.
  if (body.message.encrypted_data) {
    return body;
  }
  if (!shouldEncrypt({ isGateway })) {
    return body;
  }

  console.log(`[encryption] Beginning response encryption for sender_id=${senderId}.`);
  console.log(`[encryption] Looking up registered public key for sender_id=${senderId}...`);
  const publicKey = await getAiuPublicKey(senderId);
  if (!publicKey) {
    throw new Error(`No public key registered for sender_id=${senderId} -- cannot encrypt response. Register one in aiu_public_key (needed for every call that comes through the central gateway while GATEWAY_RESPONSE_ENCRYPTION is on).`);
  }
  console.log('[encryption] Public key found. Handing off to envelopeEncrypt...');

  const envelope = encryptForAiu(body.message.seek_response, publicKey);
  console.log(`[encryption] Done -- response payload replaced with encrypted envelope (${envelope.algorithm}).`);

  // The response header carries whatever is_msg_encrypted value the AIU
  // sent in their REQUEST (normally false, since the request itself isn't
  // encrypted) -- it's never automatically correct for the outgoing
  // response until set here, now that we actually know encryption happened.
  body.header.is_msg_encrypted = true;

  delete body.message.seek_response;
  body.message.encrypted_data = envelope.encryptedData;
  body.message.encrypted_key = envelope.encryptedKey;
  body.message.iv = envelope.iv;
  body.message.auth_tag = envelope.authTag;
  body.message.encryption_alg = envelope.algorithm;

  return body;
}

// v2: synchronous. Resolve the request and send the full on-seek response
// back as the HTTP response itself -- no acknowledgment, no callback.
//
// One implementation, two doors (see index.js):
//   - direct:  /dpe/v2/seek           -- never encrypted
//   - gateway: /dpe/internal/v2/seek  -- encrypted unless GATEWAY_RESPONSE_ENCRYPTION=false
function buildSyncHandler({ isGateway = false } = {}) {
  const tag = isGateway ? '[seek][SYNC][gateway]' : '[seek][SYNC]';

  return async function handleSync(req, res) {
    const { header, message } = req.body;
    const transactionId = message?.transaction_id;
    console.log(`${tag} Received request: transaction_id=${transactionId}, service_id=${message?.seek_request?.service_id}`);

    const headerError = validateRequestHeader(header);
    if (headerError) {
      return sendError(res, 400, headerError.code, headerError.message);
    }

    if (!transactionId) {
      return sendError(res, 400, 'MISSING_TRANSACTION_ID', 'message.transaction_id is required');
    }

    if (await isDuplicateTransaction(transactionId)) {
      console.log(`${tag} Rejected: duplicate transaction_id=${transactionId}`);
      return sendError(res, 409, 'DUPLICATE_TRANSACTION_ID', `transaction_id '${transactionId}' has already been used. transaction_id must be unique per request.`);
    }

    try {
      const { httpStatus, body } = await resolveAndPublishSeek(req.body, 'SYNC', req.originalUrl, { authorization: req.headers?.authorization });

      if (httpStatus === 200) {
        await maybeEncryptResponse(body, header.sender_id, { isGateway });
      }

      console.log(`${tag} Completed: transaction_id=${transactionId}, httpStatus=${httpStatus}`);

      // Every error on the synchronous API has one shape -- {"error": {"code",
      // "message"}} -- whichever layer found the problem. The resolvers build
      // failures as a full on-seek envelope (header + message + error); that
      // envelope is needed for the ASYNC callback (the AIU matches it to its
      // request by transaction_id) but not here, where the HTTP status and the
      // request itself already say what this answers. sendError is the same
      // helper every other error uses, so the shape can't drift apart again.
      if (httpStatus !== 200) {
        const e = body?.error;
        return sendError(res, httpStatus, e?.code || 'INTERNAL_ERROR', e?.message || 'The request could not be completed.');
      }
      return res.status(httpStatus).json(body);
    } catch (err) {
      console.error(`${tag} Error: transaction_id=${transactionId}:`, err.message);
      return sendError(res, 500, 'INTERNAL_ERROR', err.message);
    }
  };
}

const handleSyncSeek = buildSyncHandler();
const handleGatewaySyncSeek = buildSyncHandler({ isGateway: true });

module.exports = { handleSyncSeek, handleGatewaySyncSeek };

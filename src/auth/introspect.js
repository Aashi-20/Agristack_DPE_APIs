const fetch = require('node-fetch');
const { fetchServiceToken } = require('./tokenClient');
const { beginCall, endCall } = require('./introspectStats');

// Asks the Network Manager whether an AIU's bearer token is valid for the
// entity_id it claims. entity_id is the sender_id from the seek request's
// own header -- i.e. "prove this token belongs to the sender you say it does."
async function introspectToken(incomingToken, entityId) {
  if (!process.env.NM_INTROSPECT_URL) {
    throw new Error('NM_INTROSPECT_URL must be set in .env to verify tokens against the Network Manager.');
  }

  const serviceToken = await fetchServiceToken();

  // From here on it is a real call to the introspect API, so it is counted and logged (see introspectStats.js).
  const call = beginCall();
  let res;
  let result;
  try {
    res = await fetch(process.env.NM_INTROSPECT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${serviceToken}`,
      },
      body: JSON.stringify({ token: incomingToken, entity_id: entityId }),
    });
    result = await res.json();
  } catch (err) {
    const failed = endCall(call, false);
    console.error(`[auth] Introspect API call #${failed.number} FAILED after ${failed.ms} ms: ${err.message} | calls since start: ${failed.total}, in the last 60 s: ${failed.lastMinute}`);
    throw err;
  }
  const done = endCall(call, res.ok);
  console.log(`[auth] Introspect API call #${done.number} finished in ${done.ms} ms (HTTP ${res.status}, is_valid=${result && result.is_valid}) | calls since start: ${done.total}, in the last 60 s: ${done.lastMinute}`);
  return result;
}

module.exports = { introspectToken };

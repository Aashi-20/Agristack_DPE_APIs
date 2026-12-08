const { getRedisClient } = require('../db/redisClient');

// Enforces that each seek request's message.transaction_id is unique.
//
// REDIS is the only gatekeeper: key "dpe:seek:transaction:<transaction_id>",
// set via SET ... NX EX in ONE atomic Redis command -- "set this only if it
// doesn't already exist, and auto-expire it after TRANSACTION_DEDUP_TTL_MS
// (default 48h)." Because this is a single atomic operation (not a
// separate check-then-insert), two requests with the identical
// transaction_id arriving at the exact same instant can never both pass --
// whichever's SET actually lands first "wins" the key, and the other's SET
// fails immediately, deterministically. This is the same idempotency-key
// pattern used by payment processors like Stripe.
//
// The TTL is a deliberate choice: duplicate-submission protection only needs
// to matter for a reasonable replay window, not forever.
//
// Nothing is written to ClickHouse any more (removed in 1.7.4): the permanent
// copy of every transaction_id that used to be inserted here was never read by
// anything, and cost one small insert per request. The table
// dpe_data_sharing.seek_transaction_dedup is therefore no longer written to.
const TTL_SECONDS = Math.ceil(Number(process.env.TRANSACTION_DEDUP_TTL_MS || 48 * 60 * 60 * 1000) / 1000);

function keyFor(transactionId) {
  return `dpe:seek:transaction:${transactionId}`;
}

// Returns true if this transaction_id was ALREADY used (reject it) --
// false if it's new (and it's now recorded, atomically, as part of this
// same call -- there's no separate "record" step to forget to call).
async function isDuplicateTransaction(transactionId) {
  const redis = await getRedisClient();
  const result = await redis.set(keyFor(transactionId), '1', { NX: true, EX: TTL_SECONDS });
  const isNew = result !== null; // node-redis returns null when NX prevented the SET

  if (isNew) {
    console.log(`[redis] Recorded new transaction_id=${transactionId} (NX, TTL ${TTL_SECONDS}s)`);
  } else {
    console.log(`[redis] transaction_id=${transactionId} already exists -- rejecting as duplicate.`);
  }

  return !isNew;
}

module.exports = { isDuplicateTransaction };

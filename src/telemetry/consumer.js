const { createKafkaClient } = require('../kafka/client');
const { SEEK_PROCESSED_TOPIC } = require('../kafka/topics');
const { ensureTopicsExist } = require('../kafka/ensureTopics');
const { DATA_SHARING_DB } = require('../db/dataSharingDb');
const clickhouse = require('../db/clickhouse');

// Matches the *_dist naming convention used elsewhere in this project when
// writing through a Distributed table (the default). Set to '' in .env if
// you're using the single-node DDL variant (plain table names, no
// Distributed wrapper) from clickhouse/telemetry_tables.sql.
const TABLE_SUFFIX = process.env.TELEMETRY_TABLE_SUFFIX ?? '_dist';

// BATCH WRITES (1.7.5). Events are collected and written with ONE insert per table for the whole batch, instead of one
// insert per row. Settings (all optional; a value that is not a whole number >= 1 falls back to the default):
//   TELEMETRY_BATCH_SIZE=500          events collected before a write; each table then gets ONE insert for the whole batch
//   TELEMETRY_BATCH_MAX_WAIT_MS=5000  longest an event waits in memory before it is written, when the batch is not full
//   TELEMETRY_INSERT_RETRIES=5        attempts for a failing insert (1 s, 2 s, 4 s ... apart) before one-by-one fallback
function intFrom(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}
const BATCH_SIZE = intFrom(process.env.TELEMETRY_BATCH_SIZE, 500);
const BATCH_MAX_WAIT_MS = intFrom(process.env.TELEMETRY_BATCH_MAX_WAIT_MS, 5000);
const INSERT_RETRIES = intFrom(process.env.TELEMETRY_INSERT_RETRIES, 5);
const RETRY_BASE_DELAY_MS = 1000;
const RETRY_MAX_DELAY_MS = 30000;

// ClickHouse's DateTime64 columns expect a very specific text format:
// 'YYYY-MM-DD HH:MM:SS.mmm' -- space separator, no 'T', no timezone
// letter/offset. JavaScript's ISO strings (both the AIU's own
// "...+05:30"-style timestamps and our own new Date().toISOString(), which
// ends in "Z") don't match that, and ClickHouse's fast DateTime64 parser
// gets confused mid-string when it hits 'T' or a timezone suffix where it
// expected the value to already be ending -- that's the exact cause of
// "Cannot parse input: expected '\"' before: '+05:30'...". Converting
// everything through this first avoids it regardless of which source format
// the original timestamp came in as.
function toClickHouseDateTime64(isoString) {
  if (!isoString) return null;
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().replace('T', ' ').replace('Z', '');
}

// The rows one event produces. These are the same rows, with the same fields, that were inserted one by one before.
function responseLogRow(event) {
  return {
    eventId: event.eventId,
    requestId: event.requestId,
    transaction_id: event.correlationId,
    apiMode: event.apiMode,
    aiuId: event.request.aiuId,
    aipId: event.request.aipId,
    purposeCode: event.request.purposeCode,
    requestedData: event.request.requestedData,
    requestTimestamp: toClickHouseDateTime64(event.request.requestTimestamp),
    status: event.response.status,
    httpCode: event.response.httpCode,
    errorCode: event.response.errorCode,
    farmerCount: event.sharing.farmerCount,
    recordCount: event.sharing.recordCount,
    durationMs: event.timing.durationMs,
    responseSentAt: toClickHouseDateTime64(event.timing.responseSentAt),
  };
}

function farmerRows(event) {
  // Only log actual successful sharing -- per the design doc: "Create farmer
  // transparency entries only when data was actually shared."
  if (event.response.status !== 'SUCCESS' || !event.sharing.farmerIds?.length) return [];

  // farmerPayloads carries the actual returned data per farmer (real
  // values, not just field names) -- looked up by frCentralId so each row
  // gets its own matching payload, not a shared/duplicated one.
  const payloadByFarmer = new Map(
    (event.sharing.farmerPayloads || []).map((p) => [p.frCentralId, p.payload])
  );

  return event.sharing.farmerIds.map((frCentralId) => ({
    eventId: event.eventId,
    requestId: event.requestId,
    frCentralId,
    aiuId: event.request.aiuId,
    aipId: event.request.aipId,
    purposeCode: event.request.purposeCode,
    sharedData: event.sharing.sharedData,
    sharedPayload: JSON.stringify(payloadByFarmer.get(frCentralId) || null),
    status: event.response.status,
    sharedAt: toClickHouseDateTime64(event.timing.responseSentAt),
  }));
}

function telemetryRow(event) {
  return {
    eventId: event.eventId,
    requestId: event.requestId,
    apiMode: event.apiMode,
    api_endpoint: event.apiEndpoint,
    request_timestamp: toClickHouseDateTime64(event.request.requestTimestamp),
    aiuId: event.request.aiuId,
    aipId: event.request.aipId,
    purposeCode: event.request.purposeCode,
    status: event.response.status,
    output_validity: event.outputValidity ? 1 : 0,
    failure_reason: event.response.errorCode || null,
    durationMs: event.timing.durationMs,
    recordCount: event.sharing.recordCount,
    farmerCount: event.sharing.farmerCount,
    attributeCount: event.sharing.sharedData?.length || 0,
    eventTs: toClickHouseDateTime64(event.timing.responseSentAt),
  };
}

const TABLE_NAMES = ['response_log', 'farmer_data_sharing_log', 'telemetry_events'];
const tableOf = (name) => `${DATA_SHARING_DB}.${name}${TABLE_SUFFIX}`;
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Collects events and writes them in batches. A batch is written when it reaches batchSize events, or when its oldest
// event has waited maxWaitMs. Kafka offsets are committed ONLY AFTER the batch has been handled, so a crash can only
// cause events to be delivered again -- and the three tables are ReplacingMergeTree, so a repeated event collapses.
//
// If an insert fails it is retried (with growing pauses). If it still fails, that table's rows of the batch are written
// one by one, so a single bad row cannot take the good ones with it; a row that still fails is logged and skipped,
// exactly as a failing event was before.
function createBatcher(options = {}) {
  const cfg = {
    batchSize: BATCH_SIZE,
    maxWaitMs: BATCH_MAX_WAIT_MS,
    retries: INSERT_RETRIES,
    retryDelayMs: RETRY_BASE_DELAY_MS,
    insert: (table, rows) => clickhouse.insert({ table, values: rows, format: 'JSONEachRow' }),
    commit: async () => {},
    sleep: sleepMs,
    ...options,
  };
  let events = [];
  let offsets = new Map();
  let timer = null;
  let chain = Promise.resolve();
  let heartbeat = null;

  const beat = async () => {
    if (heartbeat) await heartbeat().catch(() => {});
  };

  async function insertWithRetry(table, rows) {
    for (let attempt = 1; ; attempt++) {
      try {
        await cfg.insert(table, rows);
        return;
      } catch (err) {
        if (attempt >= cfg.retries) throw err;
        const delay = Math.min(cfg.retryDelayMs * 2 ** (attempt - 1), RETRY_MAX_DELAY_MS);
        console.error(`[telemetry] Insert into ${table} failed (attempt ${attempt}/${cfg.retries}), retrying in ${delay} ms: ${err.message}`);
        await beat();
        await cfg.sleep(delay);
      }
    }
  }

  // Writes one table's rows of the batch with ONE insert. Returns how many rows were written and skipped.
  async function writeTable(name, rows) {
    if (rows.length === 0) return { written: 0, skipped: 0 };
    const table = tableOf(name);
    try {
      await insertWithRetry(table, rows);
      return { written: rows.length, skipped: 0 };
    } catch (err) {
      console.error(`[telemetry] Batch insert into ${table} failed after ${cfg.retries} attempts (${err.message}); writing its ${rows.length} row(s) one by one.`);
      let written = 0;
      let skipped = 0;
      for (const row of rows) {
        try {
          await cfg.insert(table, [row]);
          written += 1;
        } catch (rowErr) {
          skipped += 1;
          console.error(`[telemetry] FAILED projecting eventId ${row.eventId} into ${table}: ${rowErr.message}`);
        }
      }
      return { written, skipped };
    }
  }

  async function doFlush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const batchEvents = events;
    const batchOffsets = offsets;
    events = [];
    offsets = new Map();
    if (batchEvents.length === 0 && batchOffsets.size === 0) return;

    const started = Date.now();
    const rows = {
      response_log: batchEvents.map(responseLogRow),
      farmer_data_sharing_log: batchEvents.flatMap(farmerRows),
      telemetry_events: batchEvents.map(telemetryRow),
    };
    // The three tables are independent, so they are written together.
    const results = await Promise.all(TABLE_NAMES.map((name) => writeTable(name, rows[name])));
    const skipped = results.reduce((sum, r) => sum + r.skipped, 0);
    try {
      await cfg.commit([...batchOffsets.values()]);
    } catch (err) {
      // Not fatal: at worst these events are delivered again, and the tables collapse the repeat.
      console.error(`[telemetry] Could not commit offsets (events may be delivered again): ${err.message}`);
    }
    if (batchEvents.length > 0) {
      console.log(`[telemetry] Wrote ${batchEvents.length} event(s): ` + TABLE_NAMES.map((n, i) => `${n}${TABLE_SUFFIX} ${results[i].written}`).join(', ') + `${skipped ? `, skipped ${skipped}` : ''} (${Date.now() - started} ms)`);
    }
  }

  // Flushes never overlap: each waits for the one before it.
  function flush() {
    const run = chain.then(doFlush);
    chain = run.catch(() => {});
    return run;
  }

  function schedule() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush().catch((err) => console.error('[telemetry] Timed write failed:', err));
    }, cfg.maxWaitMs);
  }

  // Called once per Kafka message. When the batch is full this waits for the write, so the consumer slows down instead
  // of building up memory while ClickHouse is slow.
  async function add({ topic, partition, offset, value }, heartbeatFn) {
    if (heartbeatFn) heartbeat = heartbeatFn;
    offsets.set(`${topic}:${partition}`, { topic, partition, offset });
    try {
      events.push(JSON.parse(value.toString()));
    } catch (err) {
      console.error(`[telemetry] Skipping unparseable message (offset ${offset}):`, err.message);
    }
    if (events.length >= cfg.batchSize) return flush();
    schedule();
    return undefined;
  }

  return { add, flush, pending: () => events.length };
}

// The single process that fans each seek-processed event out into the three projections. A fully separated,
// independently-scalable version would run each projection as its own consumer in its own consumer group
// (see README "what's left") -- this is the simpler version: one consumer group, one process, three tables.
async function startTelemetryConsumer() {
  await ensureTopicsExist();

  const kafka = createKafkaClient();
  const consumer = kafka.consumer({
    groupId: process.env.KAFKA_TELEMETRY_GROUP_ID || 'agristack-telemetry-fanout',
  });

  await consumer.connect();
  // fromBeginning: true (unlike the request-processing consumer in
  // src/kafka/consumer.js) -- this is an audit/telemetry trail, so a brand
  // new consumer group should never silently skip messages that were
  // published before it happened to start for the first time. Once this
  // group has run once, it has a committed offset and will only ever read
  // forward from there, same as any consumer group normally would.
  await consumer.subscribe({ topic: SEEK_PROCESSED_TOPIC, fromBeginning: true });

  const batcher = createBatcher({
    // The next offset to read is the last one handled plus one.
    commit: (list) => consumer.commitOffsets(list.map((o) => ({ topic: o.topic, partition: o.partition, offset: (BigInt(o.offset) + 1n).toString() }))),
  });

  console.log(`[telemetry] Listening on topic "${SEEK_PROCESSED_TOPIC}"... writing in batches of up to ${BATCH_SIZE} events (or every ${BATCH_MAX_WAIT_MS} ms) to ${TABLE_NAMES.map((n) => `${n}${TABLE_SUFFIX}`).join(', ')}`);

  // Offsets are committed by the batcher after each write, not automatically.
  await consumer.run({
    autoCommit: false,
    eachMessage: async ({ topic, partition, message, heartbeat }) => batcher.add({ topic, partition, offset: message.offset, value: message.value }, heartbeat),
  });

  // On a normal stop, write what is still waiting before leaving.
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    console.log('[telemetry] Stopping: writing the events still waiting...');
    try {
      await consumer.stop();
      await batcher.flush();
      await consumer.disconnect();
    } catch (err) {
      console.error('[telemetry] Error while stopping:', err.message);
    }
  };
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => stop().then(() => process.exit(0)));
  }
  return { stop, batcher };
}

module.exports = { startTelemetryConsumer, createBatcher, responseLogRow, farmerRows, telemetryRow };

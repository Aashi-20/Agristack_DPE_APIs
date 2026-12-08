const clickhouse = require('../db/clickhouse');
const { DATA_SHARING_DB } = require('../db/dataSharingDb');
const { getRedisClient } = require('../db/redisClient');
const { expandMapAttributes } = require('../geo/mapProfile');
const { ENROLLMENT_ATTRIBUTES } = require('../enrollment/enrollmentProfile');

// service config lives in ClickHouse (aiu_service_config -- see
// clickhouse/telemetry_tables.sql) instead of a hardcoded object, so an
// AIU's allowed attributes can be changed without a code deploy.
//
// One row per (service_id, profile_key) holds the contract of that service:
//   allowed_attributes  what the service RETURNS from this profile (response)
//   request_attributes  what the service ACCEPTS as input (request) -- read by lookup
//                       services (resolveLookupSeek.js) and upstream services
//                       (resolveUpstreamSeek.js); the farmer-by-farmer flow ignores it.
//                       Each element is "requestField" or "requestField=filterField".
//   upstream_config     JSON text, normally empty. When present, the service is answered
//                       by calling another API instead of our own database (see
//                       resolveUpstreamSeek.js). Put it on one row of the service.
//
// No separate purpose_code column -- service_name doubles as the purpose
// label when one is needed (nothing downstream reads a distinct purpose
// value from config today; the event's own purposeCode comes from the
// AIU's request itself, in eventBuilder.js, not from config).
//
// REDIS: key "dpe:config:service:<service_id>". Value is the
// JSON-stringified config object (or the literal string "null" if that
// service_id doesn't exist -- caching the "not found" answer too, so a
// request for a nonexistent service_id doesn't hammer ClickHouse
// repeatedly). TTL: CONFIG_CACHE_TTL_MS, default 24 hours -- this data is
// admin-managed and changes rarely, so a long cache is safe. A config
// change can take up to this long to actually start applying; shorten
// CONFIG_CACHE_TTL_MS if you need changes to land faster, or manually
// delete the Redis key for that one service_id to clear it immediately.
const TABLE_SUFFIX = process.env.TELEMETRY_TABLE_SUFFIX ?? '_dist';
const TABLE = `${DATA_SHARING_DB}.aiu_service_config${TABLE_SUFFIX}`;
const CACHE_TTL_SECONDS = Math.ceil(Number(process.env.CONFIG_CACHE_TTL_MS || 24 * 60 * 60 * 1000) / 1000);

// Newest first. A state whose table has not been altered yet answers with an error
// naming the missing column; we then fall back to the next-older column set, so
// deploying this version BEFORE running the ALTER never breaks the services that
// do not need the new columns.
const COLUMN_SETS = [
  'service_id, service_name, profile_key, allowed_attributes, request_attributes, upstream_config',
  'service_id, service_name, profile_key, allowed_attributes, request_attributes',
  'service_id, service_name, profile_key, allowed_attributes',
];

function keyFor(serviceId) {
  return `dpe:config:service:${serviceId}`;
}

// Turns the 1-row-per-profile ClickHouse rows for one service_id back into
// the { aiuServiceId, aiuServiceName, dataProfiles: { farmerData: [...], ... } }
// shape the rest of the codebase (resolveSeekResponse.js etc.) already
// expects -- plus requestAttributes (same keys) and upstream (the raw
// upstream_config text, or null). A row with none of the newer values (every row
// from before the columns existed) simply gets [] / null.
function rowsToConfig(rows) {
  if (!rows.length) return null;
  const dataProfiles = {};
  const requestAttributes = {};
  let upstream = null;
  for (const row of rows) {
    dataProfiles[row.profile_key] = row.allowed_attributes;
    requestAttributes[row.profile_key] = Array.isArray(row.request_attributes) ? row.request_attributes : [];
    if (upstream === null && typeof row.upstream_config === 'string' && row.upstream_config.trim() !== '') {
      upstream = row.upstream_config;
    }
  }
  // Crop may be registered under either key, and each flow reads only one of them: the farmer-based flow reads
  // cropSurveyData, the plot-based flow reads cropData. Whichever key the rows carry, keep it under the key the flow
  // will read (a service with a farmerData part -> cropSurveyData, otherwise cropData). Nothing else changes.
  const cropKey = dataProfiles.farmerData?.length ? 'cropSurveyData' : 'cropData';
  const otherCropKey = cropKey === 'cropData' ? 'cropSurveyData' : 'cropData';
  if (dataProfiles[otherCropKey] !== undefined && dataProfiles[cropKey] === undefined) {
    dataProfiles[cropKey] = dataProfiles[otherCropKey];
    requestAttributes[cropKey] = requestAttributes[otherCropKey];
    delete dataProfiles[otherCropKey];
    delete requestAttributes[otherCropKey];
  }
  // mapData comes from the Geo Registry, whose answer and input are fixed, so its row needs no attribute lists:
  //   allowed_attributes empty -> all map attributes are returned (a list still limits them, e.g. to leave out geometry)
  //   request_attributes empty -> in a service WITHOUT a farmer part it is searched by villageLgdCode + surveyNumber
  //   (in a service with a farmer part it is searched by the farmer's lands, so its request list stays empty)
  if (Array.isArray(dataProfiles.mapData)) {
    // 'centroid' and/or 'geometry' (or an empty list = both) are turned into the real attribute names here
    dataProfiles.mapData = expandMapAttributes(dataProfiles.mapData);
    if (!dataProfiles.farmerData?.length && !(requestAttributes.mapData || []).length) {
      requestAttributes.mapData = ['villageLgdCode', 'surveyNumber'];
    }
  }
  // enrollmentDetails comes from the state's Farmer Registry API, whose answer is fixed, so its row needs no attribute
  // lists either: allowed_attributes empty -> all four attributes; request_attributes empty -> searched by hashAadhaar.
  if (Array.isArray(dataProfiles.enrollmentDetails)) {
    if (dataProfiles.enrollmentDetails.length === 0) dataProfiles.enrollmentDetails = Object.keys(ENROLLMENT_ATTRIBUTES);
    if (!(requestAttributes.enrollmentDetails || []).length) requestAttributes.enrollmentDetails = ['hashAadhaar'];
  }
  return {
    aiuServiceId: rows[0].service_id,
    aiuServiceName: rows[0].service_name,
    purposeCode: rows[0].service_name, // no dedicated column -- service_name doubles as this
    dataProfiles,
    requestAttributes,
    upstream,
  };
}

// FINAL: this table is ReplacingMergeTree and a service's row is changed by
// inserting it again (or updated in place); FINAL makes sure only the latest
// version of each (service_id, profile_key) is read, rather than both until a
// background merge happens to run.
async function runQuery(columns, serviceId) {
  const result = await clickhouse.query({
    query: `SELECT ${columns} FROM ${TABLE} FINAL WHERE service_id = {serviceId:String}`,
    query_params: { serviceId },
    format: 'JSONEachRow',
  });
  return result.json();
}

let warnedMissingColumn = false;

async function fetchRows(serviceId) {
  for (let i = 0; i < COLUMN_SETS.length; i++) {
    try {
      return { rows: await runQuery(COLUMN_SETS[i], serviceId), complete: i === 0 };
    } catch (err) {
      const missingNewColumn = /request_attributes|upstream_config/.test(String(err && err.message));
      if (!missingNewColumn || i === COLUMN_SETS.length - 1) throw err;
      if (!warnedMissingColumn) {
        warnedMissingColumn = true;
        console.error('[config] aiu_service_config is missing a newer column (request_attributes and/or upstream_config) -- run the ALTER TABLE statements. Until then, services that do not need them keep working, and config is not cached.');
      }
    }
  }
}

async function getServiceConfig(serviceId) {
  if (!serviceId) return null;

  const redis = await getRedisClient();
  const cached = await redis.get(keyFor(serviceId));
  if (cached !== null) {
    const parsed = JSON.parse(cached);
    // Current shape (or a cached "service not found"). An entry written by an
    // older version of this code lacks requestAttributes and/or upstream; ignore it
    // and reload, so deploying this version needs no manual cache clearing.
    if (parsed === null || (parsed.requestAttributes !== undefined && parsed.upstream !== undefined)) {
      console.log(`[redis] Cache hit: service:${serviceId}`);
      return parsed;
    }
    console.log(`[redis] Cached service:${serviceId} predates the current config shape -- reloading from ClickHouse`);
  } else {
    console.log(`[redis] Cache miss: service:${serviceId} -- querying ClickHouse`);
  }

  const { rows, complete } = await fetchRows(serviceId);
  const config = rowsToConfig(rows);

  // Not cached while a column is missing: caching that incomplete answer would
  // hide the newer settings for up to 24h after the ALTER is run.
  if (complete) {
    await redis.set(keyFor(serviceId), JSON.stringify(config), { EX: CACHE_TTL_SECONDS });
  }
  return config;
}

module.exports = { getServiceConfig };

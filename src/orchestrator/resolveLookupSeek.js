const { v4: uuidv4 } = require('uuid');
const { isSenderMappedToService } = require('../config/senderServiceMap');
const { buildLandQuery, buildLandOwnershipQuery, buildCropQuery } = require('./queryBuilder');
const { callGraphQL } = require('./graphqlExecutor');
const { errorBody } = require('../utils/apiError');
const { MAX_PARALLEL_BATCHES, mapLimit } = require('../utils/parallel');
const geo = require('../geo/geoRegistryClient');
const { MAP_FILTER_TYPES, unknownMapAttributes } = require('../geo/mapProfile');
const enrollment = require('../enrollment/enrollmentClient');
const { ENROLLMENT_FILTER_TYPES, HASH_RE, unknownEnrollmentAttributes } = require('../enrollment/enrollmentProfile');

// Lookup services: answer a request by searching the service's configured
// profiles directly with the values the AIU sent -- no farmer step first.
// (The farmer-by-farmer flow, resolveSeekResponse.js, can't serve these: it
// only fetches land / ownership for farmers its farmerData profile returned.)
//
// NOTHING SERVICE-SPECIFIC LIVES HERE. A service is defined entirely by its
// rows in aiu_service_config, one row per profile, each saying both
//   allowed_attributes  what this profile RETURNS (the response)
//   request_attributes  what this profile is SEARCHED BY (the request)
// plus aiu_sender_service_map (who may call it). A new service over the
// profiles below is therefore rows, not code.
//
// request_attributes: each element is either
//   "surveyNumber"                     the AIU sends surveyNumber and it filters
//                                      the profile's surveyNumber
//   "villageLgdCode=plotVillageLgdCode" the AIU sends villageLgdCode and it
//                                      filters this profile's plotVillageLgdCode
// The second form exists because the same real-world value is named
// differently per profile (village is plotVillageLgdCode on land / ownership
// and villageLgdCode on crop). Every listed attribute is REQUIRED, and nothing
// else is accepted: the request is exactly what the rows list.
//
// Code is only needed to add a new kind of DATA SOURCE (a new profile: add its
// GraphQL files and one entry to LOOKUP_PROFILES), or to allow a profile to be
// searched by one more field (add it to that profile's filterTypeMap.js).
// FARMER-LIMITED CROP. Crop rows carry no farmer ID, so cropData cannot be searched by frCentralId the way
// land and ownership can. A service whose cropData row lists "frCentralId" (or "farmerId=frCentralId")
// gets the crop on THAT FARMER'S LAND: the farmer's land supplies the village + survey pairs, exactly as in
// the farmer-by-farmer flow, and the other attributes on the row (villageLgdCode, surveyNumber, cropCode,
// year, season ...) narrow it further. A farmer with no usable land has no crop rows. This is chosen by the
// service's rows alone: list frCentralId on the cropData row and the crop is farmer-limited; leave it out
// and the crop is searched by the other attributes only, as before.
const LOOKUP_PROFILES = [
  { key: 'landData', build: buildLandQuery, queryField: 'farmerLand', filterTypeMap: require('../graphql/land/filterTypeMap') },
  { key: 'landOwnershipData', build: buildLandOwnershipQuery, queryField: 'farmerLandOwnership', filterTypeMap: require('../graphql/landOwnership/filterTypeMap') },
  { key: 'cropData', build: buildCropQuery, queryField: 'cropSurvey', filterTypeMap: require('../graphql/crop/filterTypeMap') },
  // mapData is not read from ClickHouse: its rows come from the Geo Registry API (see ../geo). It is searched by exactly
  // villageLgdCode + surveyNumber, and answered with one call for that pair.
  {
    key: 'mapData',
    filterTypeMap: MAP_FILTER_TYPES,
    fetchRows: (filter, attributes) => {
      const value = (field) => filter.find((f) => f.field === field).value;
      return geo.fetchMapRows([{ villageLgdCode: Number(value('villageLgdCode')), surveyNumber: value('surveyNumber') }], attributes);
    },
  },
  // enrollmentDetails is not read from ClickHouse either: it comes from the state's Farmer Registry API (see ../enrollment).
  // It is searched by the Aadhaar hash. The state is the stateLgdCode of the request when the service lists it, otherwise the
  // state this deployment serves (STATE_LGD_CODE).
  {
    key: 'enrollmentDetails',
    filterTypeMap: ENROLLMENT_FILTER_TYPES,
    fetchRows: (filter, attributes) => {
      const value = (field) => filter.find((f) => f.field === field)?.value;
      return enrollment.fetchEnrollmentRows(value('stateLgdCode') || enrollment.deploymentState(), value('hashAadhaar'), attributes);
    },
  },
];

// A service takes this path when it has no farmerData profile but does have at
// least one of the profiles above. A service with a farmerData profile always
// takes the normal farmer-by-farmer flow, so existing services are unaffected.
function isLookupService(config) {
  const profiles = config?.dataProfiles;
  if (!profiles) return false;
  if (profiles.farmerData?.length) return false;
  return LOOKUP_PROFILES.some(({ key }) => profiles[key]?.length);
}

// The one search field cropData takes that is not a crop column (see FARMER-LIMITED CROP above).
const FARMER_LINK = 'frCentralId';
const isFarmerLink = (p, m) => p.key === 'cropData' && m.filterField === FARMER_LINK;
const LAND_KEYS_PER_QUERY = 100; // same batch size as the farmer-by-farmer flow

// Village + survey pairs of one farmer's land, by the same rules as landKeysOf() in resolveSeekResponse.js
// (a small copy so that file stays untouched): a parcel without a numeric village code or a survey number
// is skipped, and a pair is listed once.
async function landKeysOfFarmer(frCentralId) {
  const data = await callGraphQL('landData', buildLandQuery(['plotVillageLgdCode', 'surveyNumber']), { filter: [{ field: 'frCentralId', value: frCentralId }] });
  const seen = new Set();
  const keys = [];
  for (const row of data.farmerLand || []) {
    const village = row.plotVillageLgdCode;
    const survey = row.surveyNumber;
    if (village === null || village === undefined || !/^\d+$/.test(String(village))) continue;
    if (typeof survey !== 'string' || survey.trim() === '') continue;
    const id = `${village}|${survey}`;
    if (seen.has(id)) continue;
    seen.add(id);
    keys.push({ villageLgdCode: Number(village), surveyNumber: survey });
  }
  return keys;
}

// ["villageLgdCode=plotVillageLgdCode", "surveyNumber"]
//   -> { mappings: [{ requestField, filterField }, ...], problems: [...] }
function parseRequestAttributes(list) {
  const mappings = [];
  const problems = [];
  const seen = new Set();
  for (const raw of list || []) {
    const parts = String(raw).split('=').map((s) => s.trim());
    const [requestField, filterField = requestField] = parts;
    if (parts.length > 2 || !/^\w+$/.test(requestField) || !/^\w+$/.test(filterField)) {
      problems.push(`'${raw}' is not a valid request attribute (use "name" or "name=filterName")`);
      continue;
    }
    if (seen.has(requestField)) {
      problems.push(`request attribute '${requestField}' is listed twice`);
      continue;
    }
    seen.add(requestField);
    mappings.push({ requestField, filterField });
  }
  return { mappings, problems };
}

// Same two accepted shapes as resolveSeekResponse.js's normalizeQueryParam
// (kept as a small copy so that file stays untouched).
function normalizeQueryParam(queryParam) {
  if (Array.isArray(queryParam)) {
    const obj = {};
    for (const { field, value } of queryParam) obj[field] = value;
    return obj;
  }
  return queryParam || {};
}

// Trimmed string, or '' if absent. Trimming matters: a stray leading space
// would otherwise silently match nothing.
function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

// Validation comes from the profile's own column type (its filterTypeMap), not
// from per-service code. GraphQL hands every filter value over as a string and
// ClickHouse fails the whole query on a malformed one, so catch it here and
// answer 400 instead of 500.
const INT_RANGES = {
  Int8: [-128n, 127n], UInt8: [0n, 255n],
  Int16: [-32768n, 32767n], UInt16: [0n, 65535n],
  Int32: [-2147483648n, 2147483647n], UInt32: [0n, 4294967295n],
  Int64: [-(2n ** 63n), 2n ** 63n - 1n], UInt64: [0n, 2n ** 64n - 1n],
};
function checkValue(value, chType) {
  const range = INT_RANGES[chType];
  if (range) {
    if (!/^-?\d+$/.test(value)) return 'must be a whole number';
    if (value.length > 25) return 'is out of range';
    const n = BigInt(value);
    return n < range[0] || n > range[1] ? 'is out of range' : null;
  }
  if (chType === 'Float64' || chType === 'Float32') {
    return /^-?\d+(\.\d+)?$/.test(value) ? null : 'must be a number';
  }
  return null; // String: any non-empty text
}

// Sorted so error messages read the same however the rows happen to be stored.
const unique = (list) => [...new Set(list)].sort();

async function resolveLookupSeek({ header, message }, config) {
  const { service_id: serviceId, query_param: rawQueryParam } = message.seek_request;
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

  // Same sender -> service authorization as every other flow, and first, so an
  // unauthorized caller learns nothing about how the service is set up.
  const isMapped = await isSenderMappedToService(senderId, serviceId);
  if (!isMapped) {
    return fail(403, 'SENDER_NOT_MAPPED_TO_SERVICE', `sender_id '${senderId}' is not authorized to use service_id '${serviceId}'.`);
  }

  // --- The service's request definition, and a check that it makes sense -----
  const active = LOOKUP_PROFILES.filter(({ key }) => config.dataProfiles[key]?.length);
  const searches = []; // { p, mappings } per profile this service returns
  const problems = [];
  for (const p of active) {
    const parsed = parseRequestAttributes(config.requestAttributes?.[p.key]);
    problems.push(...parsed.problems.map((x) => `profile '${p.key}': ${x}`));
    if (parsed.mappings.length === 0 && parsed.problems.length === 0) {
      problems.push(`no request attributes are defined for profile '${p.key}'`);
    }
    for (const m of parsed.mappings) {
      if (!isFarmerLink(p, m) && !(m.filterField in p.filterTypeMap)) {
        problems.push(`profile '${p.key}' cannot be searched by '${m.filterField}' (searchable: ${[...Object.keys(p.filterTypeMap), ...(p.key === 'cropData' ? [`${FARMER_LINK} (the farmer's land)`] : [])].join(', ')})`);
      }
    }
    if (p.key === 'mapData') {
      const fields = parsed.mappings.map((m) => m.filterField).sort().join(',');
      if (parsed.problems.length === 0 && fields !== 'surveyNumber,villageLgdCode') {
        problems.push("profile 'mapData' must be searched by exactly villageLgdCode and surveyNumber");
      }
      const unknownAttrs = unknownMapAttributes(config.dataProfiles.mapData);
      if (unknownAttrs.length) problems.push(`profile 'mapData' has unknown attribute(s): ${unknownAttrs.join(', ')}`);
      if (!geo.isConfigured()) problems.push("profile 'mapData' needs the geo registry, which is not configured on this server (GEO_REGISTRY_* settings)");
    }
    if (p.key === 'enrollmentDetails') {
      const fields = parsed.mappings.map((m) => m.filterField);
      if (parsed.problems.length === 0 && (!fields.includes('hashAadhaar') || fields.some((f) => f !== 'hashAadhaar' && f !== 'stateLgdCode'))) {
        problems.push("profile 'enrollmentDetails' must be searched by hashAadhaar, and optionally stateLgdCode");
      }
      const unknownAttrs = unknownEnrollmentAttributes(config.dataProfiles.enrollmentDetails);
      if (unknownAttrs.length) problems.push(`profile 'enrollmentDetails' has unknown attribute(s): ${unknownAttrs.join(', ')}`);
      if (!enrollment.isConfigured()) problems.push("profile 'enrollmentDetails' needs the enrollment API, which is not configured on this server (ENROLLMENT_API_* settings)");
      if (!fields.includes('stateLgdCode') && !enrollment.deploymentState()) problems.push("profile 'enrollmentDetails' needs the state: list stateLgdCode in its request attributes or set STATE_LGD_CODE on this server");
    }
    searches.push({ p, mappings: parsed.mappings });
  }
  if (problems.length) {
    console.error(`[lookup] service_id=${serviceId} is misconfigured: ${problems.join('; ')}`);
    return fail(500, 'SERVICE_MISCONFIGURED', `service_id '${serviceId}' is not set up correctly: ${problems.join('; ')}. Check request_attributes in aiu_service_config.`);
  }

  // --- Validate the AIU's request against that definition --------------------
  const queryParam = normalizeQueryParam(rawQueryParam);
  const accepted = unique(searches.flatMap((s) => s.mappings.map((m) => m.requestField)));

  // Unknown names are refused, not ignored: a field that was silently dropped
  // would widen the search and return more than was asked for.
  const unknown = Object.keys(queryParam).filter((k) => !accepted.includes(k));
  if (unknown.length) {
    return fail(400, 'INVALID_INPUT', `Unknown query_param field(s): ${unknown.join(', ')}. This service accepts: ${accepted.join(', ')}.`);
  }

  // Every defined attribute is required.
  const missing = accepted.filter((f) => !clean(queryParam[f]));
  if (missing.length) {
    return fail(400, 'MISSING_INPUT', `query_param must include ${accepted.join(', ')} (missing: ${missing.join(', ')}).`);
  }

  for (const { p, mappings } of searches) {
    for (const m of mappings) {
      const problem = checkValue(clean(queryParam[m.requestField]), isFarmerLink(p, m) ? 'String' : p.filterTypeMap[m.filterField]);
      if (problem) return fail(400, 'INVALID_INPUT', `${m.requestField} ${problem}.`);
      if (p.key === 'enrollmentDetails' && m.filterField === 'hashAadhaar' && !HASH_RE.test(clean(queryParam[m.requestField]))) {
        return fail(400, 'INVALID_INPUT', `${m.requestField} must be the SHA-256 hash of the Aadhaar number (64 hexadecimal characters).`);
      }
      // A state-specific deployment answers only its own state: a request for another state is refused, never forwarded.
      if (p.key === 'enrollmentDetails' && m.filterField === 'stateLgdCode' && enrollment.deploymentState() && clean(queryParam[m.requestField]) !== enrollment.deploymentState()) {
        return fail(400, 'INVALID_INPUT', `${m.requestField} does not match the state this service answers for.`);
      }
    }
  }

  // Field names only, never values: which fields a service accepts is
  // arbitrary, and some could be personal identifiers.
  console.log(`[lookup] service_id=${serviceId} -- fetching: ${searches.map((s) => `${s.p.key}(${s.mappings.map((m) => m.filterField).join(', ')})`).join(' | ')}`);

  // The profiles don't depend on each other, so fetch them together.
  let linkedFarmerId = null; // set when cropData is limited to one farmer's land
  let results;
  try {
    results = await Promise.all(
      searches.map(async ({ p, mappings }) => {
        const link = mappings.find((m) => isFarmerLink(p, m));
        const filter = mappings.filter((m) => m !== link).map((m) => ({ field: m.filterField, value: clean(queryParam[m.requestField]) }));
        if (p.fetchRows) return [p.key, await p.fetchRows(filter, config.dataProfiles[p.key])];
        if (!link) {
          const data = await callGraphQL(p.key, p.build(config.dataProfiles[p.key]), { filter });
          return [p.key, data[p.queryField] || []];
        }
        linkedFarmerId = clean(queryParam[link.requestField]);
        const keys = await landKeysOfFarmer(linkedFarmerId);
        console.log(`[lookup] ${p.key} is limited to the requested farmer's land: ${keys.length} village+survey pair(s)`);
        const rows = [];
        const query = p.build(config.dataProfiles[p.key]);
        // The batches do not depend on each other: up to MAX_PARALLEL_BATCHES are sent at the same time, and the rows
        // are joined in batch order.
        const batches = [];
        for (let i = 0; i < keys.length; i += LAND_KEYS_PER_QUERY) batches.push(keys.slice(i, i + LAND_KEYS_PER_QUERY));
        const parts = await mapLimit(batches, MAX_PARALLEL_BATCHES, async (batch) => {
          const data = await callGraphQL(p.key, query, { filter: [{ field: 'landKeys', value: JSON.stringify(batch) }, ...filter] });
          return data[p.queryField] || [];
        });
        for (const part of parts) rows.push(...part);
        return [p.key, rows];
      })
    );
  } catch (err) {
    if (err instanceof enrollment.EnrollmentApiError) {
      console.error(`[lookup] service_id=${serviceId}: ${err.message}`);
      return fail(err.httpStatus, err.code, 'The farmer registry could not be reached. Please try again later.');
    }
    if (err instanceof geo.GeoRegistryError) {
      console.error(`[lookup] service_id=${serviceId}: ${err.message}`);
      return fail(err.httpStatus, err.code, 'The geo registry could not be reached. Please try again later.');
    }
    throw err;
  }

  const item = Object.fromEntries(results);
  const totalRows = results.reduce((sum, [, rows]) => sum + rows.length, 0);
  const seekResponseItems = totalRows > 0 ? [item] : [];
  console.log(`[lookup] done: ${results.map(([k, rows]) => `${k}=${rows.length}`).join(', ')}`);

  // Audit trail. The normal flow derives who-was-shared from farmerData rows,
  // which this flow doesn't have, so without this the audit log would say
  // nothing was shared. Ownership rows are the only ones that identify
  // farmers (when frCentralId is among the configured attributes), so
  // farmer-level entries are built from those.
  const ownershipRows = item.landOwnershipData || [];
  const farmerIds = [...new Set(ownershipRows.map((r) => r.frCentralId).filter(Boolean))];
  const auditMeta = {
    farmerIds,
    recordCount: totalRows,
    farmerPayloads: farmerIds.map((id) => ({
      frCentralId: id,
      payload: { landOwnershipData: ownershipRows.filter((r) => r.frCentralId === id) },
    })),
  };
  // Enrollment details name the farmer, so say whose details were shared.
  for (const row of item.enrollmentDetails || []) {
    if (!row.farmerId) continue;
    const entry = auditMeta.farmerPayloads.find((e) => e.frCentralId === row.farmerId);
    if (entry) entry.payload.enrollmentDetails = [...(entry.payload.enrollmentDetails || []), row];
    else { farmerIds.push(row.farmerId); auditMeta.farmerPayloads.push({ frCentralId: row.farmerId, payload: { enrollmentDetails: [row] } }); }
  }
  // Farmer-limited crop: the request names the farmer, and the crop rows carry no farmer ID, so say whose
  // crop was shared. Nothing is recorded when no crop was returned.
  if (linkedFarmerId && (item.cropData || []).length > 0) {
    const entry = auditMeta.farmerPayloads.find((e) => e.frCentralId === linkedFarmerId);
    if (entry) {
      entry.payload.cropData = item.cropData;
    } else {
      farmerIds.push(linkedFarmerId);
      auditMeta.farmerPayloads.push({ frCentralId: linkedFarmerId, payload: { cropData: item.cropData } });
    }
  }

  return {
    httpStatus: 200,
    body: {
      header: {
        completed_count: seekResponseItems.length,
        is_msg_encrypted: false,
        message_id: uuidv4(),
        message_ts: new Date().toISOString(),
        // Echoed exactly as the AIU sent them -- not swapped.
        receiver_id: header.receiver_id,
        sender_id: header.sender_id,
        status: 'succeed',
        status_reason_code: 'NA',
        total_count: seekResponseItems.length,
        version: header.version,
      },
      message: {
        seek_response: seekResponseItems,
        transaction_id: message.transaction_id,
      },
      signature: '',
    },
    auditMeta,
  };
}

module.exports = { resolveLookupSeek, isLookupService, parseRequestAttributes, checkValue };

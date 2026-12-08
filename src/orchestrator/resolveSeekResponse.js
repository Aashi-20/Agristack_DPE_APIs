const { v4: uuidv4 } = require('uuid');
const { getServiceConfig } = require('../config/serviceConfig');
const { isSenderMappedToService } = require('../config/senderServiceMap');
const inputFields = require('../config/inputFields');
const {
  buildDemographicQuery,
  buildLandQuery,
  buildLandOwnershipQuery,
  buildCropQuery,
} = require('./queryBuilder');
const { parseRequestAttributes } = require('./resolveLookupSeek');
const { callGraphQL } = require('./graphqlExecutor');
const { errorBody } = require('../utils/apiError');
const geo = require('../geo/geoRegistryClient');
const { unknownMapAttributes } = require('../geo/mapProfile');
const { PARALLEL, MAX_PARALLEL_FARMERS, MAX_PARALLEL_BATCHES, mapLimit } = require('../utils/parallel');

// A farmer's land is sent to the crop profile this many parcels at a time.
const LAND_KEYS_PER_QUERY = 100;

// query_param can arrive as either shape:
//   { "frCentralId": "..." }                              (flat object)
//   [ { "field": "frCentralId", "value": "..." } ]         (field/value list,
//                                                            same shape the
//                                                            GraphQL filters use)
// Both are normalized to a plain object before filtering.
function normalizeQueryParam(queryParam) {
  if (Array.isArray(queryParam)) {
    const obj = {};
    for (const { field, value } of queryParam) {
      obj[field] = value;
    }
    return obj;
  }
  return queryParam || {};
}

// Picks out only the keys from the caller's query_param that this profile
// is allowed to accept as input (per inputFields.js / the design sheet),
// then shapes them into the [{field, value}] list each GraphQL API expects.
function pickFilter(queryParamObj, profileKey) {
  const allowed = inputFields[profileKey] || [];
  const filterList = [];
  for (const key of allowed) {
    if (queryParamObj[key] !== undefined && queryParamObj[key] !== null) {
      filterList.push({ field: key, value: String(queryParamObj[key]) });
    }
  }
  return filterList;
}

// The actual "go do the work" logic for a seek request: look up the AIU's
// config, call the profile GraphQL APIs with whatever inputs were given, and
// assemble the on-seek response body. This is intentionally separate from
// any HTTP handling -- both the synchronous (v2) and asynchronous (v1) seek
// endpoints call this same function; they only differ in when and how they
// send the result back (see src/seek/).
//
// Returns { httpStatus, body }. The caller decides what to do with that:
// send it straight back as the HTTP response (sync), or POST it to
// header.sender_uri as the on-seek callback (async).
async function resolveSeekResponse({ header, message }) {
  const { service_id: serviceId, query_param: rawQueryParam } = message.seek_request;
  const queryParam = normalizeQueryParam(rawQueryParam);

  // Confirms header.sender_id is actually authorized to use this specific
  // service_id -- without this, a valid service_id alone (even one that
  // isn't yours) would be enough to get that service's attribute access.
  const senderId = header.sender_id;
  const isMapped = await isSenderMappedToService(senderId, serviceId);
  if (!isMapped) {
    return {
      httpStatus: 403,
      body: {
        header: { ...header, status: 'failed', status_reason_code: 'SENDER_NOT_MAPPED_TO_SERVICE' },
        message: { transaction_id: message.transaction_id },
        error: errorBody('SENDER_NOT_MAPPED_TO_SERVICE', `sender_id '${senderId}' is not authorized to use service_id '${serviceId}'.`),
      },
    };
  }

  const config = await getServiceConfig(serviceId);
  if (!config) {
    return {
      httpStatus: 400,
      body: {
        header: { ...header, status: 'failed', status_reason_code: 'UNKNOWN_SERVICE_ID' },
        message: { transaction_id: message.transaction_id },
        error: errorBody('UNKNOWN_SERVICE_ID', `service_id '${serviceId}' is not recognized.`),
      },
    };
  }

  // A service that lists request_attributes (APEDA: a farmer id plus crop code, year and
  // season) has its request checked strictly, exactly as the lookup services do: every listed
  // field is required and nothing else is accepted. A service that lists none (every service
  // before this) keeps the original behaviour, where unknown fields are simply ignored.
  const requestDef = collectRequestDefinition(config);
  if (requestDef.problems.length) {
    return {
      httpStatus: 500,
      body: {
        header: { ...header, status: 'failed', status_reason_code: 'SERVICE_MISCONFIGURED' },
        message: { transaction_id: message.transaction_id },
        error: errorBody('SERVICE_MISCONFIGURED', `service_id '${serviceId}' is not set up correctly: ${requestDef.problems.join('; ')}. Check aiu_service_config.`),
      },
    };
  }
  // mapData in a service that starts from a farmer is searched by that farmer's land (one geometry per village +
  // survey number of each parcel), so it takes no request attributes of its own, like land and ownership.
  const mapProblems = [];
  if (config.dataProfiles.mapData?.length) {
    if ((requestDef.byProfile.mapData || []).length) mapProblems.push("profile 'mapData' takes no request attributes in a service with a farmer part: it is searched by the farmer's land");
    const unknownAttrs = unknownMapAttributes(config.dataProfiles.mapData);
    if (unknownAttrs.length) mapProblems.push(`profile 'mapData' has unknown attribute(s): ${unknownAttrs.join(', ')}`);
    if (!geo.isConfigured()) mapProblems.push("profile 'mapData' needs the geo registry, which is not configured on this server (GEO_REGISTRY_* settings)");
  }
  if (config.dataProfiles.enrollmentDetails?.length) mapProblems.push("profile 'enrollmentDetails' is searched by Aadhaar hash, so it cannot be part of a service that starts from a farmer (leave farmerData out)");
  if (mapProblems.length) {
    return {
      httpStatus: 500,
      body: {
        header: { ...header, status: 'failed', status_reason_code: 'SERVICE_MISCONFIGURED' },
        message: { transaction_id: message.transaction_id },
        error: errorBody('SERVICE_MISCONFIGURED', `service_id '${serviceId}' is not set up correctly: ${mapProblems.join('; ')}. Check aiu_service_config.`),
      },
    };
  }
  if (requestDef.accepted.length) {
    const unknown = Object.keys(queryParam).filter((k) => !requestDef.accepted.includes(k));
    if (unknown.length) {
      return {
        httpStatus: 400,
        body: {
          header: { ...header, status: 'failed', status_reason_code: 'INVALID_INPUT' },
          message: { transaction_id: message.transaction_id },
          error: errorBody('INVALID_INPUT', `Unknown query_param field(s): ${unknown.join(', ')}. This service accepts: ${requestDef.accepted.join(', ')}.`),
        },
      };
    }
    const missing = requestDef.accepted.filter((f) => queryParam[f] === undefined || queryParam[f] === null || String(queryParam[f]).trim() === '');
    if (missing.length) {
      return {
        httpStatus: 400,
        body: {
          header: { ...header, status: 'failed', status_reason_code: 'MISSING_INPUT' },
          message: { transaction_id: message.transaction_id },
          error: errorBody('MISSING_INPUT', `query_param must include ${requestDef.accepted.join(', ')} (missing: ${missing.join(', ')}).`),
        },
      };
    }
  }

  let matchedFarmers = [];

  if (config.dataProfiles.farmerData?.length) {
    const demographicFilter = pickFilter(queryParam, 'farmerData');
    if (demographicFilter.length === 0) {
      return {
        httpStatus: 400,
        body: {
          header: { ...header, status: 'failed', status_reason_code: 'MISSING_INPUT' },
          message: { transaction_id: message.transaction_id },
          error: errorBody('MISSING_INPUT', 'At least one input field is required (e.g. frCentralId, gender, frVillageLgdCode)'),
        },
      };
    }
    const query = buildDemographicQuery(config.dataProfiles.farmerData);
    const data = await callGraphQL('farmerData', query, { filter: demographicFilter });
    matchedFarmers = data.farmerDemographic || [];
  }

  // What each farmer's answer needs, from the service's rows.
  const wantsLand = Boolean(config.dataProfiles.landData?.length);
  const wantsOwnership = Boolean(config.dataProfiles.landOwnershipData?.length);
  const wantsCrop = Boolean(config.dataProfiles.cropSurveyData?.length);
  const wantsMap = Boolean(config.dataProfiles.mapData?.length);
  // Crop and map reuse the land rows when the service's land section already returns both village and survey, so it has to
  // wait for them. Otherwise it asks for those two columns itself and can start straight away.
  const haveLand = config.dataProfiles.landData || [];
  const cropReusesLand = wantsLand && haveLand.includes('plotVillageLgdCode') && haveLand.includes('surveyNumber');

  const readLand = async (frCentralId) => {
    const landFilter = [...pickFilter(queryParam, 'landData'), { field: 'frCentralId', value: frCentralId }];
    const query = buildLandQuery(config.dataProfiles.landData);
    const data = await callGraphQL('landData', query, { filter: landFilter });
    return data.farmerLand;
  };

  const readOwnership = async (frCentralId) => {
    const landOwnershipFilter = [...pickFilter(queryParam, 'landOwnershipData'), { field: 'frCentralId', value: frCentralId }];
    const query = buildLandOwnershipQuery(config.dataProfiles.landOwnershipData);
    const data = await callGraphQL('landOwnershipData', query, { filter: landOwnershipFilter });
    return data.farmerLandOwnership;
  };

  // Crop on THIS farmer's land only. Crop is looked up by village LGD code + survey number: the
  // farmer's own land supplies the pairs, and the request's crop fields (season, year, cropCode,
  // whatever the service lists on its cropSurveyData row) narrow the result. A farmer with no
  // usable land has no crop rows. Every service with a cropSurveyData section gets this from
  // database rows alone. The batches of pairs do not depend on each other, so up to
  // MAX_PARALLEL_BATCHES are sent at the same time; the rows are joined in batch order.
  const readCrop = async (frCentralId, landRows) => {
    const landKeys = await landKeysOf(frCentralId, config, { landData: landRows });
    const cropRows = [];
    if (landKeys.length > 0) {
      const cropFilter = (requestDef.byProfile.cropSurveyData || []).map((m) => ({ field: m.filterField, value: String(queryParam[m.requestField]) }));
      const query = buildCropQuery(config.dataProfiles.cropSurveyData);
      const batches = [];
      for (let i = 0; i < landKeys.length; i += LAND_KEYS_PER_QUERY) batches.push(landKeys.slice(i, i + LAND_KEYS_PER_QUERY));
      const parts = await mapLimit(batches, MAX_PARALLEL_BATCHES, async (batch) => {
        const data = await callGraphQL('cropData', query, { filter: [{ field: 'landKeys', value: JSON.stringify(batch) }, ...cropFilter] });
        return data.cropSurvey || [];
      });
      for (const part of parts) cropRows.push(...part);
    }
    return cropRows;
  };

  // One farmer's sections. Land and ownership do not depend on each other, so they are read together. Crop needs
  // the land only when it reuses the land rows; ownership never has to wait for it. With PARALLEL_QUERIES=false
  // they run one after another, in the old order.
  // The geometry (and centroid) of each of THIS farmer's parcels: one Geo Registry call per village + survey number,
  // each pair once, up to MAX_PARALLEL_GEO_CALLS at a time. Like crop, a farmer with no usable land has none.
  const readMap = async (frCentralId, landRows) => {
    const keys = await landKeysOf(frCentralId, config, { landData: landRows });
    return keys.length ? geo.fetchMapRows(keys, config.dataProfiles.mapData) : [];
  };

  const readFarmer = async (farmer) => {
    const frCentralId = farmer.frCentralId;
    let landData;
    let landOwnershipData;
    let cropSurveyData;
    let mapData;
    if (PARALLEL) {
      const landTask = wantsLand ? readLand(frCentralId) : undefined;
      const ownershipTask = wantsOwnership ? readOwnership(frCentralId) : undefined;
      const cropTask = wantsCrop ? (async () => readCrop(frCentralId, cropReusesLand ? await landTask : undefined))() : undefined;
      const mapTask = wantsMap ? (async () => readMap(frCentralId, cropReusesLand ? await landTask : undefined))() : undefined;
      [landData, landOwnershipData, cropSurveyData, mapData] = await Promise.all([landTask, ownershipTask, cropTask, mapTask]);
    } else {
      if (wantsLand) landData = await readLand(frCentralId);
      if (wantsOwnership) landOwnershipData = await readOwnership(frCentralId);
      if (wantsCrop) cropSurveyData = await readCrop(frCentralId, landData);
      if (wantsMap) mapData = await readMap(frCentralId, landData);
    }
    // Always in the same key order, whichever finished first.
    const item = { farmerData: farmer };
    if (wantsLand) item.landData = landData;
    if (wantsOwnership) item.landOwnershipData = landOwnershipData;
    if (wantsCrop) item.cropSurveyData = cropSurveyData;
    if (wantsMap) item.mapData = mapData;
    return item;
  };

  // The farmers of one request are independent of each other, so up to MAX_PARALLEL_FARMERS are read at the same
  // time. The answer keeps the order the farmers were found in.
  let seekResponseItems;
  try {
    seekResponseItems = await mapLimit(matchedFarmers, MAX_PARALLEL_FARMERS, readFarmer);
  } catch (err) {
    if (err instanceof geo.GeoRegistryError) {
      console.error(`[seek] service_id=${serviceId}: ${err.message}`);
      return {
        httpStatus: err.httpStatus,
        body: {
          header: { ...header, status: 'failed', status_reason_code: err.code },
          message: { transaction_id: message.transaction_id },
          error: errorBody(err.code, 'The geo registry could not be reached. Please try again later.'),
        },
      };
    }
    throw err;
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
  };
}

// The request a service defines in request_attributes: the accepted field names, which
// profile each belongs to (with the column it filters), and any mistakes in the setup.
function collectRequestDefinition(config) {
  const accepted = [];
  const problems = [];
  const byProfile = {};
  for (const [profile, list] of Object.entries(config.requestAttributes || {})) {
    const parsed = parseRequestAttributes(list);
    problems.push(...parsed.problems);
    byProfile[profile] = parsed.mappings;
    accepted.push(...parsed.mappings.map((m) => m.requestField));
  }
  return { accepted: [...new Set(accepted)].sort(), byProfile, problems };
}

// The (village LGD code, survey number) pairs of a farmer's land, each once. Reuses the land rows
// already fetched when they carry both; otherwise asks the land profile for just those two columns,
// so a service need not return them in its own land section. A parcel missing either is skipped.
async function landKeysOf(frCentralId, config, item) {
  const have = config.dataProfiles.landData || [];
  let rows;
  if (Array.isArray(item.landData) && have.includes('plotVillageLgdCode') && have.includes('surveyNumber')) {
    rows = item.landData;
  } else {
    const data = await callGraphQL('landData', buildLandQuery(['plotVillageLgdCode', 'surveyNumber']), { filter: [{ field: 'frCentralId', value: frCentralId }] });
    rows = data.farmerLand || [];
  }
  const seen = new Set();
  const keys = [];
  for (const row of rows) {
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

module.exports = { resolveSeekResponse };

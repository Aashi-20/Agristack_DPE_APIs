// Run: node test/enrollment-and-map.test.js   (no ClickHouse, Redis or network needed)
const assert = require('assert');
const path = require('path');

// The sender check and the Redis/ClickHouse clients are replaced by stand-ins before the app code loads.
// Packages that are only needed by parts this test does not use are replaced too, so no npm install is needed to run it.
const Module = require('module');
const fakes = { uuid: { v4: () => '00000000-0000-4000-8000-000000000000' } };
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (fakes[request]) return fakes[request];
  try { return origLoad.call(this, request, ...rest); } catch (e) { if (e.code === 'MODULE_NOT_FOUND' && /Cannot find module '[^./]/.test(e.message)) return {}; throw e; }
};
const stub = (rel, exports) => { const p = require.resolve(path.join('..', rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
stub('src/config/senderServiceMap.js', { isSenderMappedToService: async () => true });
stub('src/db/redisClient.js', { getRedisClient: async () => ({ get: async () => null, set: async () => {} }) });
stub('src/db/clickhouse.js', {});

const { expandMapAttributes, MAP_ATTRIBUTES, unknownMapAttributes } = require('../src/geo/mapProfile');
const { resolveLookupSeek, isLookupService } = require('../src/orchestrator/resolveLookupSeek');

const HASH = 'a'.repeat(64);
let calls = [];
const realFetch = global.fetch;
let reply = { status: 200, body: { status: 'Approved with land', farmer_id: '10002875597', enrollment_id: '6_69_412_62200_005112', farmer_name: 'Ram Parkash' } };
global.fetch = async (url, opts) => {
  calls.push({ url, opts });
  if (reply.throw) { const e = new Error('boom'); e.cause = { code: 'ECONNREFUSED' }; throw e; }
  return { status: reply.status, ok: reply.status >= 200 && reply.status < 300, json: async () => reply.body };
};

const header = { sender_id: 'S1', receiver_id: 'R1', version: '1.0.0' };
const req = (queryParam) => ({ header, message: { transaction_id: 'T1', seek_request: { service_id: 'SVC', query_param: queryParam } } });
const cfg = (attrs, requestAttributes) => ({ dataProfiles: { enrollmentDetails: attrs }, requestAttributes: { enrollmentDetails: requestAttributes } });

(async () => {
  let n = 0; const ok = (m) => console.log(`ok ${++n} - ${m}`);

  // ---- map: centroid / geometry choice
  assert.deepEqual(expandMapAttributes([]), Object.keys(MAP_ATTRIBUTES)); ok('map: empty list = all five');
  assert.deepEqual(expandMapAttributes(['centroid']), ['villageLgdCode', 'surveyNumber', 'centroidLat', 'centroidLong']); ok('map: centroid only');
  assert.deepEqual(expandMapAttributes(['geometry']), ['villageLgdCode', 'surveyNumber', 'geometry']); ok('map: geometry only');
  assert.deepEqual(expandMapAttributes(['geometry', 'centroid']).sort(), Object.keys(MAP_ATTRIBUTES).sort()); ok('map: both');
  assert.deepEqual(expandMapAttributes(['surveyNumber', 'centroidLat']), ['surveyNumber', 'centroidLat']); ok('map: old explicit lists unchanged');
  assert.deepEqual(expandMapAttributes(['surveyNumber', 'centroid']), ['surveyNumber', 'centroidLat', 'centroidLong']); ok('map: centroid inside an explicit list');
  assert.deepEqual(unknownMapAttributes(expandMapAttributes(['centriod'])), ['centriod']); ok('map: a typo is reported');

  // ---- enrollment, service config defaults
  delete process.env.ENROLLMENT_API_URL; delete process.env.ENROLLMENT_API_KEY; delete process.env.STATE_LGD_CODE;
  let r = await resolveLookupSeek(req({ hashAadhaar: HASH }), cfg(['status'], ['hashAadhaar']));
  assert.equal(r.httpStatus, 500); assert.match(r.body.error.message, /ENROLLMENT_API_\*/); assert.match(r.body.error.message, /STATE_LGD_CODE/); ok('enrollment: refused while the server is not set up');

  process.env.ENROLLMENT_API_URL = 'https://fr.example.test/farmerRegistry/getFarmerStatus';
  process.env.ENROLLMENT_API_KEY = 'KEY-PLACEHOLDER';
  process.env.STATE_LGD_CODE = '6';
  const all = ['status', 'farmerId', 'enrollmentId', 'farmerName'];
  r = await resolveLookupSeek(req({ hashAadhaar: HASH }), cfg(all, ['hashAadhaar']));
  assert.equal(r.httpStatus, 200); assert.equal(r.body.header.status, 'succeed');
  assert.deepEqual(r.body.message.seek_response[0].enrollmentDetails, [{ status: 'Approved with land', farmerId: '10002875597', enrollmentId: '6_69_412_62200_005112', farmerName: 'Ram Parkash' }]); ok('enrollment: row returned with the four attributes');
  const call = calls[calls.length - 1];
  assert.equal(call.url, process.env.ENROLLMENT_API_URL); assert.equal(call.opts.method, 'POST');
  assert.equal(call.opts.headers['x-api-key'], 'KEY-PLACEHOLDER'); assert.equal(call.opts.headers.Referer, 'https://fr.example.test');
  assert.deepEqual(JSON.parse(call.opts.body), { state_lgd_code: '6', hash_aadhaar: HASH }); ok('enrollment: API called with key, Referer, state (from STATE_LGD_CODE) and the hash');
  assert.deepEqual(r.auditMeta.farmerIds, ['10002875597']); ok('enrollment: audit names the farmer');

  r = await resolveLookupSeek(req({ hashAadhaar: HASH }), cfg(['status', 'farmerName'], ['hashAadhaar']));
  assert.deepEqual(r.body.message.seek_response[0].enrollmentDetails, [{ status: 'Approved with land', farmerName: 'Ram Parkash' }]); ok('enrollment: only the listed attributes');

  r = await resolveLookupSeek(req({ hashAadhaar: HASH, stateLgdCode: '6' }), cfg(all, ['hashAadhaar', 'stateLgdCode']));
  assert.equal(r.httpStatus, 200); assert.equal(JSON.parse(calls[calls.length - 1].opts.body).state_lgd_code, '6'); ok('enrollment: state taken from the request when the service lists it');
  r = await resolveLookupSeek(req({ hashAadhaar: HASH, stateLgdCode: '9' }), cfg(all, ['hashAadhaar', 'stateLgdCode']));
  assert.equal(r.httpStatus, 400); assert.match(r.body.error.message, /does not match/); ok('enrollment: another state refused, not forwarded');
  const before = calls.length;
  r = await resolveLookupSeek(req({ hashAadhaar: 'not-a-hash' }), cfg(all, ['hashAadhaar']));
  assert.equal(r.httpStatus, 400); assert.equal(calls.length, before); ok('enrollment: a bad hash is refused before any call');
  r = await resolveLookupSeek(req({}), cfg(all, ['hashAadhaar'])); assert.equal(r.body.error.code, 'MISSING_INPUT'); ok('enrollment: hash is required');
  r = await resolveLookupSeek(req({ hashAadhaar: HASH, extra: '1' }), cfg(all, ['hashAadhaar'])); assert.equal(r.body.error.code, 'INVALID_INPUT'); ok('enrollment: unknown fields refused');
  r = await resolveLookupSeek(req({ hashAadhaar: HASH }), cfg(all, ['hashAadhaar', 'surveyNumber'])); assert.equal(r.httpStatus, 500); ok('enrollment: wrong request attributes in the service are reported');
  r = await resolveLookupSeek(req({ hashAadhaar: HASH }), cfg(['status', 'oops'], ['hashAadhaar'])); assert.match(r.body.error.message, /unknown attribute/); ok('enrollment: unknown attribute reported');

  reply = { status: 404, body: {} };
  r = await resolveLookupSeek(req({ hashAadhaar: HASH }), cfg(all, ['hashAadhaar']));
  assert.equal(r.httpStatus, 200); assert.deepEqual(r.body.message.seek_response, []); ok('enrollment: not found = empty answer');
  reply = { status: 200, body: {} };
  r = await resolveLookupSeek(req({ hashAadhaar: HASH }), cfg(all, ['hashAadhaar'])); assert.deepEqual(r.body.message.seek_response, []); ok('enrollment: empty body = empty answer');
  reply = { status: 500, body: { message: 'x' } };
  r = await resolveLookupSeek(req({ hashAadhaar: HASH }), cfg(all, ['hashAadhaar']));
  assert.equal(r.httpStatus, 502); assert.equal(r.body.error.code, 'ENROLLMENT_API_UNAVAILABLE');
  assert.ok(!JSON.stringify(r).includes(HASH) && !JSON.stringify(r).includes('KEY-PLACEHOLDER') && !JSON.stringify(r).includes('example.test')); ok('enrollment: registry error -> 502 with no hash, key or URL in the answer');
  reply = { throw: true };
  r = await resolveLookupSeek(req({ hashAadhaar: HASH }), cfg(all, ['hashAadhaar'])); assert.equal(r.httpStatus, 502); ok('enrollment: unreachable -> 502');

  assert.equal(isLookupService({ dataProfiles: { enrollmentDetails: all } }), true); assert.equal(isLookupService({ dataProfiles: { farmerData: ['frCentralId'], enrollmentDetails: all } }), false); ok('enrollment: a lookup service, never with a farmer part');

  // ---- the real config loader: rows -> config (needs only the stubs above)
  const sc = require('../src/config/serviceConfig');
  const row = (key, allowed, requested = []) => ({ service_id: 'SVC', service_name: 'n', profile_key: key, allowed_attributes: allowed, request_attributes: requested });
  const load = async (rows) => {
    require.cache[require.resolve('../src/db/clickhouse.js')].exports.query = async () => ({ json: async () => rows });
    return sc.getServiceConfig(`SVC-${Math.random()}`);
  };
  let c = await load([row('mapData', ['centroid'])]);
  assert.deepEqual(c.dataProfiles.mapData, ['villageLgdCode', 'surveyNumber', 'centroidLat', 'centroidLong']); assert.deepEqual(c.requestAttributes.mapData, ['villageLgdCode', 'surveyNumber']); ok('config: mapData centroid-only service, input defaulted');
  c = await load([row('mapData', ['geometry', 'centroid'])]); assert.equal(c.dataProfiles.mapData.length, 5); ok('config: mapData both');
  c = await load([row('enrollmentDetails', [])]);
  assert.deepEqual(c.dataProfiles.enrollmentDetails, ['status', 'farmerId', 'enrollmentId', 'farmerName']); assert.deepEqual(c.requestAttributes.enrollmentDetails, ['hashAadhaar']); ok('config: enrollmentDetails with empty lists = all attributes, searched by hashAadhaar');
  c = await load([row('enrollmentDetails', ['status'], ['hashAadhaar', 'stateLgdCode'])]); assert.deepEqual(c.requestAttributes.enrollmentDetails, ['hashAadhaar', 'stateLgdCode']); ok('config: stateLgdCode kept as an input when listed');

  global.fetch = realFetch;
  console.log(`\nall ${n} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });

const clickhouse = require('../../db/clickhouse');
const { getRequestedFields, projectFields, toFilterObject, buildWhereClause } = require('../../utils/graphqlFields');
const fieldMap = require('./fieldMap');
const filterTypeMap = require('./filterTypeMap');

// The most land parcels one query may carry (the farmer flow sends them in batches of 100).
const MAX_LAND_KEYS = 200;

// Crop survey profile, read from crop_survey_mv_dist in the same database as
// the farmer tables (CLICKHOUSE_DB). Same shape as the land / ownership
// profiles: the field list the caller selects becomes the SELECT column list.
const resolvers = {
  Query: {
    cropSurvey: async (_parent, { filter }, _ctx, info) => {
      const requestedFields = getRequestedFields(info);
      // 'landKeys' is internal: for one farmer, the farmer flow passes that farmer's land as a JSON
      // list of { villageLgdCode, surveyNumber } pairs, so a service can ask for crop on THAT farmer's
      // land. Crop is looked up by village LGD code + survey number, as everywhere else: each pair
      // becomes (village_lgd_code = ? AND survey_number = ?), every value bound as a parameter, and
      // the pairs are OR-ed together. It is never searchable from outside: it is not in
      // filterTypeMap, so no service can be configured with it.
      const list = filter || [];
      const landKeysEntry = list.find((f) => f.field === 'landKeys');
      const filterObj = toFilterObject(list.filter((f) => f.field !== 'landKeys'), filterTypeMap);
      const where = buildWhereClause(filterObj, fieldMap, filterTypeMap);
      let whereSql = where ? where.whereSql : '';
      const params = where ? { ...where.params } : {};
      if (landKeysEntry) {
        let keys;
        try {
          keys = JSON.parse(landKeysEntry.value);
        } catch {
          throw new Error('landKeys must be a JSON list of {villageLgdCode, surveyNumber}');
        }
        const valid = Array.isArray(keys) && keys.every((k) => k && typeof k === 'object'
          && /^\d{1,10}$/.test(String(k.villageLgdCode)) && Number(k.villageLgdCode) <= 4294967295
          && typeof k.surveyNumber === 'string' && k.surveyNumber.trim() !== '');
        if (!valid) {
          throw new Error('landKeys must be a JSON list of {villageLgdCode, surveyNumber}: a whole-number village code and a non-empty survey number');
        }
        if (keys.length > MAX_LAND_KEYS) {
          throw new Error(`landKeys is limited to ${MAX_LAND_KEYS} land parcels per query`);
        }
        if (keys.length === 0) return []; // an empty OR is invalid SQL, and means no land
        const ors = keys.map((k, i) => {
          params[`lk${i}v`] = String(k.villageLgdCode);
          params[`lk${i}s`] = k.surveyNumber;
          return `(village_lgd_code = {lk${i}v:UInt32} AND survey_number = {lk${i}s:String})`;
        });
        whereSql = `${whereSql ? `${whereSql} AND ` : ''}(${ors.join(' OR ')})`;
      }
      if (!whereSql) {
        throw new Error('cropSurvey requires at least one filter field (e.g. villageLgdCode, surveyNumber)');
      }

      const columns = requestedFields.map((f) => fieldMap[f]).filter(Boolean);

      const sql = `
        SELECT ${columns.join(', ')}
        FROM crop_survey_mv_dist
        WHERE ${whereSql}
      `;

      const result = await clickhouse.query({
        query: sql,
        query_params: params,
        format: 'JSONEachRow',
      });
      const rows = await result.json();

      return rows.map((row) => projectFields(row, requestedFields, fieldMap));
    },
  },
};

module.exports = resolvers;

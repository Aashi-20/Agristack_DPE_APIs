// Input fields this profile can be filtered by, with the ClickHouse type each
// binds as (GraphQL hands everything over as a string, so the type matters).
module.exports = {
  villageLgdCode: 'UInt32',
  surveyNumber: 'String',
  // Added for services that ask for one crop, year and season (APEDA). These are the
  // column types of crop_survey_mv_dist.
  farmId: 'String',
  cropCode: 'String',
  year: 'String',
  season: 'String',
};
// Not in this map on purpose: the internal-only list filter 'landKeys' (see resolvers.js).
// Keeping it out means no service can ever be configured to expose it as an input.

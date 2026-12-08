// The MAP profile (profile key: mapData): the geometry of a survey number, with the centroid of the plot.
//
// Unlike the other profiles it is NOT read from ClickHouse through GraphQL: the rows come from the state's Geo Registry
// API (see geoRegistryClient.js). Everything else about it works like any other profile: a service lists it in
// aiu_service_config with the attributes it returns, and it is searched by village LGD code and survey number.
//
// What the Geo Registry returns for one village + survey number is a list of
//   { centroid: { X, Y, type: "Point" }, geometry: { type: "MultiPolygon", coordinates: [...] },
//     survey_number, village_lgd_code }
// and each element becomes one flat row with the attribute names below. The centroid is split into two numbers
// (X is the longitude, Y the latitude); the geometry stays a GeoJSON object exactly as the registry sent it.
const MAP_ATTRIBUTES = {
  villageLgdCode: "Int",
  surveyNumber: "String",
  centroidLat: "Float",
  centroidLong: "Float",
  geometry: "GeoJSON",
};

// What mapData can be searched by. Both are always needed: the registry takes exactly one village and one survey number.
const MAP_FILTER_TYPES = { villageLgdCode: "UInt32", surveyNumber: "String" };

function toRow(e) {
  return {
    villageLgdCode: e?.village_lgd_code ?? null,
    surveyNumber: e?.survey_number ?? null,
    centroidLat: e?.centroid?.Y ?? null,
    centroidLong: e?.centroid?.X ?? null,
    geometry: e?.geometry ?? null,
  };
}

// Only the attributes the service lists are returned, in the order it lists them.
function project(rows, attributes) {
  return rows.map((r) => Object.fromEntries(attributes.map((a) => [a, r[a]])));
}

// WHAT A SERVICE CHOOSES FOR mapData (allowed_attributes of its mapData row). Two choices, in any combination:
//   ['centroid']              the centroid only         -> villageLgdCode, surveyNumber, centroidLat, centroidLong
//   ['geometry']              the geometry (the map)    -> villageLgdCode, surveyNumber, geometry
//   ['centroid', 'geometry']  both                      -> all five
//   []                        both (the default)        -> all five
// villageLgdCode and surveyNumber always come with the row, so each row says which survey number it belongs to.
// A list that names the individual attributes (villageLgdCode, surveyNumber, centroidLat, centroidLong, geometry) keeps
// working exactly as before; 'centroid' inside such a list simply stands for centroidLat + centroidLong.
function expandMapAttributes(list) {
  const chosen = list || [];
  if (chosen.length === 0) return Object.keys(MAP_ATTRIBUTES);
  const out = [];
  const add = (a) => { if (!out.includes(a)) out.push(a); };
  if (chosen.every((a) => a === 'centroid' || a === 'geometry')) { add('villageLgdCode'); add('surveyNumber'); }
  for (const a of chosen) {
    if (a === 'centroid') { add('centroidLat'); add('centroidLong'); } else add(a);
  }
  return out;
}

const unknownMapAttributes = (list) => (list || []).filter((a) => !(a in MAP_ATTRIBUTES));

module.exports = { MAP_ATTRIBUTES, MAP_FILTER_TYPES, toRow, project, unknownMapAttributes, expandMapAttributes };

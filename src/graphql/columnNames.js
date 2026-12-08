// Five farmer columns are named differently from state to state, because each
// state's farmer_data table (and the demographic / land / ownership tables
// built from it) was created with its own naming:
//
//   API attribute            camelCase columns       snake_case columns
//                            (Chhattisgarh,          (Maharashtra)
//                             Telangana, Kerala)
//   farmerType               farmerType              farmer_type
//   ownerType                ownerType               owner_type
//   ownershipShareType       ownershipShareType      ownership_share_type
//   jointOwnershipShareType  jointOwnershipShareType joint_ownership_share_type
//   tenureType               tenureType              tenure_type
//
// The API's own attribute names never change; only the database column the
// field maps to does. FARMER_COLUMN_NAMES picks the set:
//     (unset) or camelCase   exactly the behaviour every other state has today
//     snake_case             Maharashtra
// Defaulting to camelCase means deploying this code anywhere that does not set
// it behaves exactly as before.
const raw = String(process.env.FARMER_COLUMN_NAMES ?? '').trim();
const wanted = raw.toLowerCase();
const RECOGNISED = ['', 'camelcase', 'snake_case'];
const STYLE = wanted === 'snake_case' ? 'snake_case' : 'camelCase';

function col(camelCaseColumn, snakeCaseColumn) {
  return STYLE === 'snake_case' ? snakeCaseColumn : camelCaseColumn;
}

// Lines for the startup banner (src/index.js).
function startupLines() {
  const lines = [
    STYLE === 'snake_case'
      ? '  Farmer column names:    snake_case (FARMER_COLUMN_NAMES=snake_case -- owner_type, tenure_type, ...)'
      : '  Farmer column names:    camelCase (default -- ownerType, tenureType, ...; set FARMER_COLUMN_NAMES=snake_case for Maharashtra)',
  ];
  if (!RECOGNISED.includes(wanted)) {
    lines.push(`  [config] FARMER_COLUMN_NAMES='${raw}' is not recognised (use snake_case or camelCase) -- using camelCase.`);
  }
  return lines;
}

module.exports = { col, STYLE, startupLines };

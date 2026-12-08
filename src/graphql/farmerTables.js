// Which ClickHouse table the LAND and the LAND OWNERSHIP profiles read from.
//
// Both read the wide base table farmer_data_dist, and only the rows that are not deleted: is_deleted is empty or 0. Nothing
// has to be set in .env for that.
//
// To point a deployment back at other tables (a state that does not have farmer_data_dist), set
//   LAND_TABLE=farmer_land_dist
//   LAND_OWNERSHIP_TABLE=farmer_land_ownership_dist
// The is_deleted condition is only added when the table read is farmer_data_dist (the only table that has that column).
//
// A table name may be written as name or database.name. Anything else stops the app at start with a clear message, because
// reading some other table than the one meant would be worse than not starting.
const BASE_TABLE = 'farmer_data_dist';
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;

function tableFrom(settingName, fallback) {
  const raw = process.env[settingName];
  if (raw === undefined || raw.trim() === '') return fallback;
  const name = raw.trim();
  if (!NAME_PATTERN.test(name)) {
    throw new Error(`${settingName}="${raw}" is not a valid table name. Use a name such as farmer_data_dist, or database.name.`);
  }
  return name;
}

const LAND_TABLE = tableFrom('LAND_TABLE', BASE_TABLE);
const LAND_OWNERSHIP_TABLE = tableFrom('LAND_OWNERSHIP_TABLE', BASE_TABLE);

// The WHERE conditions of a query on `table`: the search conditions, and for the base table also "not deleted".
const whereClause = (table, whereSql) =>
  table.split('.').pop() === BASE_TABLE ? `(${whereSql}) AND (is_deleted IS NULL OR is_deleted = 0)` : whereSql;

module.exports = { LAND_TABLE, LAND_OWNERSHIP_TABLE, whereClause };

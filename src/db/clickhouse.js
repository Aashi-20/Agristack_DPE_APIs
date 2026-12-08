const { createClient } = require('@clickhouse/client');

// The most connections the app may have open to ClickHouse at the same moment. When every connection is busy, a query
// that needs one waits until one is free, so this is the limit on how many queries can be in flight together.
// Set CLICKHOUSE_MAX_OPEN_CONNECTIONS in .env to change it (a whole number of at least 1). The default is 50.
const configuredMaxConnections = Number(process.env.CLICKHOUSE_MAX_OPEN_CONNECTIONS);
const MAX_OPEN_CONNECTIONS = Number.isInteger(configuredMaxConnections) && configuredMaxConnections >= 1 ? configuredMaxConnections : 50;

// Single shared ClickHouse client used by every profile resolver.
// All reads hit the Distributed tables (*_dist), never the shards directly.
const clickhouse = createClient({
  host: process.env.CLICKHOUSE_HOST || 'http://10.128.2.135:8123',
  username: process.env.CLICKHOUSE_USER || 'default',
  password: process.env.CLICKHOUSE_PASSWORD || 'clickhouse',
  database: process.env.CLICKHOUSE_DB || 'dpe_db',
  max_open_connections: MAX_OPEN_CONNECTIONS,
});

module.exports = clickhouse;

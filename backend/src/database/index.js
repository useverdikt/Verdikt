"use strict";

const { runMigrations } = require("./runMigrations");
const query = require("./query");

/**
 * Connects to PostgreSQL and applies pending migrations. Call once at process startup (and in tests).
 */
async function initDatabase() {
  await runMigrations();
  // Envelope columns are required by V2 ingest/GET. Fail closed if 054 has not
  // been applied — do not start application writes against a pre-V2 schema.
  const { assertProductionEnvelopeSchema } = require("./productionEnvelopeSchema");
  await assertProductionEnvelopeSchema();
}

module.exports = {
  initDatabase,
  queryOne: query.queryOne,
  queryAll: query.queryAll,
  run: query.run,
  transaction: query.transaction,
  query: query.query,
  closePool: query.closePool
};

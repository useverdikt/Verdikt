"use strict";

const { queryAll } = require("./query");

let productionEnvelopeSchemaReady = false;

/**
 * V2 envelope columns must exist before application writes. Startup runs
 * migrations first (`initDatabase` → `runMigrations`). This check fails closed
 * if application code is started against a database that has not applied 054.
 */
async function assertProductionEnvelopeSchema() {
  if (productionEnvelopeSchemaReady) return;
  const rows = await queryAll(
    `
    SELECT table_name, column_name
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND (
         (table_name = 'production_observations' AND column_name IN ('envelope_json', 'batch_id'))
         OR (table_name = 'outcome_alignments' AND column_name = 'observation_ids_json')
       )
    `
  );
  const found = new Set(rows.map((r) => `${r.table_name}.${r.column_name}`));
  const required = [
    "production_observations.envelope_json",
    "production_observations.batch_id",
    "outcome_alignments.observation_ids_json"
  ];
  const missing = required.filter((name) => !found.has(name));
  if (missing.length > 0) {
    const err = new Error(
      `Production evidence envelope schema is missing (${missing.join(", ")}). Apply migration 054_production_evidence_envelope before starting the application.`
    );
    err.code = "production_envelope_schema_missing";
    throw err;
  }
  productionEnvelopeSchemaReady = true;
}

module.exports = { assertProductionEnvelopeSchema };

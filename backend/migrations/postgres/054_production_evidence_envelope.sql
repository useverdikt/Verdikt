-- V2 additive production evidence envelope. No backfill; historical rows stay NULL.
-- Deploy order: apply this migration before starting application code that writes
-- envelope_json / batch_id / observation_ids_json. Startup runs migrations first.
-- Rollback of application code is safe while these nullable columns remain.
-- Do not DROP these columns in production without an explicit rollback plan.
ALTER TABLE production_observations
  ADD COLUMN IF NOT EXISTS envelope_json TEXT,
  ADD COLUMN IF NOT EXISTS batch_id TEXT;

ALTER TABLE outcome_alignments
  ADD COLUMN IF NOT EXISTS observation_ids_json TEXT;

-- Author vs. Verifier provenance metadata on releases, signals, and frozen certification snapshots.
-- Additive nullable columns only; legacy rows remain valid and HMAC canonical payloads stay unchanged.

ALTER TABLE releases
  ADD COLUMN IF NOT EXISTS author_provenance_json TEXT;

ALTER TABLE signals
  ADD COLUMN IF NOT EXISTS provenance_json TEXT;

ALTER TABLE certification_snapshots
  ADD COLUMN IF NOT EXISTS provenance_snapshot_json TEXT;

"use strict";

const { queryOne, run } = require("../database");
const { nowIso } = require("../lib/time");
const { computeEvidenceHash } = require("@useverdikt/shared/verdictEngine");

/**
 * Persist verdict-time evidence. The first cert-like snapshot is frozen; a later
 * verdict replaces an earlier non-cert-like one (a pre-prod UNCERTIFIED release
 * re-evaluated to CERTIFIED must freeze the certifying evidence). allowUpdate
 * (override path) always replaces.
 */
async function persistCertificationSnapshot({
  releaseId,
  workspaceId,
  thresholdMap,
  signalMap,
  status,
  provenanceSnapshot = null,
  allowUpdate = false,
  tx = null
}) {
  const runFn = tx ? (sql, params) => tx.run(sql, params) : run;
  const evidenceHash = computeEvidenceHash(thresholdMap, signalMap);
  const frozenAt = nowIso();
  const statusAtVerdict = String(status || "").toUpperCase();
  const provenanceJson =
    provenanceSnapshot && typeof provenanceSnapshot === "object"
      ? JSON.stringify(provenanceSnapshot)
      : null;

  if (allowUpdate) {
    await runFn(
      `INSERT INTO certification_snapshots
         (release_id, workspace_id, status_at_verdict, threshold_snapshot_json, signal_snapshot_json, evidence_hash, frozen_at, provenance_snapshot_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT(release_id) DO UPDATE SET
         status_at_verdict = excluded.status_at_verdict,
         threshold_snapshot_json = excluded.threshold_snapshot_json,
         signal_snapshot_json = excluded.signal_snapshot_json,
         evidence_hash = excluded.evidence_hash,
         frozen_at = excluded.frozen_at,
         provenance_snapshot_json = COALESCE(excluded.provenance_snapshot_json, certification_snapshots.provenance_snapshot_json)`,
      [
        releaseId,
        workspaceId,
        statusAtVerdict,
        JSON.stringify(thresholdMap || {}),
        JSON.stringify(signalMap || {}),
        evidenceHash,
        frozenAt,
        provenanceJson
      ]
    );
  } else {
    await runFn(
      `INSERT INTO certification_snapshots
         (release_id, workspace_id, status_at_verdict, threshold_snapshot_json, signal_snapshot_json, evidence_hash, frozen_at, provenance_snapshot_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT(release_id) DO UPDATE SET
         status_at_verdict = excluded.status_at_verdict,
         threshold_snapshot_json = excluded.threshold_snapshot_json,
         signal_snapshot_json = excluded.signal_snapshot_json,
         evidence_hash = excluded.evidence_hash,
         frozen_at = excluded.frozen_at,
         provenance_snapshot_json = COALESCE(excluded.provenance_snapshot_json, certification_snapshots.provenance_snapshot_json)
       WHERE certification_snapshots.status_at_verdict NOT IN ('CERTIFIED', 'CERTIFIED_WITH_OVERRIDE')`,
      [
        releaseId,
        workspaceId,
        statusAtVerdict,
        JSON.stringify(thresholdMap || {}),
        JSON.stringify(signalMap || {}),
        evidenceHash,
        frozenAt,
        provenanceJson
      ]
    );
  }

  return { evidence_hash: evidenceHash, frozen_at: frozenAt };
}

async function getCertificationSnapshot(releaseId) {
  const row = await queryOne("SELECT * FROM certification_snapshots WHERE release_id = $1", [releaseId]);
  if (!row) return null;
  let threshold_map = {};
  let signal_map = {};
  let provenance_snapshot = null;
  try {
    threshold_map = JSON.parse(row.threshold_snapshot_json || "{}");
  } catch {
    threshold_map = {};
  }
  try {
    signal_map = JSON.parse(row.signal_snapshot_json || "{}");
  } catch {
    signal_map = {};
  }
  if (row.provenance_snapshot_json) {
    try {
      const parsed = JSON.parse(row.provenance_snapshot_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance_snapshot = parsed;
      }
    } catch {
      provenance_snapshot = null;
    }
  }
  return {
    release_id: row.release_id,
    workspace_id: row.workspace_id,
    status_at_verdict: row.status_at_verdict,
    threshold_map,
    signal_map,
    provenance_snapshot,
    evidence_hash: row.evidence_hash,
    frozen_at: row.frozen_at
  };
}

module.exports = {
  computeEvidenceHash,
  persistCertificationSnapshot,
  getCertificationSnapshot
};

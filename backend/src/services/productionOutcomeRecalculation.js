"use strict";

/**
 * productionOutcomeRecalculation.js
 *
 * Auditable, idempotent historical recalculation for production alignments
 * after tightening deriveActualOutcome (requiring positive runtime evidence
 * for HEALTHY and worst-observed breach aggregation).
 *
 * Guarantees:
 * - Raw `production_observations` rows are never deleted or mutated.
 * - `outcome_alignments.incident_ref` and `recommended_verdict` are preserved.
 * - Post-alignment side effects (Slack nudges, calibration auto-apply) are suppressed.
 * - Historical `THRESHOLD_SUGGESTION_APPLIED` rows caused by false CAUTIOUS
 *   outcomes are identified and reported, never automatically reversed.
 * - Mutations run per-workspace under `pg_advisory_xact_lock(hashtext(workspaceId))`,
 *   then per-release `prod_align:<releaseId>` locks in sorted release order,
 *   then row locks. Live alignment uses the same workspace-then-release order.
 *   Recalc appends a hash-chained `PRODUCTION_ALIGNMENTS_RECOMPUTED` audit event.
 */

const { queryAll, queryOne, transaction } = require("../database");
const { nowIso } = require("../lib/time");
const { safeJsonParse } = require("../lib/safeJson");
const { writeAudit } = require("./audit");
const { parseRecommendationBlob } = require("./intelligenceBuilder");
const {
  aggregateProductionObservations,
  deriveActualOutcome,
  deriveAlignment,
  computeOutcomeAlignment,
  computeProductionAdjustment
} = require("./productionFeedback");

function incrementTransition(map, fromVal, toVal) {
  const key = `${fromVal || "NULL"}->${toVal || "NULL"}`;
  map[key] = (map[key] || 0) + 1;
}

async function resolveRecommendedVerdict(releaseId, existingVerdict, dbQueryOne) {
  const intel = await dbQueryOne(
    "SELECT recommendation_json, decision_json FROM release_intelligence WHERE release_id = $1",
    [releaseId]
  );
  const rec = intel ? parseRecommendationBlob(intel.recommendation_json, intel.decision_json) : null;
  if (rec?.recommended_verdict) return rec.recommended_verdict;
  return existingVerdict || null;
}

/**
 * Identify historical threshold changes applied from CAUTIOUS prod-alignment
 * suggestions for the given release IDs. Read-only: never reverses thresholds.
 */
async function findFalseCautiousThresholdApplications(workspaceId, releaseIds, opts = {}) {
  if (!workspaceId || !Array.isArray(releaseIds) || releaseIds.length === 0) return [];
  const dbQueryAll = opts.tx ? opts.tx.queryAll.bind(opts.tx) : opts.queryAllFn || queryAll;
  const targetSet = new Set(releaseIds);

  const rows = await dbQueryAll(
    `
    SELECT id, actor_type, actor_name, details_json, created_at
      FROM audit_events
     WHERE workspace_id = $1
       AND event_type = 'THRESHOLD_SUGGESTION_APPLIED'
     ORDER BY id ASC
  `,
    [workspaceId]
  );

  const matches = [];
  for (const row of rows) {
    const details = safeJsonParse(row.details_json, null);
    if (!details || typeof details !== "object") continue;
    if (details.source !== "prod_alignment") continue;
    if (String(details.alignment || "").toUpperCase() !== "CAUTIOUS") continue;
    const relId = details.release_id || details.basis_window?.release_id || null;
    if (!relId || !targetSet.has(relId)) continue;

    matches.push({
      audit_id: row.id,
      release_id: relId,
      release_version: details.release_version || null,
      suggestion_id: details.suggestion_id || null,
      signal_id: details.signal_id || null,
      direction: details.direction || null,
      previous: details.previous || null,
      applied: details.applied || null,
      auto_applied: details.auto_applied === true,
      actor_type: row.actor_type,
      actor_name: row.actor_name,
      applied_at: row.created_at
    });
  }

  return matches;
}

async function listWorkspacesWithProductionData(opts = {}) {
  const dbQueryAll = opts.queryAllFn || queryAll;
  const rows = await dbQueryAll(`
    SELECT DISTINCT workspace_id FROM (
      SELECT workspace_id FROM outcome_alignments
      UNION
      SELECT workspace_id FROM vcs_monitoring_windows WHERE inferred_outcome = 'HEALTHY'
      UNION
      SELECT workspace_id FROM production_adjustment_cache
    ) ws
    WHERE workspace_id IS NOT NULL
    ORDER BY workspace_id ASC
  `);
  return rows.map((r) => r.workspace_id);
}

/**
 * Dry-run analysis of how a workspace's stored alignments will change under
 * the corrected classifier. Performs zero writes.
 */
async function analyzeWorkspaceProductionAlignments(workspaceId, opts = {}) {
  if (!workspaceId) throw new Error("workspaceId is required");
  const dbQueryAll = opts.tx ? opts.tx.queryAll.bind(opts.tx) : opts.queryAllFn || queryAll;
  const dbQueryOne = opts.tx ? opts.tx.queryOne.bind(opts.tx) : opts.queryOneFn || queryOne;

  const alignmentRows = await dbQueryAll(
    `
    SELECT release_id, workspace_id, recommended_verdict, actual_outcome, alignment, incident_ref
      FROM outcome_alignments
     WHERE workspace_id = $1
     ORDER BY computed_at ASC, release_id ASC
  `,
    [workspaceId]
  );

  const legacyVcsWindows = await dbQueryAll(
    `
    SELECT release_id
      FROM vcs_monitoring_windows
     WHERE workspace_id = $1
       AND inferred_outcome = 'HEALTHY'
     ORDER BY release_id ASC
  `,
    [workspaceId]
  );

  const changes = [];
  const outcomeTransitions = {};
  const alignmentTransitions = {};
  const falseCautiousReleaseIds = [];
  let skippedNoObservations = 0;
  let unchanged = 0;

  for (const row of alignmentRows) {
    const postRows = await dbQueryAll(
      "SELECT signal_name, value, source, metadata_json FROM production_observations WHERE release_id = $1 ORDER BY id ASC",
      [row.release_id]
    );
    if (postRows.length === 0) {
      skippedNoObservations += 1;
      continue;
    }

    const window = await dbQueryOne(
      "SELECT monitoring_start FROM vcs_monitoring_windows WHERE release_id = $1",
      [row.release_id]
    );
    const postMap = aggregateProductionObservations(postRows, {
      monitoringStart: window?.monitoring_start || null
    });
    const { outcome: nextOutcome } = deriveActualOutcome(postMap);
    const recommendedVerdict = await resolveRecommendedVerdict(row.release_id, row.recommended_verdict, dbQueryOne);
    const nextAlignment = deriveAlignment(recommendedVerdict, nextOutcome);

    const outcomeChanged = row.actual_outcome !== nextOutcome;
    const alignmentChanged = row.alignment !== nextAlignment;

    if (outcomeChanged || alignmentChanged) {
      if (outcomeChanged) incrementTransition(outcomeTransitions, row.actual_outcome, nextOutcome);
      if (alignmentChanged) incrementTransition(alignmentTransitions, row.alignment, nextAlignment);
      if (row.alignment === "CAUTIOUS" && nextAlignment !== "CAUTIOUS") {
        falseCautiousReleaseIds.push(row.release_id);
      }
      changes.push({
        release_id: row.release_id,
        previous_outcome: row.actual_outcome,
        next_outcome: nextOutcome,
        previous_alignment: row.alignment,
        next_alignment: nextAlignment,
        has_incident_ref: Boolean(row.incident_ref)
      });
    } else {
      unchanged += 1;
    }
  }

  const falseCautiousThresholdChanges = await findFalseCautiousThresholdApplications(
    workspaceId,
    falseCautiousReleaseIds,
    { tx: opts.tx, queryAllFn: dbQueryAll }
  );

  return {
    workspace_id: workspaceId,
    total_alignments: alignmentRows.length,
    alignments_to_update: changes.length,
    unchanged_alignments: unchanged,
    skipped_no_observations: skippedNoObservations,
    outcome_transitions: outcomeTransitions,
    alignment_transitions: alignmentTransitions,
    legacy_vcs_healthy_windows: legacyVcsWindows.length,
    false_cautious_release_ids: falseCautiousReleaseIds,
    false_cautious_threshold_changes: falseCautiousThresholdChanges,
    changes
  };
}

/**
 * Recompute stored alignments and production_adjustment_cache for a workspace
 * inside one workspace-locked transaction. Preserves raw observations and
 * incident_ref, suppresses post-alignment notifications/auto-apply, and writes
 * an audit event summarizing transitions and any false-CAUTIOUS threshold edits.
 */
async function recomputeWorkspaceProductionAlignments(workspaceId, opts = {}) {
  if (!workspaceId) throw new Error("workspaceId is required");
  const {
    actorName = "production_outcome_recalculation",
    updateVcsWindowLabels = true,
    includeBackup = false,
    transactionFn = transaction,
    writeAuditFn = writeAudit
  } = opts;

  return transactionFn(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [workspaceId]);

    const lockReleaseRows = await tx.queryAll(
      `
      SELECT release_id FROM (
        SELECT release_id FROM outcome_alignments WHERE workspace_id = $1
        UNION
        SELECT release_id FROM production_observations WHERE workspace_id = $1
      ) locked
      ORDER BY release_id ASC
    `,
      [workspaceId]
    );
    for (const row of lockReleaseRows) {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`prod_align:${row.release_id}`]);
    }

    const priorAlignments = await tx.queryAll(
      `
      SELECT *
        FROM outcome_alignments
       WHERE workspace_id = $1
       ORDER BY computed_at ASC, release_id ASC
       FOR UPDATE
    `,
      [workspaceId]
    );
    const priorAdjustmentCache = await tx.queryOne(
      "SELECT * FROM production_adjustment_cache WHERE workspace_id = $1",
      [workspaceId]
    );
    const legacyVcsWindows = await tx.queryAll(
      `
      SELECT release_id
        FROM vcs_monitoring_windows
       WHERE workspace_id = $1
         AND inferred_outcome = 'HEALTHY'
       ORDER BY release_id ASC
       FOR UPDATE
    `,
      [workspaceId]
    );

    const backup = includeBackup
      ? {
          workspace_id: workspaceId,
          captured_at: nowIso(),
          outcome_alignments: priorAlignments,
          production_adjustment_cache: priorAdjustmentCache || null,
          vcs_healthy_window_release_ids: legacyVcsWindows.map((w) => w.release_id)
        }
      : null;

    const changes = [];
    const outcomeTransitions = {};
    const alignmentTransitions = {};
    const falseCautiousReleaseIds = [];
    let skippedNoObservations = 0;
    let unchanged = 0;

    for (const row of priorAlignments) {
      const postRows = await tx.queryAll(
        "SELECT signal_name, value, source FROM production_observations WHERE release_id = $1 ORDER BY id ASC",
        [row.release_id]
      );
      if (postRows.length === 0) {
        skippedNoObservations += 1;
        continue;
      }

      const recomputed = await computeOutcomeAlignment(row.release_id, workspaceId, {
        suppressEffects: true,
        tx
      });
      if (!recomputed) {
        skippedNoObservations += 1;
        continue;
      }

      const outcomeChanged = row.actual_outcome !== recomputed.actualOutcome;
      const alignmentChanged = row.alignment !== recomputed.alignment;
      if (outcomeChanged || alignmentChanged) {
        if (outcomeChanged) incrementTransition(outcomeTransitions, row.actual_outcome, recomputed.actualOutcome);
        if (alignmentChanged) incrementTransition(alignmentTransitions, row.alignment, recomputed.alignment);
        if (row.alignment === "CAUTIOUS" && recomputed.alignment !== "CAUTIOUS") {
          falseCautiousReleaseIds.push(row.release_id);
        }
        changes.push({
          release_id: row.release_id,
          previous_outcome: row.actual_outcome,
          next_outcome: recomputed.actualOutcome,
          previous_alignment: row.alignment,
          next_alignment: recomputed.alignment,
          incident_ref_preserved: Boolean(row.incident_ref)
        });
      } else {
        unchanged += 1;
      }
    }

    let vcsWindowsUpdated = 0;
    if (updateVcsWindowLabels && legacyVcsWindows.length > 0) {
      const relIds = legacyVcsWindows.map((w) => w.release_id);
      const updated = await tx.run(
        `
        UPDATE vcs_monitoring_windows
           SET inferred_outcome = 'NO_INCIDENT_FOUND'
         WHERE workspace_id = $1
           AND inferred_outcome = 'HEALTHY'
           AND release_id = ANY($2::text[])
      `,
        [workspaceId, relIds]
      );
      vcsWindowsUpdated = Number(updated?.changes || 0);
    }

    const rebuiltAdjustment = await computeProductionAdjustment(workspaceId, { tx });

    const falseCautiousThresholdChanges = await findFalseCautiousThresholdApplications(
      workspaceId,
      falseCautiousReleaseIds,
      { tx }
    );

    const cacheChanged =
      !priorAdjustmentCache ||
      Number(priorAdjustmentCache.sample_count) !== Number(rebuiltAdjustment.sample_count) ||
      Number(priorAdjustmentCache.confidence_modifier) !== Number(rebuiltAdjustment.confidence_modifier);

    let auditWritten = false;
    if (changes.length > 0 || vcsWindowsUpdated > 0 || cacheChanged) {
      await writeAuditFn({
        workspaceId,
        eventType: "PRODUCTION_ALIGNMENTS_RECOMPUTED",
        actorType: "SYSTEM",
        actorName,
        details: {
          reason: "runtime_health_integrity_correction",
          total_alignments: priorAlignments.length,
          alignments_updated: changes.length,
          unchanged_alignments: unchanged,
          skipped_no_observations: skippedNoObservations,
          outcome_transitions: outcomeTransitions,
          alignment_transitions: alignmentTransitions,
          affected_release_ids: changes.map((c) => c.release_id),
          vcs_windows_relabeled: vcsWindowsUpdated,
          adjustment_cache_sample_count: rebuiltAdjustment.sample_count,
          adjustment_cache_confidence_modifier: rebuiltAdjustment.confidence_modifier,
          false_cautious_threshold_changes_count: falseCautiousThresholdChanges.length,
          false_cautious_threshold_audit_ids: falseCautiousThresholdChanges.map((t) => t.audit_id)
        },
        tx
      });
      auditWritten = true;
    }

    return {
      workspace_id: workspaceId,
      total_alignments: priorAlignments.length,
      alignments_updated: changes.length,
      unchanged_alignments: unchanged,
      skipped_no_observations: skippedNoObservations,
      outcome_transitions: outcomeTransitions,
      alignment_transitions: alignmentTransitions,
      vcs_windows_relabeled: vcsWindowsUpdated,
      adjustment_cache: rebuiltAdjustment,
      false_cautious_release_ids: falseCautiousReleaseIds,
      false_cautious_threshold_changes: falseCautiousThresholdChanges,
      audit_written: auditWritten,
      changes,
      ...(backup ? { backup } : {})
    };
  });
}

module.exports = {
  findFalseCautiousThresholdApplications,
  listWorkspacesWithProductionData,
  analyzeWorkspaceProductionAlignments,
  recomputeWorkspaceProductionAlignments
};

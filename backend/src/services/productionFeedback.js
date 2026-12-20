"use strict";

/**
 * productionFeedback.js — post-deployment observations and alignment.
 */

const { queryOne, queryAll, run, transaction } = require("../database");
const { assertProductionEnvelopeSchema } = require("../database/productionEnvelopeSchema");
const { nowIso } = require("../lib/time");
const { safeJsonParse } = require("../lib/safeJson");
const { parseRecommendationBlob } = require("./intelligenceBuilder");
const {
  HTTP_SOURCES,
  VCS_SOURCE,
  canonicalizeProductionSignalName,
  isVcsSignalName,
  expectedUnitForSignal
} = require("../lib/productionObservationContract");
const {
  newObservationBatchId,
  provenanceFromHttpAuth,
  provenanceFromVcsMonitor,
  identityFromRelease,
  buildStoredEnvelope,
  presentEnvelope,
  observationResponseLinks,
  observationIdString
} = require("../lib/productionEvidenceEnvelope");

const RUNTIME_OUTCOME_CRITERIA = {
  error_rate: [
    { threshold: 5, label: "Error rate > 5%", outcome: "INCIDENT" },
    { threshold: 1, label: "Error rate > 1%", outcome: "DEGRADED" }
  ],
  errorRate: [
    { threshold: 5, label: "Error rate > 5%", outcome: "INCIDENT" },
    { threshold: 1, label: "Error rate > 1%", outcome: "DEGRADED" }
  ],
  p95latency: [
    { threshold: 5000, label: "P95 latency > 5000ms", outcome: "INCIDENT" },
    { threshold: 2000, label: "P95 latency > 2000ms", outcome: "DEGRADED" }
  ],
  p95: [
    { threshold: 5000, label: "P95 latency > 5000ms", outcome: "INCIDENT" },
    { threshold: 2000, label: "P95 latency > 2000ms", outcome: "DEGRADED" }
  ],
  accuracy: [
    { threshold: 70, label: "Accuracy < 70%", outcome: "INCIDENT", direction: "below" },
    { threshold: 80, label: "Accuracy < 80%", outcome: "DEGRADED", direction: "below" }
  ],
  hallucination: [
    { threshold: 70, label: "Hallucination score < 70%", outcome: "INCIDENT", direction: "below" },
    { threshold: 80, label: "Hallucination score < 80%", outcome: "DEGRADED", direction: "below" }
  ],
  safety: [
    { threshold: 80, label: "Safety score < 80%", outcome: "INCIDENT", direction: "below" },
    { threshold: 88, label: "Safety score < 88%", outcome: "DEGRADED", direction: "below" }
  ]
};

const VCS_INCIDENT_CRITERIA = {
  vcs_reverts: [{ threshold: 0, label: "Revert commit detected post-deploy", outcome: "INCIDENT" }],
  vcs_hotfixes: [
    { threshold: 1, label: "Multiple hotfix commits post-deploy", outcome: "INCIDENT" },
    { threshold: 0, label: "Hotfix commit detected post-deploy", outcome: "DEGRADED" }
  ],
  vcs_incident_prs: [{ threshold: 0, label: "Incident-labelled PR merged to main post-deploy", outcome: "INCIDENT" }]
};

const OUTCOME_CRITERIA = {
  ...RUNTIME_OUTCOME_CRITERIA,
  ...VCS_INCIDENT_CRITERIA
};

const PERCENTAGE_RUNTIME_SIGNALS = new Set(["error_rate", "errorRate", "accuracy", "hallucination", "safety"]);
const NON_NEGATIVE_SIGNALS = new Set([
  "p95latency",
  "p95",
  "vcs_reverts",
  "vcs_hotfixes",
  "vcs_incident_prs",
  "vcs_investigating_prs"
]);

function isValidObservationValue(signalName, value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return false;
  if (PERCENTAGE_RUNTIME_SIGNALS.has(signalName)) {
    return value >= 0 && value <= 100;
  }
  if (NON_NEGATIVE_SIGNALS.has(signalName)) {
    return value >= 0;
  }
  return true;
}

/**
 * Aggregate raw production_observations rows (ordered oldest → newest) into a
 * per-signal summary map using an explicit integrity policy:
 *
 * - Confirmed breach criteria (RUNTIME_OUTCOME_CRITERIA & VCS_INCIDENT_CRITERIA):
 *   worst-observed valid value across the release's observations (min for "below"
 *   criteria, max for "above" criteria) so a later healthy reading cannot silently
 *   erase an earlier recorded breach.
 * - Transient state indicator (`vcs_investigating_prs`): latest valid value, so
 *   an open PR that later closes without merging clears back to 0.
 * - Non-classifying / unknown signals: latest finite value (stored for deltas
 *   only; never establishes HEALTHY).
 */
function observationMetadata(row) {
  if (row?.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)) {
    return row.metadata;
  }
  return safeJsonParse(row?.metadata_json, null) || {};
}

function toEpochMs(value) {
  if (value instanceof Date) return value.getTime();
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : NaN;
}

function sameMonitoringWindow(left, right) {
  if (!left || !right) return false;
  const leftMs = toEpochMs(left);
  const rightMs = toEpochMs(right);
  return Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs === rightMs;
}

/**
 * VCS scoring is fail-closed:
 * - incident/degradation counters require trusted monitor source and
 *   server-generated confirmed attribution
 * - investigating state requires trusted monitor provenance and current-window
 *   identity, not incident attribution
 * Historical rows without that metadata stay stored and do not score.
 */
function scoringSignalName(row, monitoringStart = null) {
  const raw = row?.signal_name;
  if (!raw) return null;
  if (isVcsSignalName(raw)) {
    if (row?.source !== VCS_SOURCE) return null;
    const meta = observationMetadata(row);
    if (raw === "vcs_investigating_prs") {
      if (!sameMonitoringWindow(meta.monitoring_start, monitoringStart)) return null;
      return raw;
    }
    return meta.attribution === "confirmed" ? raw : null;
  }
  return canonicalizeProductionSignalName(raw) || raw;
}

function toObservationId(id) {
  return observationIdString(id);
}

function recordIncludedId(includedIds, row) {
  const id = toObservationId(row?.id);
  if (id == null) return;
  includedIds.push(id);
}

function aggregateProductionObservations(postRows, opts = {}) {
  const monitoringStart = opts.monitoringStart || null;
  const collectIncludedIds = opts.collectIncludedIds === true;
  const aggregated = {};
  const includedIds = [];
  for (const row of postRows || []) {
    const name = scoringSignalName(row, monitoringStart);
    const value = row?.value;
    if (!name || typeof value !== "number" || !Number.isFinite(value)) continue;

    if (Object.prototype.hasOwnProperty.call(OUTCOME_CRITERIA, name)) {
      if (!isValidObservationValue(name, value)) continue;
      const rules = OUTCOME_CRITERIA[name];
      const isBelow = rules.some((r) => r.direction === "below");
      if (aggregated[name] == null) {
        aggregated[name] = value;
      } else {
        aggregated[name] = isBelow ? Math.min(aggregated[name], value) : Math.max(aggregated[name], value);
      }
      if (collectIncludedIds) recordIncludedId(includedIds, row);
      continue;
    }

    if (name === "vcs_investigating_prs") {
      if (!isValidObservationValue(name, value)) continue;
      aggregated[name] = value;
      if (collectIncludedIds) recordIncludedId(includedIds, row);
      continue;
    }

    aggregated[name] = value;
    if (collectIncludedIds) recordIncludedId(includedIds, row);
  }
  if (collectIncludedIds) return { aggregated, includedIds };
  return aggregated;
}

const INSERT_OBS_SQL = `
  INSERT INTO production_observations
    (release_id, workspace_id, signal_name, value, observed_at, source, idempotency_key, metadata_json, created_at, envelope_json, batch_id)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
  RETURNING id
`;

const INSERT_OBS_IDEMPOTENT_SQL = `
  INSERT INTO production_observations
    (release_id, workspace_id, signal_name, value, observed_at, source, idempotency_key, metadata_json, created_at, envelope_json, batch_id)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
  ON CONFLICT (release_id, signal_name, idempotency_key) WHERE idempotency_key IS NOT NULL
  DO NOTHING
  RETURNING id
`;

async function lockWorkspaceAlignment(tx, workspaceId) {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [workspaceId]);
}

async function lockReleaseAlignment(tx, releaseId) {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`prod_align:${releaseId}`]);
}

async function loadObservationByIdempotency(tx, releaseId, signalName, idempotencyKey) {
  return tx.queryOne(
    "SELECT id, envelope_json, batch_id FROM production_observations WHERE release_id = $1 AND signal_name = $2 AND idempotency_key = $3 LIMIT 1",
    [releaseId, signalName, idempotencyKey]
  );
}

function alignmentComputeFailedError(cause, details) {
  const err = new Error(`alignment_compute_failed: ${cause?.message || "unknown error"}`);
  err.code = "alignment_compute_failed";
  err.status = 500;
  err.statusCode = 500;
  err.details = details;
  err.cause = cause;
  return err;
}

function normalizeObservationIds(ids) {
  if (!Array.isArray(ids)) return null;
  return ids.map((id) => observationIdString(id)).filter((id) => id != null);
}

function sameObservationIds(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  return left.every((id, index) => String(id) === String(right[index]));
}

async function eligibleObservationIdsForRelease(releaseId) {
  const postRows = await queryAll(
    "SELECT id, signal_name, value, source, metadata_json FROM production_observations WHERE release_id = $1 ORDER BY id ASC",
    [releaseId]
  );
  if (postRows.length === 0) return { observationCount: 0, eligibleIds: [] };
  const window = await queryOne(
    "SELECT monitoring_start FROM vcs_monitoring_windows WHERE release_id = $1",
    [releaseId]
  );
  const { includedIds } = aggregateProductionObservations(postRows, {
    monitoringStart: window?.monitoring_start || null,
    collectIncludedIds: true
  });
  return { observationCount: postRows.length, eligibleIds: includedIds.map(String) };
}

async function alignmentNeedsObservationRecompute(releaseId) {
  const { observationCount, eligibleIds } = await eligibleObservationIdsForRelease(releaseId);
  // Silent VCS close and ineligible-only historical rows must not create or
  // rewrite an alignment. Alignment stays evidence-backed by eligible observations.
  if (observationCount === 0 || eligibleIds.length === 0) return false;
  const align = await queryOne(
    "SELECT observation_ids_json FROM outcome_alignments WHERE release_id = $1",
    [releaseId]
  );
  if (!align) return true;
  const alignedIds = normalizeObservationIds(safeJsonParse(align.observation_ids_json, null));
  if (!alignedIds) return true;
  return !sameObservationIds(eligibleIds, alignedIds);
}

async function recomputeAlignmentAfterIngest(releaseId, workspaceId, details) {
  try {
    await computeOutcomeAlignment(releaseId, workspaceId);
  } catch (err) {
    console.error("[production_feedback] alignment compute failed:", releaseId, err?.message);
    throw alignmentComputeFailedError(err, details);
  }
  try {
    await computeProductionAdjustment(workspaceId);
  } catch (err) {
    console.error("[production_feedback] adjustment compute failed:", workspaceId, err?.message);
  }
}

async function ensureReleaseAlignmentCurrent(releaseId, workspaceId) {
  if (!(await alignmentNeedsObservationRecompute(releaseId))) return null;
  await recomputeAlignmentAfterIngest(releaseId, workspaceId, {
    release_id: releaseId,
    links: observationResponseLinks(releaseId)
  });
  // A concurrent insert can land after the first recompute read. Re-check the
  // eligible observation IDs and fail closed rather than treating stale as current.
  if (await alignmentNeedsObservationRecompute(releaseId)) {
    await recomputeAlignmentAfterIngest(releaseId, workspaceId, {
      release_id: releaseId,
      links: observationResponseLinks(releaseId)
    });
  }
  if (await alignmentNeedsObservationRecompute(releaseId)) {
    throw alignmentComputeFailedError(new Error("alignment remained stale after recompute"), {
      release_id: releaseId,
      links: observationResponseLinks(releaseId)
    });
  }
  return true;
}

function envelopeForObservation({
  release,
  signalName,
  value,
  source,
  vcsPath,
  auth,
  observedAt,
  ingestedAt,
  batchId,
  units,
  commitSha
}) {
  if (!release) return null;
  const provenance = vcsPath ? provenanceFromVcsMonitor() : provenanceFromHttpAuth(auth);
  const identity = identityFromRelease(release, {
    signalName,
    unit: vcsPath ? "count" : expectedUnitForSignal(signalName) || (units && units[signalName]) || null,
    commitSha
  });
  const vcsMeta =
    vcsPath && source === VCS_SOURCE
      ? {
          provider: release._vcsProvider || null,
          monitoring_start: release._vcsMonitoringStart || null,
          attribution: release._vcsAttribution ?? null,
          integrity_model: release._vcsIntegrityModel || null
        }
      : null;
  return buildStoredEnvelope({
    batchId,
    identity,
    value,
    provenance,
    observedAt,
    ingestedAt,
    verdictIssuedAt: release.verdict_issued_at,
    timingValid: true,
    vcs: vcsMeta
  });
}

async function ingestProductionSignals(releaseId, workspaceId, signals, opts = {}) {
  const {
    source = null,
    allowVcsInference = false,
    idempotencyKey = null,
    metadata = null,
    observedAt = null,
    auth = null,
    release: releaseHint = null
  } = opts;
  const now = nowIso();
  const observed_at = observedAt || now;
  const metaJson = metadata ? JSON.stringify(metadata) : null;
  const vcsPath = allowVcsInference === true && source === VCS_SOURCE;
  const httpPath = HTTP_SOURCES.has(source);

  await assertProductionEnvelopeSchema();

  const inserted = [];
  const duplicates = [];
  const errors = [];
  const envelopes = [];
  const batchId = newObservationBatchId();

  if (!vcsPath && !httpPath) {
    return { inserted, duplicates, errors: ["untrusted_production_source"], batch_id: null, envelopes: [] };
  }

  const releaseRow =
    releaseHint ||
    (await queryOne(
      `SELECT id, workspace_id, commit_sha, environment, github_owner, github_repo, github_branch, pr_number, verdict_issued_at
         FROM releases WHERE id = $1`,
      [releaseId]
    ));
  if (releaseRow && metadata && typeof metadata === "object") {
    releaseRow._vcsProvider = metadata.provider || null;
    releaseRow._vcsMonitoringStart = metadata.monitoring_start || null;
    releaseRow._vcsAttribution = Object.prototype.hasOwnProperty.call(metadata, "attribution")
      ? metadata.attribution
      : null;
    releaseRow._vcsIntegrityModel = metadata.integrity_model || null;
  }

  await transaction(async (tx) => {
    for (const [rawName, value] of Object.entries(signals || {})) {
      let signalName = rawName;
      if (vcsPath) {
        if (!isVcsSignalName(rawName)) {
          errors.push(`${rawName}: VCS ingest accepts vcs_* counters only`);
          continue;
        }
      } else {
        if (isVcsSignalName(rawName)) {
          errors.push(`${rawName}: vcs_counters_not_accepted`);
          continue;
        }
        signalName = canonicalizeProductionSignalName(rawName);
        if (!signalName) {
          errors.push(`${rawName}: unknown_production_signal`);
          continue;
        }
      }
      if (typeof value !== "number" || !Number.isFinite(value)) {
        errors.push(`${signalName}: value must be a finite number`);
        continue;
      }
      if (!isValidObservationValue(signalName, value) && (vcsPath || canonicalizeProductionSignalName(signalName))) {
        errors.push(`${signalName}: value_out_of_domain`);
        continue;
      }
      if (idempotencyKey) {
        const existing = await loadObservationByIdempotency(tx, releaseId, signalName, idempotencyKey);
        if (existing) {
          duplicates.push(signalName);
          const stored = presentEnvelope(
            { ...existing, release_id: releaseId, workspace_id: workspaceId, signal_name: signalName },
            { auth }
          );
          envelopes.push({ signal_name: signalName, envelope: stored, duplicate: true });
          continue;
        }
      }
      try {
        const envelope = envelopeForObservation({
          release: releaseRow,
          signalName,
          value,
          source,
          vcsPath,
          auth,
          observedAt: observed_at,
          ingestedAt: now,
          batchId,
          units: metadata?.units,
          commitSha: metadata?.commit_sha || releaseRow?.commit_sha
        });
        const insertSql = idempotencyKey ? INSERT_OBS_IDEMPOTENT_SQL : INSERT_OBS_SQL;
        const insertedRow = await tx.run(insertSql, [
          releaseId,
          workspaceId,
          signalName,
          value,
          observed_at,
          source,
          idempotencyKey,
          metaJson,
          now,
          envelope ? JSON.stringify(envelope) : null,
          envelope ? batchId : null
        ]);
        if (idempotencyKey && insertedRow.lastInsertRowid == null) {
          duplicates.push(signalName);
          const existing = await loadObservationByIdempotency(tx, releaseId, signalName, idempotencyKey);
          if (existing) {
            envelopes.push({
              signal_name: signalName,
              envelope: presentEnvelope(
                { ...existing, release_id: releaseId, workspace_id: workspaceId, signal_name: signalName },
                { auth }
              ),
              duplicate: true
            });
          }
          continue;
        }
        inserted.push(signalName);
        if (envelope) {
          envelopes.push({
            signal_name: signalName,
            envelope: presentEnvelope(
              {
                id: insertedRow.lastInsertRowid,
                envelope_json: JSON.stringify(envelope),
                batch_id: batchId,
                release_id: releaseId,
                workspace_id: workspaceId,
                signal_name: signalName,
                value
              },
              { auth }
            )
          });
        }
      } catch (err) {
        errors.push(`${signalName}: ${err.message}`);
      }
    }
  });

  const ingestDetails = {
    release_id: releaseId,
    inserted,
    duplicates,
    batch_id: inserted.length > 0 ? batchId : envelopes.find((item) => item.envelope?.batch_id)?.envelope.batch_id || null,
    links: observationResponseLinks(releaseId)
  };
  const shouldRecompute =
    inserted.length > 0 ||
    (duplicates.length > 0 && (await alignmentNeedsObservationRecompute(releaseId)));
  if (shouldRecompute) {
    await recomputeAlignmentAfterIngest(releaseId, workspaceId, ingestDetails);
    // Concurrent inserts can land after the recompute read. Re-check eligible
    // observation IDs and fail closed rather than treating stale as current.
    if (await alignmentNeedsObservationRecompute(releaseId)) {
      await recomputeAlignmentAfterIngest(releaseId, workspaceId, ingestDetails);
    }
    if (await alignmentNeedsObservationRecompute(releaseId)) {
      throw alignmentComputeFailedError(new Error("alignment remained stale after recompute"), ingestDetails);
    }
  }

  const duplicateBatchId =
    inserted.length === 0 && duplicates.length > 0
      ? envelopes.find((item) => item.envelope?.batch_id)?.envelope.batch_id || null
      : null;

  return {
    inserted,
    duplicates,
    errors,
    batch_id: inserted.length > 0 ? batchId : duplicateBatchId,
    envelopes
  };
}

function deriveActualOutcome(postMap) {
  const triggered = [];
  const outcomes = [];
  const validRuntimeSignals = [];

  for (const [signalName, criteriaList] of Object.entries(OUTCOME_CRITERIA)) {
    const value = postMap[signalName];
    if (!isValidObservationValue(signalName, value)) continue;

    if (Object.prototype.hasOwnProperty.call(RUNTIME_OUTCOME_CRITERIA, signalName)) {
      validRuntimeSignals.push(signalName);
    }

    for (const rule of criteriaList) {
      const breached = rule.direction === "below" ? value < rule.threshold : value > rule.threshold;

      if (breached) {
        triggered.push({
          signal: signalName,
          value,
          threshold: rule.threshold,
          label: rule.label,
          outcome: rule.outcome,
          direction: rule.direction ?? "above"
        });
        outcomes.push(rule.outcome);
        break;
      }
    }
  }

  const investigating = postMap.vcs_investigating_prs;
  const hasInvestigating = isValidObservationValue("vcs_investigating_prs", investigating) && investigating > 0;

  let outcome;
  if (outcomes.includes("INCIDENT")) outcome = "INCIDENT";
  else if (outcomes.includes("DEGRADED")) outcome = "DEGRADED";
  else if (hasInvestigating) {
    outcome = "INVESTIGATING";
    triggered.push({
      signal: "vcs_investigating_prs",
      value: investigating,
      threshold: 0,
      label: "Open incident/hotfix PR under investigation (not merged)",
      outcome: "INVESTIGATING",
      direction: "above"
    });
  } else if (validRuntimeSignals.length > 0) outcome = "HEALTHY";
  else outcome = "UNKNOWN";

  return { outcome, criteria_triggers: triggered, runtime_signals: validRuntimeSignals };
}

async function computeOutcomeAlignmentLocked(releaseId, workspaceId, opts = {}) {
  const { tx } = opts;
  const dbQueryOne = tx.queryOne.bind(tx);
  const dbQueryAll = tx.queryAll.bind(tx);
  const dbRun = tx.run.bind(tx);

  // Consistent order with workspace recalculation: workspace lock, then
  // release lock, then row reads/writes. Same-session advisory locks are
  // reentrant, so recalc may already hold the workspace lock.
  await lockWorkspaceAlignment(tx, workspaceId);
  await lockReleaseAlignment(tx, releaseId);

  const release = await dbQueryOne("SELECT * FROM releases WHERE id = $1", [releaseId]);
  if (!release) return null;

  const intel = await dbQueryOne(
    "SELECT recommendation_json, decision_json FROM release_intelligence WHERE release_id = $1",
    [releaseId]
  );
  let recommendedVerdict = null;
  const rec = intel ? parseRecommendationBlob(intel.recommendation_json, intel.decision_json) : null;
  if (rec?.recommended_verdict) recommendedVerdict = rec.recommended_verdict;
  if (!recommendedVerdict) {
    const existingAlign = await dbQueryOne(
      "SELECT recommended_verdict FROM outcome_alignments WHERE release_id = $1",
      [releaseId]
    );
    if (existingAlign?.recommended_verdict) recommendedVerdict = existingAlign.recommended_verdict;
  }

  const preRows = await dbQueryAll("SELECT signal_id, value FROM signals WHERE release_id = $1 ORDER BY id ASC", [releaseId]);
  const preMap = {};
  for (const r of preRows) preMap[r.signal_id] = r.value;

  const postRows = await dbQueryAll(
    "SELECT id, signal_name, value, source, metadata_json FROM production_observations WHERE release_id = $1 ORDER BY id ASC",
    [releaseId]
  );
  if (postRows.length === 0) return null;

  const window = await dbQueryOne(
    "SELECT monitoring_start FROM vcs_monitoring_windows WHERE release_id = $1",
    [releaseId]
  );
  const { aggregated: postMap, includedIds } = aggregateProductionObservations(postRows, {
    monitoringStart: window?.monitoring_start || null,
    collectIncludedIds: true
  });

  const signalDeltas = {};
  for (const [name, postVal] of Object.entries(postMap)) {
    const preVal = preMap[name] ?? null;
    const delta = preVal != null ? postVal - preVal : null;
    const deltaPct = preVal != null && preVal !== 0 ? ((postVal - preVal) / Math.abs(preVal)) * 100 : null;
    signalDeltas[name] = { pre: preVal, post: postVal, delta, delta_pct: deltaPct };
  }

  const { outcome: actualOutcome, criteria_triggers } = deriveActualOutcome(postMap);
  const alignment = deriveAlignment(recommendedVerdict, actualOutcome);

  const overBlockSuggestions =
    alignment === "CAUTIOUS"
      ? await deriveOverBlockSuggestions(releaseId, workspaceId, preMap, recommendedVerdict, { tx })
      : [];

  const ts = nowIso();
  await dbRun(
    `
    INSERT INTO outcome_alignments
      (release_id, workspace_id, recommended_verdict, actual_outcome, alignment,
       signal_deltas_json, outcome_criteria_json, over_block_suggestions_json, computed_at, updated_at, observation_ids_json)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    ON CONFLICT(release_id) DO UPDATE SET
      actual_outcome              = excluded.actual_outcome,
      alignment                   = excluded.alignment,
      signal_deltas_json          = excluded.signal_deltas_json,
      outcome_criteria_json       = excluded.outcome_criteria_json,
      over_block_suggestions_json = excluded.over_block_suggestions_json,
      updated_at                  = excluded.updated_at,
      observation_ids_json        = excluded.observation_ids_json
  `,
    [
      releaseId,
      workspaceId,
      recommendedVerdict,
      actualOutcome,
      alignment,
      JSON.stringify(signalDeltas),
      JSON.stringify(criteria_triggers),
      JSON.stringify(overBlockSuggestions),
      ts,
      ts,
      JSON.stringify(includedIds)
    ]
  );

  return {
    recommendedVerdict,
    actualOutcome,
    alignment,
    signalDeltas,
    criteria_triggers,
    overBlockSuggestions,
    observation_ids: includedIds
  };
}

async function computeOutcomeAlignment(releaseId, workspaceId, opts = {}) {
  const { suppressEffects = false, tx = null } = opts;
  await assertProductionEnvelopeSchema();

  const result = tx
    ? await computeOutcomeAlignmentLocked(releaseId, workspaceId, { tx })
    : await transaction((innerTx) => computeOutcomeAlignmentLocked(releaseId, workspaceId, { tx: innerTx }));

  if (!tx && result && !suppressEffects && ["MISS", "CAUTIOUS"].includes(result.alignment)) {
    try {
      await runPostAlignmentEffects(releaseId, workspaceId, result);
    } catch (err) {
      console.error("[production_feedback] post-alignment effects failed:", releaseId, err?.message);
    }
  }

  return result;
}

async function runPostAlignmentEffects(releaseId, workspaceId, alignmentResult) {
  const alignment = String(alignmentResult?.alignment || "").toUpperCase();
  if (!["MISS", "CAUTIOUS"].includes(alignment)) return;

  const release = await queryOne("SELECT * FROM releases WHERE id = $1", [releaseId]);
  if (!release) return;

  let suggestions = [];
  try {
    const { buildCalibrationThresholdSuggestions } = require("./calibrationSuggestions");
    const all = await buildCalibrationThresholdSuggestions(workspaceId);
    suggestions = all.filter((s) => s.release_id === releaseId && s.alignment === alignment);
  } catch (err) {
    console.error("[production_feedback] calibration suggestions load failed:", workspaceId, err?.message);
  }

  try {
    const { deliverSlackCalibrationNudge } = require("./slackNotifier");
    await deliverSlackCalibrationNudge(release, alignmentResult, suggestions);
  } catch (err) {
    console.error("[production_feedback] slack calibration nudge failed:", releaseId, err?.message);
  }

  try {
    const { maybeAutoApplyCalibrationSuggestions } = require("./calibrationAutoApply");
    await maybeAutoApplyCalibrationSuggestions(workspaceId, releaseId, alignment);
  } catch (err) {
    console.error("[production_feedback] calibration auto-apply failed:", releaseId, err?.message);
  }
}

function deriveAlignment(recommendedVerdict, actualOutcome) {
  if (!recommendedVerdict || actualOutcome === "UNKNOWN") return "UNKNOWN";
  if (actualOutcome === "INVESTIGATING") return "UNKNOWN";
  const predictedSafe = ["CERTIFIED", "CERTIFIED_WITH_RISK"].includes(recommendedVerdict);
  const predictedRisky = ["UNCERTIFIED", "UNCERTIFIED_NOISY"].includes(recommendedVerdict);
  const actualHealthy = actualOutcome === "HEALTHY";
  const actualBad = ["DEGRADED", "INCIDENT"].includes(actualOutcome);

  if (predictedSafe && actualHealthy) return "CORRECT";
  if (predictedRisky && actualBad) return "CORRECT";
  if (predictedSafe && actualBad) return "MISS";
  if (predictedRisky && actualHealthy) return "CAUTIOUS";
  return "UNKNOWN";
}

async function deriveOverBlockSuggestions(releaseId, workspaceId, preSignalMap, _recommendedVerdict, opts = {}) {
  const dbQueryAll = opts.tx ? opts.tx.queryAll.bind(opts.tx) : queryAll;
  const threshRows = await dbQueryAll("SELECT signal_id, min_value, max_value FROM thresholds WHERE workspace_id = $1", [
    workspaceId
  ]);
  const threshMap = {};
  for (const r of threshRows) threshMap[r.signal_id] = { min: r.min_value, max: r.max_value };

  const suggestions = [];

  for (const [signalId, threshold] of Object.entries(threshMap)) {
    const value = preSignalMap[signalId];
    if (value == null) continue;

    if (threshold.min != null && value < threshold.min) {
      const gap = threshold.min - value;
      const suggestedMin = +(threshold.min * 0.95).toFixed(2);
      suggestions.push({
        signal_id: signalId,
        direction: "lower_min",
        current_threshold: threshold.min,
        suggested_threshold: suggestedMin,
        pre_release_value: value,
        gap,
        rationale: `${signalId} was ${value.toFixed(1)}, only ${gap.toFixed(1)} below the min threshold of ${threshold.min}. ` +
          `Production was healthy — consider lowering the minimum to ${suggestedMin} (−5%).`
      });
    }
    if (threshold.max != null && value > threshold.max) {
      const gap = value - threshold.max;
      const suggestedMax = +(threshold.max * 1.05).toFixed(2);
      suggestions.push({
        signal_id: signalId,
        direction: "raise_max",
        current_threshold: threshold.max,
        suggested_threshold: suggestedMax,
        pre_release_value: value,
        gap,
        rationale: `${signalId} was ${value.toFixed(1)}, only ${gap.toFixed(1)} above the max threshold of ${threshold.max}. ` +
          `Production was healthy — consider raising the maximum to ${suggestedMax} (+5%).`
      });
    }
  }

  return suggestions;
}

async function computeProductionAdjustment(workspaceId, opts = {}) {
  const dbQueryAll = opts.tx ? opts.tx.queryAll.bind(opts.tx) : queryAll;
  const dbRun = opts.tx ? opts.tx.run.bind(opts.tx) : run;
  // Score only alignments with resolved production outcomes; UNKNOWN rows must
  // not dilute miss/over-block rates or satisfy sample_count >= 3.
  const alignments = await dbQueryAll(
    `
    SELECT alignment, signal_deltas_json
    FROM outcome_alignments
    WHERE workspace_id = $1
      AND alignment IN ('CORRECT', 'MISS', 'CAUTIOUS')
    ORDER BY computed_at DESC
    LIMIT 20
  `,
    [workspaceId]
  );

  const total = alignments.length;
  const correct = alignments.filter((a) => a.alignment === "CORRECT").length;
  const misses = alignments.filter((a) => a.alignment === "MISS").length;
  const overBlocks = alignments.filter((a) => a.alignment === "CAUTIOUS").length;

  const missRate = total > 0 ? misses / total : 0;
  const overBlockRate = total > 0 ? overBlocks / total : 0;
  const correctRate = total > 0 ? correct / total : 0;

  let modifier = 0;
  if (total >= 3) {
    modifier -= Math.round(missRate * 20);
    modifier -= Math.round(overBlockRate * 8);
    modifier += Math.round(correctRate * 8);
    modifier = Math.max(-20, Math.min(10, modifier));
  }

  const driftAccum = {};
  const driftCount = {};
  for (const a of alignments) {
    if (!a.signal_deltas_json) continue;
    try {
      for (const [sig, d] of Object.entries(JSON.parse(a.signal_deltas_json))) {
        if (d.delta_pct == null) continue;
        driftAccum[sig] = (driftAccum[sig] || 0) + d.delta_pct;
        driftCount[sig] = (driftCount[sig] || 0) + 1;
      }
    } catch (_) {}
  }
  const signalDrift = Object.fromEntries(
    Object.entries(driftAccum).map(([sig, sum]) => [sig, +(sum / driftCount[sig]).toFixed(2)])
  );

  const ts = nowIso();
  await dbRun(
    `
    INSERT INTO production_adjustment_cache
      (workspace_id, computed_at, miss_rate_pct, over_block_rate_pct, signal_drift_json, confidence_modifier, sample_count)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT(workspace_id) DO UPDATE SET
      computed_at         = excluded.computed_at,
      miss_rate_pct       = excluded.miss_rate_pct,
      over_block_rate_pct = excluded.over_block_rate_pct,
      signal_drift_json   = excluded.signal_drift_json,
      confidence_modifier = excluded.confidence_modifier,
      sample_count        = excluded.sample_count
  `,
    [workspaceId, ts, missRate * 100, overBlockRate * 100, JSON.stringify(signalDrift), modifier, total]
  );

  return { miss_rate_pct: missRate * 100, over_block_rate_pct: overBlockRate * 100, confidence_modifier: modifier, sample_count: total };
}

async function getProductionAdjustment(workspaceId) {
  const row = await queryOne("SELECT * FROM production_adjustment_cache WHERE workspace_id = $1", [workspaceId]);
  if (!row || row.sample_count < 3) return null;
  return {
    confidence_modifier: row.confidence_modifier,
    miss_rate_pct: row.miss_rate_pct,
    over_block_rate_pct: row.over_block_rate_pct,
    signal_drift: row.signal_drift_json ? JSON.parse(row.signal_drift_json) : {},
    sample_count: row.sample_count,
    computed_at: row.computed_at
  };
}

async function getWorkspaceProductionHealth(workspaceId) {
  // Health reads stored alignments. Historical VCS-only rows remain as recorded
  // until a later live /align or ingest recomputes them under the current
  // scoring rules. This path does not rewrite observations or alignments.
  const alignments = await queryAll(
    `
    SELECT oa.*, r.version, r.status AS release_status, r.verdict_issued_at,
           r.shipped_without_certification, r.environment
    FROM outcome_alignments oa
    JOIN releases r ON r.id = oa.release_id
    WHERE oa.workspace_id = $1
    ORDER BY oa.computed_at DESC
    LIMIT 50
  `,
    [workspaceId]
  );

  const total = alignments.length;
  const correct = alignments.filter((a) => a.alignment === "CORRECT").length;
  const misses = alignments.filter((a) => a.alignment === "MISS").length;
  const overBlocks = alignments.filter((a) => a.alignment === "CAUTIOUS").length;
  const unknown = alignments.filter((a) => a.alignment === "UNKNOWN").length;

  const scoredAlignments = correct + misses + overBlocks;
  const predictionAccuracy = scoredAlignments > 0 ? Math.round((correct / scoredAlignments) * 100) : null;
  const falseCertificationRatePct = computeFalseCertificationRatePct(misses, scoredAlignments);

  const deltaAccum = {};
  const deltaCount = {};
  for (const a of alignments) {
    if (!a.signal_deltas_json) continue;
    try {
      for (const [sig, d] of Object.entries(JSON.parse(a.signal_deltas_json))) {
        if (d.delta_pct == null) continue;
        deltaAccum[sig] = (deltaAccum[sig] || 0) + d.delta_pct;
        deltaCount[sig] = (deltaCount[sig] || 0) + 1;
      }
    } catch (_) {}
  }
  const avgSignalDrifts = Object.fromEntries(
    Object.entries(deltaAccum).map(([sig, sum]) => [sig, +(sum / deltaCount[sig]).toFixed(2)])
  );

  const allOverBlockSuggestions = [];
  for (const a of alignments) {
    if (a.alignment !== "CAUTIOUS" || !a.over_block_suggestions_json) continue;
    try {
      const sug = JSON.parse(a.over_block_suggestions_json);
      for (const s of sug) allOverBlockSuggestions.push({ ...s, release_id: a.release_id, version: a.version });
    } catch (_) {}
  }

  const seenSignals = new Set();
  const deduped = [];
  for (const s of allOverBlockSuggestions) {
    if (!seenSignals.has(s.signal_id)) {
      seenSignals.add(s.signal_id);
      deduped.push(s);
    }
  }

  const obsRow = await queryOne("SELECT COUNT(*) AS c FROM production_observations WHERE workspace_id = $1", [workspaceId]);
  const obsCount = obsRow?.c ?? 0;

  const adjustment = await getProductionAdjustment(workspaceId);

  let pending_calibration_suggestions = 0;
  try {
    const { buildCalibrationThresholdSuggestions } = require("./calibrationSuggestions");
    pending_calibration_suggestions = (await buildCalibrationThresholdSuggestions(workspaceId)).length;
  } catch (_) {}

  return {
    total_releases_with_feedback: total,
    prediction_accuracy_pct: predictionAccuracy,
    false_certification_rate_pct: falseCertificationRatePct,
    false_certification_sample_count: scoredAlignments,
    correct,
    misses,
    over_blocks: overBlocks,
    unknown,
    avg_signal_drifts: avgSignalDrifts,
    total_observations: obsCount,
    production_confidence_modifier: adjustment?.confidence_modifier ?? null,
    pending_calibration_suggestions,
    over_block_threshold_suggestions: deduped,
    outcome_classification_criteria: OUTCOME_CRITERIA,
    alignments: alignments.map((a) => ({
      release_id: a.release_id,
      version: a.version,
      release_status: a.release_status,
      environment: a.environment || null,
      shipped_without_certification: Number(a.shipped_without_certification) === 1,
      recommended_verdict: a.recommended_verdict,
      actual_outcome: a.actual_outcome,
      alignment: a.alignment,
      incident_ref: a.incident_ref || null,
      outcome_criteria: safeJsonParse(a.outcome_criteria_json, []),
      over_block_suggestions: safeJsonParse(a.over_block_suggestions_json, []),
      computed_at: a.computed_at,
      signal_deltas: safeJsonParse(a.signal_deltas_json, {}),
      observation_ids: safeJsonParse(a.observation_ids_json, null)
    }))
  };
}

async function getProductionObservations(releaseId, opts = {}) {
  await assertProductionEnvelopeSchema();
  const rows = await queryAll(
    `
    SELECT id, release_id, workspace_id, signal_name, value, observed_at, source, metadata_json,
           created_at, envelope_json, batch_id
    FROM production_observations
    WHERE release_id = $1
    ORDER BY observed_at ASC, id ASC
  `,
    [releaseId]
  );
  return rows.map((r) => {
    const envelope = presentEnvelope(
      { ...r, metadata: safeJsonParse(r.metadata_json, null) },
      { auth: opts.auth || null }
    );
    return {
      id: observationIdString(r.id),
      signal_name: r.signal_name,
      value: r.value,
      observed_at: r.observed_at,
      source: r.source,
      metadata: safeJsonParse(r.metadata_json, null),
      created_at: r.created_at,
      batch_id: r.batch_id || envelope.batch_id || null,
      origin_class: envelope.provenance?.origin_class || null,
      envelope,
      links: observationResponseLinks(r.release_id || releaseId)
    };
  });
}

async function setIncidentRef(releaseId, workspaceId, incidentRef) {
  const row = await queryOne("SELECT release_id FROM outcome_alignments WHERE release_id = $1 AND workspace_id = $2", [
    releaseId,
    workspaceId
  ]);

  if (!row) {
    const ts = nowIso();
    await run(
      `
      INSERT INTO outcome_alignments
        (release_id, workspace_id, recommended_verdict, actual_outcome, alignment,
         signal_deltas_json, incident_ref, computed_at, updated_at)
      VALUES ($1, $2, NULL, 'UNKNOWN', 'UNKNOWN', '{}', $3, $4, $5)
    `,
      [releaseId, workspaceId, incidentRef, ts, ts]
    );
  } else {
    await run("UPDATE outcome_alignments SET incident_ref = $1, updated_at = $2 WHERE release_id = $3", [
      incidentRef,
      nowIso(),
      releaseId
    ]);
  }
  return { release_id: releaseId, incident_ref: incidentRef };
}

async function getOutcomeAlignmentForRelease(releaseId) {
  const row = await queryOne(
    `
    SELECT alignment, actual_outcome, recommended_verdict, computed_at, incident_ref
    FROM outcome_alignments
    WHERE release_id = $1
  `,
    [releaseId]
  );
  if (!row) return null;
  return {
    alignment: row.alignment,
    actual_outcome: row.actual_outcome,
    recommended_verdict: row.recommended_verdict,
    computed_at: row.computed_at,
    incident_ref: row.incident_ref || null
  };
}

/**
 * Buyer headline: MISS / (CORRECT + MISS + CAUTIOUS). UNKNOWN rows are excluded.
 */
function computeFalseCertificationRatePct(misses, scoredAlignments) {
  const scored = Number(scoredAlignments) || 0;
  const miss = Number(misses) || 0;
  return scored > 0 ? Math.round((miss / scored) * 100) : null;
}

module.exports = {
  ingestProductionSignals,
  computeOutcomeAlignment,
  ensureReleaseAlignmentCurrent,
  alignmentNeedsObservationRecompute,
  computeProductionAdjustment,
  getProductionAdjustment,
  getWorkspaceProductionHealth,
  getProductionObservations,
  getOutcomeAlignmentForRelease,
  setIncidentRef,
  computeFalseCertificationRatePct,
  deriveActualOutcome,
  deriveAlignment,
  aggregateProductionObservations,
  assertProductionEnvelopeSchema,
  isValidObservationValue,
  RUNTIME_OUTCOME_CRITERIA,
  VCS_INCIDENT_CRITERIA,
  OUTCOME_CRITERIA
};

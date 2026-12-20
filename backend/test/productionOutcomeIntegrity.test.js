"use strict";

/**
 * Production outcome integrity regression suite.
 *
 * Covers:
 * - False-healthy prevention (VCS silence, vcs_healthy, unknown/invalid metrics)
 * - Positive runtime evidence and preserved VCS incident indicators
 * - Worst-observed breach aggregation vs last-write-wins erasure
 * - Scored-only alignment denominators & downstream calibration/auto_apply guards
 * - Auditable historical recalculation, incident_ref preservation, and false-CAUTIOUS audit reporting
 */

require("./helpers/backendFixtures");

const crypto = require("crypto");
const { afterEach, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const { queryAll, queryOne, run, transaction } = require("../src/database");
const { nowIso } = require("../src/lib/time");
const {
  createApp,
  ensureWorkspaceSeeded,
  seedDefaultThresholdsForTest,
  setUserRole,
  writeAudit
} = require("./helpers/backendFixtures");
const {
  deriveActualOutcome,
  aggregateProductionObservations,
  ingestProductionSignals,
  computeOutcomeAlignment,
  computeProductionAdjustment,
  getWorkspaceProductionHealth,
  alignmentNeedsObservationRecompute
} = require("../src/services/productionFeedback");
const { scanWindow, refreshMonitoringWindowForProd } = require("../src/services/vcsMonitor");
const { verifyAuditIntegrity } = require("../src/services/auditIntegrity");
const {
  analyzeWorkspaceProductionAlignments,
  recomputeWorkspaceProductionAlignments
} = require("../src/services/productionOutcomeRecalculation");

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

async function registerWorkspace(app, label) {
  const email = `prod_integrity_${label}_${crypto.randomBytes(4).toString("hex")}@test.local`;
  const agent = request.agent(app);
  await agent.post("/api/auth/register").send({ email, password: "password123", name: `Integrity ${label}` }).expect(200);
  await agent.post("/api/auth/login").send({ email, password: "password123" }).expect(200);
  const me = await agent.get("/api/auth/me").expect(200);
  const ws = me.body.user.workspace_id;
  await ensureWorkspaceSeeded(ws);
  await seedDefaultThresholdsForTest(ws);
  return { agent, ws };
}

async function createVerdictedRelease(agent, ws, { version, accuracy = 95, minAccuracy = 85 } = {}) {
  await run("UPDATE thresholds SET min_value = $1 WHERE workspace_id = $2 AND signal_id = $3", [
    minAccuracy,
    ws,
    "accuracy"
  ]);
  const created = await agent
    .post(`/api/workspaces/${ws}/releases`)
    .send({ version, release_type: "model_update", commit_sha: crypto.randomBytes(20).toString("hex") })
    .expect(201);
  const releaseId = created.body.id;

  const signals = {
    accuracy,
    safety: 96,
    tone: 92,
    hallucination: 96,
    relevance: 92,
    smoke: 100,
    e2e_regression: 100,
    manual_qa_pct: 100
  };
  await agent.post(`/api/releases/${releaseId}/signals`).send({ source: "manual", signals }).expect(200);
  await agent.post(`/api/releases/${releaseId}/recommendation/compute`).expect(200);
  await run("UPDATE releases SET environment = 'prod' WHERE id = $1", [releaseId]);
  return releaseId;
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function productionIngestBody(releaseId, signals, extra = {}) {
  const rel = await queryOne("SELECT commit_sha, verdict_issued_at FROM releases WHERE id = $1", [releaseId]);
  const units = {};
  for (const name of Object.keys(signals)) {
    if (name === "error_rate" || name === "errorRate") units[name] = "percent";
    else if (name === "p95latency" || name === "p95") units[name] = "ms";
    else units[name] = "score_0_100";
  }
  const verdictMs = Date.parse(rel.verdict_issued_at || "") || Date.now();
  return {
    commit_sha: rel.commit_sha,
    observed_at: new Date(Math.max(Date.now(), verdictMs)).toISOString(),
    signals,
    units,
    ...extra
  };
}

describe("deriveActualOutcome & observation aggregation (unit)", () => {
  it("never classifies vcs_healthy or zero VCS counts as HEALTHY", () => {
    assert.equal(deriveActualOutcome({ vcs_healthy: 1 }).outcome, "UNKNOWN");
    assert.equal(
      deriveActualOutcome({
        vcs_healthy: 1,
        vcs_reverts: 0,
        vcs_hotfixes: 0,
        vcs_incident_prs: 0,
        vcs_investigating_prs: 0
      }).outcome,
      "UNKNOWN"
    );
  });

  it("never classifies unknown, unrecognised, or out-of-domain metrics as HEALTHY", () => {
    assert.equal(deriveActualOutcome({}).outcome, "UNKNOWN");
    assert.equal(deriveActualOutcome({ queue_depth: 12 }).outcome, "UNKNOWN");
    assert.equal(deriveActualOutcome({ errorrate: 0.45 }).outcome, "UNKNOWN");
    assert.equal(deriveActualOutcome({ vcs_healthy: 1, queue_depth: 5 }).outcome, "UNKNOWN");
    assert.equal(deriveActualOutcome({ error_rate: -1 }).outcome, "UNKNOWN");
    assert.equal(deriveActualOutcome({ accuracy: 150 }).outcome, "UNKNOWN");
    assert.equal(deriveActualOutcome({ p95latency: -10 }).outcome, "UNKNOWN");
  });

  it("classifies HEALTHY only with positive valid runtime telemetry and no breach", () => {
    const res = deriveActualOutcome({ error_rate: 0.2, accuracy: 94 });
    assert.equal(res.outcome, "HEALTHY");
    assert.deepEqual(res.criteria_triggers, []);

    assert.equal(deriveActualOutcome({ error_rate: 0.2, vcs_reverts: 0, vcs_hotfixes: 0 }).outcome, "HEALTHY");
    assert.equal(deriveActualOutcome({ p95latency: 250 }).outcome, "HEALTHY");
  });

  it("preserves runtime and VCS INCIDENT, DEGRADED, and INVESTIGATING outcomes", () => {
    assert.equal(deriveActualOutcome({ error_rate: 6, vcs_reverts: 0 }).outcome, "INCIDENT");
    assert.equal(deriveActualOutcome({ error_rate: 2 }).outcome, "DEGRADED");
    assert.equal(deriveActualOutcome({ vcs_reverts: 1 }).outcome, "INCIDENT");
    assert.equal(deriveActualOutcome({ vcs_hotfixes: 1 }).outcome, "DEGRADED");
    assert.equal(deriveActualOutcome({ vcs_hotfixes: 2 }).outcome, "INCIDENT");
    assert.equal(deriveActualOutcome({ vcs_incident_prs: 1 }).outcome, "INCIDENT");
    assert.equal(deriveActualOutcome({ vcs_investigating_prs: 1 }).outcome, "INVESTIGATING");
    // Open incident PR still holds INVESTIGATING over healthy runtime until resolved.
    assert.equal(deriveActualOutcome({ accuracy: 95, vcs_investigating_prs: 1 }).outcome, "INVESTIGATING");
  });

  it("aggregates breach criteria using worst-observed value so later readings cannot erase a breach", () => {
    const aggHigh = aggregateProductionObservations([
      { signal_name: "error_rate", value: 6.5, source: "api_human" },
      { signal_name: "errorRate", value: 0.1, source: "api_human" }
    ]);
    assert.equal(aggHigh.error_rate, 6.5);
    assert.equal(deriveActualOutcome(aggHigh).outcome, "INCIDENT");

    const aggLow = aggregateProductionObservations([
      { signal_name: "accuracy", value: 64, source: "api_human" },
      { signal_name: "accuracy", value: 95, source: "api_human" }
    ]);
    assert.equal(aggLow.accuracy, 64);
    assert.equal(deriveActualOutcome(aggLow).outcome, "INCIDENT");

    // Transient investigating state uses latest valid value so closed-unmerged PR clears.
    const windowStart = "2026-12-20T12:00:00.000Z";
    const investigatingMeta = JSON.stringify({ monitoring_start: windowStart });
    const aggInvestigatingCleared = aggregateProductionObservations(
      [
        { signal_name: "accuracy", value: 94, source: "api_human" },
        { signal_name: "vcs_investigating_prs", value: 1, source: "vcs_inference", metadata_json: investigatingMeta },
        { signal_name: "vcs_investigating_prs", value: 0, source: "vcs_inference", metadata_json: investigatingMeta }
      ],
      { monitoringStart: windowStart }
    );
    assert.equal(aggInvestigatingCleared.vcs_investigating_prs, 0);
    assert.equal(deriveActualOutcome(aggInvestigatingCleared).outcome, "HEALTHY");

    const callerVcsIgnored = aggregateProductionObservations([
      { signal_name: "accuracy", value: 94, source: "api_human" },
      { signal_name: "vcs_reverts", value: 1, source: "api_human" }
    ]);
    assert.equal(callerVcsIgnored.vcs_reverts, undefined);
    assert.equal(deriveActualOutcome(callerVcsIgnored).outcome, "HEALTHY");
  });

  it("ignores historical VCS rows without confirmation metadata and scores confirmed monitor rows", () => {
    const windowStart = "2026-12-20T12:00:00.000Z";
    const historical = aggregateProductionObservations(
      [
        { signal_name: "vcs_reverts", value: 1, source: "vcs_inference" },
        { signal_name: "vcs_hotfixes", value: 1, source: "vcs_inference", metadata_json: "{}" },
        { signal_name: "vcs_investigating_prs", value: 1, source: "vcs_inference" }
      ],
      { monitoringStart: windowStart }
    );
    assert.equal(historical.vcs_reverts, undefined);
    assert.equal(historical.vcs_hotfixes, undefined);
    assert.equal(historical.vcs_investigating_prs, undefined);
    assert.equal(deriveActualOutcome(historical).outcome, "UNKNOWN");

    const confirmed = aggregateProductionObservations(
      [
        {
          signal_name: "vcs_hotfixes",
          value: 1,
          source: "vcs_inference",
          metadata_json: JSON.stringify({ attribution: "confirmed", monitoring_start: windowStart })
        }
      ],
      { monitoringStart: windowStart }
    );
    assert.equal(confirmed.vcs_hotfixes, 1);
    assert.equal(deriveActualOutcome(confirmed).outcome, "DEGRADED");

    const previousWindowInvestigating = aggregateProductionObservations(
      [
        {
          signal_name: "vcs_investigating_prs",
          value: 1,
          source: "vcs_inference",
          metadata_json: JSON.stringify({ monitoring_start: "2026-12-20T10:00:00.000Z" })
        }
      ],
      { monitoringStart: windowStart }
    );
    assert.equal(previousWindowInvestigating.vcs_investigating_prs, undefined);
    assert.equal(deriveActualOutcome(previousWindowInvestigating).outcome, "UNKNOWN");
  });

  it("records observation ids only for rows that pass V1 scoring filters", () => {
    const windowStart = "2026-12-20T12:00:00.000Z";
    const { aggregated, includedIds } = aggregateProductionObservations(
      [
        { id: 1, signal_name: "vcs_reverts", value: 1, source: "vcs_inference" },
        {
          id: 2,
          signal_name: "vcs_hotfixes",
          value: 1,
          source: "vcs_inference",
          metadata_json: JSON.stringify({ attribution: "confirmed", monitoring_start: windowStart })
        },
        {
          id: 3,
          signal_name: "vcs_investigating_prs",
          value: 1,
          source: "vcs_inference",
          metadata_json: JSON.stringify({ monitoring_start: "2026-12-20T10:00:00.000Z" })
        },
        { id: 4, signal_name: "error_rate", value: 0.2, source: "api_human" }
      ],
      { monitoringStart: windowStart, collectIncludedIds: true }
    );
    assert.equal(aggregated.vcs_hotfixes, 1);
    assert.equal(aggregated.error_rate, 0.2);
    assert.equal(aggregated.vcs_reverts, undefined);
    assert.equal(aggregated.vcs_investigating_prs, undefined);
    assert.deepEqual(includedIds, ["2", "4"]);
  });

  it("aggregates the same scored map whether envelope_json is present or absent", () => {
    const rows = [
      { id: 11, signal_name: "error_rate", value: 7.2, source: "api_human" },
      { id: 12, signal_name: "accuracy", value: 93, source: "api_human" }
    ];
    const withoutEnvelope = aggregateProductionObservations(rows);
    const withEnvelope = aggregateProductionObservations(
      rows.map((row) => ({ ...row, envelope_json: JSON.stringify({ envelope_version: 1, payload: { value: 0 } }) }))
    );
    assert.deepEqual(withEnvelope, withoutEnvelope);
    assert.equal(deriveActualOutcome(withEnvelope).outcome, deriveActualOutcome(withoutEnvelope).outcome);
    assert.equal(deriveActualOutcome(withEnvelope).outcome, "INCIDENT");
  });
});

describe("production outcome integrity (HTTP & Postgres)", () => {
  const app = createApp();

  it("silent closed VCS scan marks NO_INCIDENT_FOUND and writes zero production observations or alignments", async () => {
    const { agent, ws } = await registerWorkspace(app, "vcs_silent");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "vcs-silent-v1", accuracy: 95 });
    const rel = await queryOne("SELECT commit_sha FROM releases WHERE id = $1", [releaseId]);

    await agent
      .put(`/api/workspaces/${ws}/vcs-integration`)
      .send({ provider: "github", owner: "useverdikt", repo: "Verdikt", access_token: "ghp_test_token_123456" })
      .expect(200);

    const start = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    const end = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await run(
      `INSERT INTO vcs_monitoring_windows
        (release_id, workspace_id, commit_sha, pr_number, monitoring_start, monitoring_end, window_minutes, status, created_at)
       VALUES ($1, $2, $3, NULL, $4, $5, 120, 'pending', $6)
       ON CONFLICT (release_id) DO UPDATE SET monitoring_start = excluded.monitoring_start, monitoring_end = excluded.monitoring_end, status = 'pending'`,
      [releaseId, ws, rel.commit_sha, start, end, nowIso()]
    );

    global.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/repos/useverdikt/Verdikt")) {
        return { ok: true, status: 200, json: async () => ({ default_branch: "main" }) };
      }
      return { ok: true, status: 200, json: async () => [] };
    };

    const windowRow = await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId]);
    const status = await scanWindow(windowRow);
    assert.equal(status, "complete");

    const updatedWin = await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId]);
    assert.equal(updatedWin.inferred_outcome, "NO_INCIDENT_FOUND");

    const obs = await queryAll("SELECT * FROM production_observations WHERE release_id = $1", [releaseId]);
    assert.equal(obs.length, 0, "silent closed VCS window must not write production_observations");

    const alignment = await queryOne("SELECT * FROM outcome_alignments WHERE release_id = $1", [releaseId]);
    assert.equal(alignment, undefined, "silent closed VCS window must not create a HEALTHY alignment");
  });

  it("unrelated metrics and vcs_healthy stay UNKNOWN, never trigger CAUTIOUS auto_apply, and do not bleed across releases", async () => {
    const { agent, ws } = await registerWorkspace(app, "unknown_no_cautious");
    await run("UPDATE workspace_policies SET calibration_mode = 'auto_apply' WHERE workspace_id = $1", [ws]);

    const blockedReleaseId = await createVerdictedRelease(agent, ws, {
      version: "blocked-unknown-v1",
      accuracy: 80,
      minAccuracy: 90
    });
    const otherReleaseId = await createVerdictedRelease(agent, ws, {
      version: "other-isolated-v1",
      accuracy: 95,
      minAccuracy: 90
    });

    await agent
      .post(`/api/releases/${blockedReleaseId}/production-signals`)
      .send(
        await productionIngestBody(
          blockedReleaseId,
          { queue_depth: 12, errorrate: 0.45, vcs_healthy: 1 },
          { source: "webhook", idempotency_key: `unknown-only-${blockedReleaseId}` }
        )
      )
      .expect(400);

    const ts = nowIso();
    await run(
      `INSERT INTO production_observations (release_id, workspace_id, signal_name, value, observed_at, source, idempotency_key, created_at)
       VALUES
         ($1, $2, 'queue_depth', 12, $3, 'datadog', 'hist-unknown-1', $3),
         ($1, $2, 'errorrate', 0.45, $3, 'datadog', 'hist-unknown-2', $3),
         ($1, $2, 'vcs_healthy', 1, $3, 'datadog', 'hist-unknown-3', $3)`,
      [blockedReleaseId, ws, ts]
    );

    const align = await agent.post(`/api/releases/${blockedReleaseId}/production-signals/align`).expect(200);
    assert.equal(align.body.actualOutcome, "UNKNOWN");
    assert.equal(align.body.alignment, "UNKNOWN");

    // Threshold must not be loosened by auto_apply.
    const thresh = await agent.get(`/api/workspaces/${ws}/thresholds`).expect(200);
    assert.equal(thresh.body.thresholds.accuracy.min, 90);

    const suggestions = await agent.get(`/api/workspaces/${ws}/calibration-suggestions`).expect(200);
    assert.equal((suggestions.body.suggestions || []).length, 0);

    // Observations on release A do not classify release B.
    const otherAlign = await queryOne("SELECT * FROM outcome_alignments WHERE release_id = $1", [otherReleaseId]);
    assert.equal(otherAlign, undefined);

    // UNKNOWN rows are excluded from scored denominators.
    const health = await getWorkspaceProductionHealth(ws);
    assert.equal(health.unknown, 1);
    assert.equal(health.prediction_accuracy_pct, null);
    assert.equal(health.false_certification_rate_pct, null);
    assert.equal(health.false_certification_sample_count, 0);
  });

  it("later healthy or unrelated observation does not erase an earlier INCIDENT breach", async () => {
    const { agent, ws } = await registerWorkspace(app, "no_lww_erasure");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "lww-v1", accuracy: 95 });

    await agent
      .post(`/api/releases/${releaseId}/production-signals`)
      .send(
        await productionIngestBody(releaseId, { error_rate: 7.2 }, { source: "datadog", idempotency_key: `breach-${releaseId}` })
      )
      .expect(200);

    await agent
      .post(`/api/releases/${releaseId}/production-signals`)
      .send(
        await productionIngestBody(
          releaseId,
          { error_rate: 0.1 },
          { source: "datadog", idempotency_key: `later-ok-${releaseId}` }
        )
      )
      .expect(200);

    const align = await agent.post(`/api/releases/${releaseId}/production-signals/align`).expect(200);
    assert.equal(align.body.actualOutcome, "INCIDENT");
    assert.equal(align.body.alignment, "MISS");
    assert.equal(align.body.signalDeltas.error_rate.post, 7.2);
  });

  it("recalculates historical alignments safely, preserves observations & incident_ref, reports false-CAUTIOUS edits without reversing thresholds, and keeps audit chain valid", async () => {
    const { agent, ws } = await registerWorkspace(app, "recalc_hist");
    await run("UPDATE workspace_policies SET calibration_mode = 'auto_apply' WHERE workspace_id = $1", [ws]);

    const relVcsSilent = await createVerdictedRelease(agent, ws, { version: "hist-vcs-silent", accuracy: 95, minAccuracy: 85 });
    const relFalseCautious = await createVerdictedRelease(agent, ws, { version: "hist-false-cautious", accuracy: 82, minAccuracy: 90 });
    const relTrueHealthy = await createVerdictedRelease(agent, ws, { version: "hist-true-healthy", accuracy: 95, minAccuracy: 85 });
    const relErasedBreach = await createVerdictedRelease(agent, ws, { version: "hist-erased-breach", accuracy: 95, minAccuracy: 85 });

    const ts = nowIso();
    // Seed raw observations directly to simulate pre-fix historical database state.
    await run(
      `INSERT INTO production_observations (release_id, workspace_id, signal_name, value, observed_at, source, idempotency_key, created_at)
       VALUES
         ($1, $5, 'vcs_healthy', 1, $6, 'vcs_inference', 'k1', $6),
         ($1, $5, 'vcs_reverts', 0, $6, 'vcs_inference', 'k2', $6),
         ($2, $5, 'vcs_healthy', 1, $6, 'vcs_inference', 'k3', $6),
         ($3, $5, 'accuracy', 93, $6, 'datadog', 'k4', $6),
         ($3, $5, 'error_rate', 0.2, $6, 'datadog', 'k5', $6),
         ($4, $5, 'error_rate', 7.0, $6, 'datadog', 'k6', $6),
         ($4, $5, 'error_rate', 0.2, $6, 'datadog', 'k7', $6)`,
      [relVcsSilent, relFalseCautious, relTrueHealthy, relErasedBreach, ws, ts]
    );

    // Seed pre-fix legacy outcome_alignments (all marked HEALTHY) + incident_ref on relVcsSilent.
    await run(
      `INSERT INTO outcome_alignments
        (release_id, workspace_id, recommended_verdict, actual_outcome, alignment, signal_deltas_json, outcome_criteria_json, incident_ref, over_block_suggestions_json, computed_at, updated_at)
       VALUES
         ($1, $5, 'CERTIFIED', 'HEALTHY', 'CORRECT', '{"vcs_healthy":{"post":1}}', '[]', 'INC-999', '[]', $6, $6),
         ($2, $5, 'UNCERTIFIED', 'HEALTHY', 'CAUTIOUS', '{"vcs_healthy":{"post":1}}', '[]', NULL, '[]', $6, $6),
         ($3, $5, 'CERTIFIED', 'HEALTHY', 'CORRECT', '{"accuracy":{"post":93}}', '[]', NULL, '[]', $6, $6),
         ($4, $5, 'CERTIFIED', 'HEALTHY', 'CORRECT', '{"error_rate":{"post":0.2}}', '[]', NULL, '[]', $6, $6)`,
      [relVcsSilent, relFalseCautious, relTrueHealthy, relErasedBreach, ws, ts]
    );

    // Seed a legacy HEALTHY vcs_monitoring_windows row.
    await run(
      `INSERT INTO vcs_monitoring_windows
        (release_id, workspace_id, commit_sha, monitoring_start, monitoring_end, window_minutes, status, inferred_outcome, created_at)
       VALUES ($1, $2, 'deadbeef', $3, $3, 120, 'complete', 'HEALTHY', $3)
       ON CONFLICT (release_id) DO UPDATE SET status = 'complete', inferred_outcome = 'HEALTHY'`,
      [relVcsSilent, ws, ts]
    );

    // Simulate a historical threshold change applied from the false CAUTIOUS alignment.
    await run("UPDATE thresholds SET min_value = 85.5 WHERE workspace_id = $1 AND signal_id = 'accuracy'", [ws]);
    await writeAudit({
      workspaceId: ws,
      eventType: "THRESHOLD_SUGGESTION_APPLIED",
      actorType: "SYSTEM",
      actorName: "calibration_auto_apply",
      details: {
        suggestion_id: `cal:${ws}:${relFalseCautious}:accuracy:min`,
        signal_id: "accuracy",
        direction: "min",
        previous: { min: 90, max: null },
        applied: { min: 85.5, max: null },
        source: "prod_alignment",
        alignment: "CAUTIOUS",
        release_id: relFalseCautious,
        release_version: "hist-false-cautious",
        auto_applied: true
      }
    });

    // Seed stale adjustment cache built from the 4 legacy rows.
    await run(
      `INSERT INTO production_adjustment_cache
        (workspace_id, computed_at, miss_rate_pct, over_block_rate_pct, signal_drift_json, confidence_modifier, sample_count)
       VALUES ($1, $2, 0, 25, '{}', 4, 4)
       ON CONFLICT (workspace_id) DO UPDATE SET confidence_modifier = 4, sample_count = 4`,
      [ws, ts]
    );

    // 1. Dry-run analysis makes zero mutations.
    const dry = await analyzeWorkspaceProductionAlignments(ws);
    assert.equal(dry.total_alignments, 4);
    assert.equal(dry.alignments_to_update, 3);
    assert.equal(dry.unchanged_alignments, 1);
    assert.equal(dry.outcome_transitions["HEALTHY->UNKNOWN"], 2);
    assert.equal(dry.outcome_transitions["HEALTHY->INCIDENT"], 1);
    assert.equal(dry.alignment_transitions["CORRECT->UNKNOWN"], 1);
    assert.equal(dry.alignment_transitions["CAUTIOUS->UNKNOWN"], 1);
    assert.equal(dry.alignment_transitions["CORRECT->MISS"], 1);
    assert.equal(dry.legacy_vcs_healthy_windows, 1);
    assert.equal(dry.false_cautious_threshold_changes.length, 1);
    assert.equal(dry.false_cautious_threshold_changes[0].release_id, relFalseCautious);
    assert.equal(dry.false_cautious_threshold_changes[0].signal_id, "accuracy");

    // Verify DB unchanged after dry run.
    const beforeRel1 = await queryOne("SELECT actual_outcome FROM outcome_alignments WHERE release_id = $1", [relVcsSilent]);
    assert.equal(beforeRel1.actual_outcome, "HEALTHY");

    // 2. Execute recalculation.
    const res = await recomputeWorkspaceProductionAlignments(ws, { includeBackup: true });
    assert.equal(res.alignments_updated, 3);
    assert.equal(res.vcs_windows_relabeled, 1);
    assert.equal(res.audit_written, true);
    assert.equal(res.false_cautious_threshold_changes.length, 1);
    assert.ok(res.backup && res.backup.outcome_alignments.length === 4);

    // Raw observations preserved verbatim.
    const obsCount = await queryOne("SELECT COUNT(*)::int AS c FROM production_observations WHERE workspace_id = $1", [ws]);
    assert.equal(obsCount.c, 7);

    // Incident ref preserved on relVcsSilent.
    const afterRel1 = await queryOne("SELECT actual_outcome, alignment, incident_ref FROM outcome_alignments WHERE release_id = $1", [relVcsSilent]);
    assert.equal(afterRel1.actual_outcome, "UNKNOWN");
    assert.equal(afterRel1.alignment, "UNKNOWN");
    assert.equal(afterRel1.incident_ref, "INC-999");

    // relFalseCautious flipped to UNKNOWN, threshold NOT automatically reversed.
    const afterRel2 = await queryOne("SELECT actual_outcome, alignment FROM outcome_alignments WHERE release_id = $1", [relFalseCautious]);
    assert.equal(afterRel2.actual_outcome, "UNKNOWN");
    assert.equal(afterRel2.alignment, "UNKNOWN");
    const threshAfter = await queryOne("SELECT min_value FROM thresholds WHERE workspace_id = $1 AND signal_id = 'accuracy'", [ws]);
    assert.equal(Number(threshAfter.min_value), 85.5, "recalculation must not automatically reverse previously applied thresholds or auto-apply on replay");

    // relTrueHealthy stayed HEALTHY / CORRECT.
    const afterRel3 = await queryOne("SELECT actual_outcome, alignment FROM outcome_alignments WHERE release_id = $1", [relTrueHealthy]);
    assert.equal(afterRel3.actual_outcome, "HEALTHY");
    assert.equal(afterRel3.alignment, "CORRECT");

    // relErasedBreach caught as INCIDENT / MISS without triggering auto_apply.
    const afterRel4 = await queryOne("SELECT actual_outcome, alignment FROM outcome_alignments WHERE release_id = $1", [relErasedBreach]);
    assert.equal(afterRel4.actual_outcome, "INCIDENT");
    assert.equal(afterRel4.alignment, "MISS");

    // Legacy VCS window relabeled.
    const winAfter = await queryOne("SELECT inferred_outcome FROM vcs_monitoring_windows WHERE release_id = $1", [relVcsSilent]);
    assert.equal(winAfter.inferred_outcome, "NO_INCIDENT_FOUND");

    // Adjustment cache rebuilt from scored alignments only (sample_count = 2 -> modifier = 0).
    const cacheAfter = await queryOne("SELECT * FROM production_adjustment_cache WHERE workspace_id = $1", [ws]);
    assert.equal(Number(cacheAfter.sample_count), 2);
    assert.equal(Number(cacheAfter.confidence_modifier), 0);

    // Audit chain remains intact and recorded the recalculation event.
    const integrity = await verifyAuditIntegrity(ws);
    assert.equal(integrity.valid, true, `audit chain should be valid: ${JSON.stringify(integrity)}`);

    // Idempotent second run changes nothing and writes no extra audit event.
    const second = await recomputeWorkspaceProductionAlignments(ws);
    assert.equal(second.alignments_updated, 0);
    assert.equal(second.vcs_windows_relabeled, 0);
    assert.equal(second.audit_written, false);
  });

  it("assigns source from authenticated identity and ignores caller source or internal VCS options", async () => {
    const { agent, ws } = await registerWorkspace(app, "source_auth");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "source-auth-v1", accuracy: 95 });

    const human = await agent
      .post(`/api/releases/${releaseId}/production-signals`)
      .send(
        await productionIngestBody(
          releaseId,
          { errorRate: 0.3 },
          { source: "vcs_inference", allowVcsInference: true, idempotency_key: `human-${releaseId}` }
        )
      )
      .expect(200);
    assert.ok(human.body.inserted.includes("error_rate"));

    const humanRow = await queryOne(
      "SELECT signal_name, source FROM production_observations WHERE release_id = $1 AND idempotency_key = $2",
      [releaseId, `human-${releaseId}`]
    );
    assert.equal(humanRow.signal_name, "error_rate");
    assert.equal(humanRow.source, "api_human");

    const key = (await agent.post(`/api/workspaces/${ws}/api-keys`).send({ name: "prod-agent" }).expect(201)).body.api_key;
    await request(app)
      .post(`/api/releases/${releaseId}/production-signals`)
      .set("Authorization", `Bearer ${key}`)
      .send(
        await productionIngestBody(
          releaseId,
          { p95: 240 },
          { source: "api_human", allowVcsInference: true, idempotency_key: `agent-${releaseId}` }
        )
      )
      .expect(200);

    const agentRow = await queryOne(
      "SELECT signal_name, source FROM production_observations WHERE release_id = $1 AND idempotency_key = $2",
      [releaseId, `agent-${releaseId}`]
    );
    assert.equal(agentRow.signal_name, "p95latency");
    assert.equal(agentRow.source, "api_agent");

    const untrusted = await ingestProductionSignals(releaseId, ws, { error_rate: 0.2 }, { source: "webhook" });
    assert.deepEqual(untrusted.errors, ["untrusted_production_source"]);

    const vcsViaHttpShape = await ingestProductionSignals(
      releaseId,
      ws,
      { vcs_reverts: 1 },
      { source: "api_human", allowVcsInference: true }
    );
    assert.equal(vcsViaHttpShape.inserted.length, 0);
    assert.ok(vcsViaHttpShape.errors.some((e) => String(e).includes("vcs_counters_not_accepted")));
  });

  it("rejects production ingest for non-production releases and mismatched commit SHAs", async () => {
    const { agent, ws } = await registerWorkspace(app, "prod_only");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "prod-only-v1", accuracy: 95 });
    const body = await productionIngestBody(releaseId, { error_rate: 0.2 });

    await run("UPDATE releases SET environment = 'staging' WHERE id = $1", [releaseId]);
    const staging = await agent.post(`/api/releases/${releaseId}/production-signals`).send(body).expect(422);
    assert.equal(staging.body.error, "production_environment_required");

    await run("UPDATE releases SET environment = 'prod' WHERE id = $1", [releaseId]);
    const mismatch = await agent
      .post(`/api/releases/${releaseId}/production-signals`)
      .send({ ...body, commit_sha: "ffffffffffffffffffffffffffffffffffffffff" })
      .expect(409);
    assert.equal(mismatch.body.error, "evidence_commit_mismatch");
  });

  it("records heuristic VCS findings on the window without scoring them as incidents", async () => {
    const { agent, ws } = await registerWorkspace(app, "vcs_heuristic");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "vcs-heuristic-v1", accuracy: 95 });
    const rel = await queryOne("SELECT commit_sha FROM releases WHERE id = $1", [releaseId]);

    await agent
      .put(`/api/workspaces/${ws}/vcs-integration`)
      .send({ provider: "github", owner: "useverdikt", repo: "Verdikt", access_token: "ghp_test_token_123456" })
      .expect(200);

    const start = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const end = new Date(Date.now() + 90 * 60 * 1000).toISOString();
    await run(
      `INSERT INTO vcs_monitoring_windows
        (release_id, workspace_id, commit_sha, pr_number, monitoring_start, monitoring_end, window_minutes, status, created_at)
       VALUES ($1, $2, $3, 290, $4, $5, 120, 'pending', $6)
       ON CONFLICT (release_id) DO UPDATE SET monitoring_start = excluded.monitoring_start, monitoring_end = excluded.monitoring_end, status = 'pending', pr_number = 290`,
      [releaseId, ws, rel.commit_sha, start, end, nowIso()]
    );

    global.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/repos/useverdikt/Verdikt")) {
        return { ok: true, status: 200, json: async () => ({ default_branch: "main" }) };
      }
      if (u.includes("/pulls/290")) {
        return { ok: true, status: 200, json: async () => ({ base: { ref: "main" } }) };
      }
      if (u.includes("/commits?")) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ sha: "ffff1111", commit: { message: "hotfix: patch auth" } }]
        };
      }
      if (u.includes("/pulls?")) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              number: 291,
              title: "fix: trust the bundled Supabase CA for Postgres TLS",
              body: "Follow-up for #290",
              labels: [{ name: "incident" }],
              state: "closed",
              created_at: start,
              merged_at: new Date(Date.parse(start) + 5 * 60 * 1000).toISOString()
            }
          ]
        };
      }
      return { ok: true, status: 200, json: async () => [] };
    };

    const windowRow = await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId]);
    const status = await scanWindow(windowRow);
    assert.equal(status, "scanning");

    const updatedWin = await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId]);
    assert.notEqual(updatedWin.inferred_outcome, "INCIDENT");
    assert.notEqual(updatedWin.inferred_outcome, "DEGRADED");
    const findings = JSON.parse(updatedWin.findings_json);
    assert.equal(findings.hotfix_commits[0].match_kind, "heuristic");
    assert.equal(findings.incident_prs_merged[0].match_kind, "heuristic");

    const obs = await queryAll("SELECT * FROM production_observations WHERE release_id = $1", [releaseId]);
    assert.equal(obs.length, 0, "heuristic VCS findings must not write scoring observations");
  });

  it("ingests confirmed VCS findings and clears investigating when the open PR count returns to zero", async () => {
    const { agent, ws } = await registerWorkspace(app, "vcs_confirmed");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "vcs-confirmed-v1", accuracy: 95 });
    const rel = await queryOne("SELECT commit_sha FROM releases WHERE id = $1", [releaseId]);

    await agent
      .put(`/api/workspaces/${ws}/vcs-integration`)
      .send({ provider: "github", owner: "useverdikt", repo: "Verdikt", access_token: "ghp_test_token_123456" })
      .expect(200);

    const start = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const end = new Date(Date.now() + 90 * 60 * 1000).toISOString();
    await run(
      `INSERT INTO vcs_monitoring_windows
        (release_id, workspace_id, commit_sha, pr_number, monitoring_start, monitoring_end, window_minutes, status, created_at)
       VALUES ($1, $2, $3, 290, $4, $5, 120, 'pending', $6)
       ON CONFLICT (release_id) DO UPDATE SET monitoring_start = excluded.monitoring_start, monitoring_end = excluded.monitoring_end, status = 'pending', pr_number = 290`,
      [releaseId, ws, rel.commit_sha, start, end, nowIso()]
    );

    global.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/repos/useverdikt/Verdikt")) {
        return { ok: true, status: 200, json: async () => ({ default_branch: "main" }) };
      }
      if (u.includes("/pulls/290")) {
        return { ok: true, status: 200, json: async () => ({ base: { ref: "main" } }) };
      }
      if (u.includes("/pulls?")) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              number: 291,
              title: "investigate prod regression",
              body: `Tracking ${rel.commit_sha}`,
              labels: [{ name: "incident" }],
              state: "open",
              created_at: start,
              merged_at: null
            }
          ]
        };
      }
      return { ok: true, status: 200, json: async () => [] };
    };

    let windowRow = await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId]);
    assert.equal(await scanWindow(windowRow), "scanning");
    const investigating = await queryOne(
      "SELECT value FROM production_observations WHERE release_id = $1 AND signal_name = 'vcs_investigating_prs' ORDER BY id DESC LIMIT 1",
      [releaseId]
    );
    assert.equal(Number(investigating.value), 1);

    global.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/repos/useverdikt/Verdikt")) {
        return { ok: true, status: 200, json: async () => ({ default_branch: "main" }) };
      }
      if (u.includes("/pulls/290")) {
        return { ok: true, status: 200, json: async () => ({ base: { ref: "main" } }) };
      }
      return { ok: true, status: 200, json: async () => [] };
    };

    windowRow = await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId]);
    assert.equal(await scanWindow(windowRow), "scanning");
    const cleared = await queryOne(
      "SELECT value, metadata_json FROM production_observations WHERE release_id = $1 AND signal_name = 'vcs_investigating_prs' ORDER BY id DESC LIMIT 1",
      [releaseId]
    );
    assert.equal(Number(cleared.value), 0);
    const clearedMeta = JSON.parse(cleared.metadata_json);
    assert.equal(Date.parse(clearedMeta.monitoring_start), Date.parse(start));
    assert.equal(clearedMeta.attribution, null);
  });

  it("rejects HTTP production ingest when units, observed_at, or future timing are missing or invalid", async () => {
    const { agent, ws } = await registerWorkspace(app, "http_contract");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "http-contract-v1", accuracy: 95 });
    const valid = await productionIngestBody(releaseId, { error_rate: 0.2 });

    const missingUnits = { ...valid };
    delete missingUnits.units;
    const unitsRes = await agent.post(`/api/releases/${releaseId}/production-signals`).send(missingUnits).expect(400);
    assert.equal(unitsRes.body.error, "units_required");

    const missingObserved = { ...valid };
    delete missingObserved.observed_at;
    const observedRes = await agent.post(`/api/releases/${releaseId}/production-signals`).send(missingObserved).expect(400);
    assert.equal(observedRes.body.error, "observed_at_required");

    const futureRes = await agent
      .post(`/api/releases/${releaseId}/production-signals`)
      .send({ ...valid, observed_at: new Date(Date.now() + 10 * 60 * 1000).toISOString() })
      .expect(422);
    assert.equal(futureRes.body.error, "observed_at_in_future");
  });

  it("scores a confirmed hotfix scan as DEGRADED and a confirmed incident PR scan as INCIDENT", async () => {
    const { agent, ws } = await registerWorkspace(app, "vcs_scan_score");
    await agent
      .put(`/api/workspaces/${ws}/vcs-integration`)
      .send({ provider: "github", owner: "useverdikt", repo: "Verdikt", access_token: "ghp_test_token_123456" })
      .expect(200);

    const hotfixReleaseId = await createVerdictedRelease(agent, ws, { version: "vcs-hotfix-v1", accuracy: 95 });
    const hotfixRel = await queryOne("SELECT commit_sha FROM releases WHERE id = $1", [hotfixReleaseId]);
    const start = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const end = new Date(Date.now() + 90 * 60 * 1000).toISOString();
    await run(
      `INSERT INTO vcs_monitoring_windows
        (release_id, workspace_id, commit_sha, pr_number, monitoring_start, monitoring_end, window_minutes, status, created_at)
       VALUES ($1, $2, $3, 290, $4, $5, 120, 'pending', $6)
       ON CONFLICT (release_id) DO UPDATE SET monitoring_start = excluded.monitoring_start, monitoring_end = excluded.monitoring_end, status = 'pending', pr_number = 290`,
      [hotfixReleaseId, ws, hotfixRel.commit_sha, start, end, nowIso()]
    );

    global.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/repos/useverdikt/Verdikt")) {
        return { ok: true, status: 200, json: async () => ({ default_branch: "main" }) };
      }
      if (u.includes("/pulls/290")) {
        return { ok: true, status: 200, json: async () => ({ base: { ref: "main" } }) };
      }
      if (u.includes("/commits?")) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ sha: "ffff1111", commit: { message: `hotfix: patch auth ${hotfixRel.commit_sha}` } }]
        };
      }
      return { ok: true, status: 200, json: async () => [] };
    };

    let windowRow = await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [hotfixReleaseId]);
    assert.equal(await scanWindow(windowRow), "scanning");
    const hotfixWin = await queryOne("SELECT inferred_outcome FROM vcs_monitoring_windows WHERE release_id = $1", [hotfixReleaseId]);
    assert.equal(hotfixWin.inferred_outcome, "DEGRADED");
    const hotfixObs = await queryOne(
      "SELECT value, metadata_json FROM production_observations WHERE release_id = $1 AND signal_name = 'vcs_hotfixes' ORDER BY id DESC LIMIT 1",
      [hotfixReleaseId]
    );
    assert.equal(Number(hotfixObs.value), 1);
    const hotfixMeta = JSON.parse(hotfixObs.metadata_json);
    assert.equal(hotfixMeta.attribution, "confirmed");
    assert.equal(Date.parse(hotfixMeta.monitoring_start), Date.parse(start));
    const hotfixAlign = await queryOne("SELECT actual_outcome, alignment FROM outcome_alignments WHERE release_id = $1", [hotfixReleaseId]);
    assert.equal(hotfixAlign.actual_outcome, "DEGRADED");
    assert.equal(hotfixAlign.alignment, "MISS");

    const incidentReleaseId = await createVerdictedRelease(agent, ws, { version: "vcs-incident-v1", accuracy: 95 });
    const incidentRel = await queryOne("SELECT commit_sha FROM releases WHERE id = $1", [incidentReleaseId]);
    await run(
      `INSERT INTO vcs_monitoring_windows
        (release_id, workspace_id, commit_sha, pr_number, monitoring_start, monitoring_end, window_minutes, status, created_at)
       VALUES ($1, $2, $3, 290, $4, $5, 120, 'pending', $6)
       ON CONFLICT (release_id) DO UPDATE SET monitoring_start = excluded.monitoring_start, monitoring_end = excluded.monitoring_end, status = 'pending', pr_number = 290`,
      [incidentReleaseId, ws, incidentRel.commit_sha, start, end, nowIso()]
    );

    global.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/repos/useverdikt/Verdikt")) {
        return { ok: true, status: 200, json: async () => ({ default_branch: "main" }) };
      }
      if (u.includes("/pulls/290")) {
        return { ok: true, status: 200, json: async () => ({ base: { ref: "main" } }) };
      }
      if (u.includes("/pulls?")) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              number: 291,
              title: "incident rollback",
              body: `Rollback for ${incidentRel.commit_sha}`,
              labels: [{ name: "incident" }],
              state: "closed",
              created_at: start,
              merged_at: new Date(Date.parse(start) + 5 * 60 * 1000).toISOString()
            }
          ]
        };
      }
      return { ok: true, status: 200, json: async () => [] };
    };

    windowRow = await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [incidentReleaseId]);
    assert.equal(await scanWindow(windowRow), "scanning");
    const incidentWin = await queryOne("SELECT inferred_outcome FROM vcs_monitoring_windows WHERE release_id = $1", [incidentReleaseId]);
    assert.equal(incidentWin.inferred_outcome, "INCIDENT");
    const incidentObs = await queryOne(
      "SELECT value, metadata_json FROM production_observations WHERE release_id = $1 AND signal_name = 'vcs_incident_prs' ORDER BY id DESC LIMIT 1",
      [incidentReleaseId]
    );
    assert.equal(Number(incidentObs.value), 1);
    assert.equal(JSON.parse(incidentObs.metadata_json).attribution, "confirmed");
    const incidentAlign = await queryOne("SELECT actual_outcome, alignment FROM outcome_alignments WHERE release_id = $1", [incidentReleaseId]);
    assert.equal(incidentAlign.actual_outcome, "INCIDENT");
    assert.equal(incidentAlign.alignment, "MISS");
  });

  it("does not let a previous window investigating state trigger a clear or recompute on a silent refreshed window", async () => {
    const { agent, ws } = await registerWorkspace(app, "vcs_window_scope");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "vcs-window-v1", accuracy: 95 });
    const rel = await queryOne("SELECT * FROM releases WHERE id = $1", [releaseId]);

    await agent
      .put(`/api/workspaces/${ws}/vcs-integration`)
      .send({ provider: "github", owner: "useverdikt", repo: "Verdikt", access_token: "ghp_test_token_123456" })
      .expect(200);

    const start = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const end = new Date(Date.now() + 90 * 60 * 1000).toISOString();
    await run(
      `INSERT INTO vcs_monitoring_windows
        (release_id, workspace_id, commit_sha, pr_number, monitoring_start, monitoring_end, window_minutes, status, created_at)
       VALUES ($1, $2, $3, 290, $4, $5, 120, 'pending', $6)
       ON CONFLICT (release_id) DO UPDATE SET monitoring_start = excluded.monitoring_start, monitoring_end = excluded.monitoring_end, status = 'pending', pr_number = 290`,
      [releaseId, ws, rel.commit_sha, start, end, nowIso()]
    );

    global.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/repos/useverdikt/Verdikt")) {
        return { ok: true, status: 200, json: async () => ({ default_branch: "main" }) };
      }
      if (u.includes("/pulls/290")) {
        return { ok: true, status: 200, json: async () => ({ base: { ref: "main" } }) };
      }
      if (u.includes("/pulls?")) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              number: 291,
              title: "investigate prod regression",
              body: `Tracking ${rel.commit_sha}`,
              labels: [{ name: "incident" }],
              state: "open",
              created_at: start,
              merged_at: null
            }
          ]
        };
      }
      return { ok: true, status: 200, json: async () => [] };
    };

    let windowRow = await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId]);
    assert.equal(await scanWindow(windowRow), "scanning");
    const beforeAlign = await queryOne("SELECT actual_outcome, alignment, updated_at FROM outcome_alignments WHERE release_id = $1", [releaseId]);
    assert.equal(beforeAlign.actual_outcome, "INVESTIGATING");
    const obsBefore = await queryAll("SELECT id FROM production_observations WHERE release_id = $1", [releaseId]);
    assert.ok(obsBefore.length > 0);

    await refreshMonitoringWindowForProd(rel);
    const refreshed = await queryOne("SELECT monitoring_start FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId]);
    assert.notEqual(Date.parse(refreshed.monitoring_start), Date.parse(start));

    global.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/repos/useverdikt/Verdikt")) {
        return { ok: true, status: 200, json: async () => ({ default_branch: "main" }) };
      }
      if (u.includes("/pulls/290")) {
        return { ok: true, status: 200, json: async () => ({ base: { ref: "main" } }) };
      }
      return { ok: true, status: 200, json: async () => [] };
    };

    windowRow = await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId]);
    await scanWindow(windowRow);

    const obsAfter = await queryAll("SELECT id, signal_name, value FROM production_observations WHERE release_id = $1 ORDER BY id ASC", [releaseId]);
    assert.equal(obsAfter.length, obsBefore.length, "silent refreshed window must not write observations");
    assert.equal(
      obsAfter.some((row) => row.signal_name === "vcs_investigating_prs" && Number(row.value) === 0),
      false,
      "previous-window investigating must not trigger a new clear"
    );

    const afterAlign = await queryOne("SELECT actual_outcome, alignment, updated_at FROM outcome_alignments WHERE release_id = $1", [releaseId]);
    assert.equal(afterAlign.actual_outcome, beforeAlign.actual_outcome);
    assert.equal(afterAlign.alignment, beforeAlign.alignment);
    assert.equal(afterAlign.updated_at, beforeAlign.updated_at);
  });

  it("leaves historical VCS observations unchanged and may recompute a later live alignment to UNKNOWN", async () => {
    const { agent, ws } = await registerWorkspace(app, "hist_live_align");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "hist-live-v1", accuracy: 95 });
    const ts = nowIso();

    await run(
      `INSERT INTO production_observations (release_id, workspace_id, signal_name, value, observed_at, source, idempotency_key, created_at)
       VALUES ($1, $2, 'vcs_reverts', 1, $3, 'vcs_inference', 'hist-unconfirmed', $3)`,
      [releaseId, ws, ts]
    );
    await run(
      `INSERT INTO outcome_alignments
        (release_id, workspace_id, recommended_verdict, actual_outcome, alignment, signal_deltas_json, outcome_criteria_json, over_block_suggestions_json, computed_at, updated_at)
       VALUES ($1, $2, 'CERTIFIED', 'INCIDENT', 'MISS', '{"vcs_reverts":{"post":1}}', '[]', '[]', $3, $3)`,
      [releaseId, ws, ts]
    );

    const healthBefore = await getWorkspaceProductionHealth(ws);
    const stored = healthBefore.alignments.find((row) => row.release_id === releaseId);
    assert.equal(stored.actual_outcome, "INCIDENT");
    assert.equal(stored.alignment, "MISS");

    const align = await agent.post(`/api/releases/${releaseId}/production-signals/align`).expect(200);
    assert.equal(align.body.actualOutcome, "UNKNOWN");
    assert.equal(align.body.alignment, "UNKNOWN");

    const obs = await queryAll(
      "SELECT signal_name, value, source, metadata_json FROM production_observations WHERE release_id = $1",
      [releaseId]
    );
    assert.equal(obs.length, 1);
    assert.equal(obs[0].signal_name, "vcs_reverts");
    assert.equal(Number(obs[0].value), 1);
    assert.equal(obs[0].source, "vcs_inference");
    assert.equal(obs[0].metadata_json, null);
  });

  it("stores a V2 HTTP envelope without changing V1 scoring or accepting caller envelopes", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_http_env");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-http-v1", accuracy: 95 });

    const forged = await agent
      .post(`/api/releases/${releaseId}/production-signals`)
      .send({
        ...(await productionIngestBody(releaseId, { error_rate: 0.2 })),
        envelope: { origin_class: "independently_observed" }
      })
      .expect(400);
    assert.equal(forged.body.error, "envelope_not_accepted");

    const posted = await agent
      .post(`/api/releases/${releaseId}/production-signals`)
      .send(
        await productionIngestBody(
          releaseId,
          { error_rate: 7.2 },
          {
            idempotency_key: `v2-http-${releaseId}`,
            metadata: { attribution: "confirmed", pipeline: "deploy-9" }
          }
        )
      )
      .expect(200);
    assert.ok(posted.body.batch_id);
    assert.equal(posted.body.links.release, `/releases?release=${releaseId}`);
    assert.equal(posted.body.envelopes[0].envelope.envelope_version, 1);
    assert.equal(posted.body.envelopes[0].envelope.provenance.origin_class, "self_reported");
    assert.equal(posted.body.envelopes[0].envelope.provenance.verdikt_authorship_verified, false);
    assert.equal(posted.body.envelopes[0].envelope.provenance.origin_verifiable, false);
    assert.equal(posted.body.envelopes[0].envelope.provenance.provider_cryptographic_attestation, false);
    assert.equal(posted.body.envelopes[0].envelope.provenance.actor_name, null);
    assert.equal(posted.body.envelopes[0].envelope.integrity.content_hash_valid, true);
    assert.equal(posted.body.envelopes[0].envelope.links, undefined);

    const stored = await queryOne(
      "SELECT metadata_json, envelope_json, batch_id FROM production_observations WHERE release_id = $1 AND signal_name = 'error_rate'",
      [releaseId]
    );
    const meta = JSON.parse(stored.metadata_json);
    assert.equal(meta.attribution, undefined);
    assert.equal(meta.pipeline, "deploy-9");
    const storedEnvelope = JSON.parse(stored.envelope_json);
    assert.equal(storedEnvelope.links, undefined);
    assert.equal(storedEnvelope.integrity.signed, false);
    assert.match(storedEnvelope.integrity.content_hash, /^sha256:/);

    const align = await agent.post(`/api/releases/${releaseId}/production-signals/align`).expect(200);
    assert.equal(align.body.actualOutcome, "INCIDENT");
    assert.equal(align.body.alignment, "MISS");
    assert.ok(Array.isArray(align.body.observation_ids));
    assert.equal(align.body.observation_ids.length, 1);

    const listed = await agent.get(`/api/releases/${releaseId}/production-signals`).expect(200);
    assert.ok(listed.body.observations[0].id);
    assert.ok(listed.body.observations[0].created_at);
    assert.equal(listed.body.observations[0].envelope.envelope_version, 1);
    assert.equal(listed.body.observations[0].origin_class, "self_reported");
    assert.equal(listed.body.observations[0].envelope.integrity.content_hash_valid, true);
    assert.equal(listed.body.observations[0].envelope.provenance.actor_name, null);
    assert.equal(listed.body.observations[0].links.release, `/releases?release=${releaseId}`);

    const storedAfterGet = await queryOne(
      "SELECT envelope_json FROM production_observations WHERE release_id = $1 AND signal_name = 'error_rate'",
      [releaseId]
    );
    assert.equal(JSON.parse(storedAfterGet.envelope_json).provenance.actor_name.includes("@"), true);
  });

  it("preserves VCS scoring metadata, attaches a system-generated envelope, and records only scored observation ids", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_vcs_env");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-vcs-v1", accuracy: 95 });
    const rel = await queryOne("SELECT commit_sha FROM releases WHERE id = $1", [releaseId]);

    await agent
      .put(`/api/workspaces/${ws}/vcs-integration`)
      .send({ provider: "github", owner: "useverdikt", repo: "Verdikt", access_token: "ghp_test_token_123456" })
      .expect(200);

    const start = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const end = new Date(Date.now() + 90 * 60 * 1000).toISOString();
    await run(
      `INSERT INTO vcs_monitoring_windows
        (release_id, workspace_id, commit_sha, pr_number, monitoring_start, monitoring_end, window_minutes, status, created_at)
       VALUES ($1, $2, $3, 290, $4, $5, 120, 'pending', $6)
       ON CONFLICT (release_id) DO UPDATE SET monitoring_start = excluded.monitoring_start, monitoring_end = excluded.monitoring_end, status = 'pending', pr_number = 290`,
      [releaseId, ws, rel.commit_sha, start, end, nowIso()]
    );

    global.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/repos/useverdikt/Verdikt")) {
        return { ok: true, status: 200, json: async () => ({ default_branch: "main" }) };
      }
      if (u.includes("/pulls/290")) {
        return { ok: true, status: 200, json: async () => ({ base: { ref: "main" } }) };
      }
      if (u.includes("/commits?")) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ sha: "ffff1111", commit: { message: `hotfix: patch auth ${rel.commit_sha}` } }]
        };
      }
      return { ok: true, status: 200, json: async () => [] };
    };

    const windowRow = await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId]);
    assert.equal(await scanWindow(windowRow), "scanning");

    const rows = await queryAll(
      "SELECT id, signal_name, value, metadata_json, envelope_json FROM production_observations WHERE release_id = $1 ORDER BY id ASC",
      [releaseId]
    );
    assert.ok(rows.length >= 1);
    const hotfix = rows.find((r) => r.signal_name === "vcs_hotfixes");
    const meta = JSON.parse(hotfix.metadata_json);
    assert.equal(meta.attribution, "confirmed");
    assert.ok(meta.monitoring_start);
    const envelope = JSON.parse(hotfix.envelope_json);
    assert.equal(envelope.provenance.origin_class, "system_generated");
    assert.equal(envelope.provenance.verdikt_authorship_verified, true);
    assert.equal(envelope.provenance.provider_cryptographic_attestation, false);
    assert.equal(envelope.provenance.origin_verifiable, false);
    assert.equal(envelope.links, undefined);

    const align = await queryOne("SELECT actual_outcome, observation_ids_json FROM outcome_alignments WHERE release_id = $1", [
      releaseId
    ]);
    assert.equal(align.actual_outcome, "DEGRADED");
    const ids = JSON.parse(align.observation_ids_json);
    const scoredNames = rows.filter((r) => ids.map(String).includes(String(r.id))).map((r) => r.signal_name);
    assert.ok(scoredNames.includes("vcs_hotfixes"));
    const unconfirmed = rows.filter((r) => {
      const rowMeta = JSON.parse(r.metadata_json || "{}");
      return r.signal_name !== "vcs_investigating_prs" && rowMeta.attribution !== "confirmed";
    });
    for (const row of unconfirmed) {
      assert.equal(ids.map(String).includes(String(row.id)), false);
    }
  });

  it("reconstructs envelope_version 0 on GET without rewriting historical observations", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_legacy_get");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-legacy-v1", accuracy: 95 });
    const ts = nowIso();
    await run(
      `INSERT INTO production_observations (release_id, workspace_id, signal_name, value, observed_at, source, idempotency_key, created_at)
       VALUES ($1, $2, 'accuracy', 93, $3, 'api_human', 'legacy-row', $3)`,
      [releaseId, ws, ts]
    );

    const listed = await agent.get(`/api/releases/${releaseId}/production-signals`).expect(200);
    const obs = listed.body.observations[0];
    assert.equal(obs.signal_name, "accuracy");
    assert.equal(Number(obs.value), 93);
    assert.equal(obs.source, "api_human");
    assert.equal(obs.envelope.envelope_version, 0);
    assert.equal(obs.origin_class, "legacy_unspecified");
    assert.equal(obs.envelope.legacy, true);
    assert.equal(obs.envelope.envelope_status, "legacy");
    assert.equal(obs.envelope.integrity.content_hash, null);
    assert.equal(obs.envelope.integrity.content_hash_valid, null);
    assert.ok(obs.links.release);

    const raw = await queryOne(
      "SELECT envelope_json, metadata_json FROM production_observations WHERE release_id = $1",
      [releaseId]
    );
    assert.equal(raw.envelope_json, null);

    const align = await agent.post(`/api/releases/${releaseId}/production-signals/align`).expect(200);
    assert.equal(align.body.actualOutcome, "HEALTHY");
    assert.equal(align.body.alignment, "CORRECT");
    assert.equal(align.body.observation_ids.length, 1);
    assert.equal(typeof align.body.observation_ids[0], "string");
  });

  it("does not change V1 scoring when envelope_json is stripped or hash verification fails", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_score_ab");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-score-ab", accuracy: 95 });
    await agent
      .post(`/api/releases/${releaseId}/production-signals`)
      .send(await productionIngestBody(releaseId, { error_rate: 7.2 }, { idempotency_key: `ab-${releaseId}` }))
      .expect(200);

    const withEnvelope = await agent.post(`/api/releases/${releaseId}/production-signals/align`).expect(200);
    assert.equal(withEnvelope.body.actualOutcome, "INCIDENT");
    assert.equal(withEnvelope.body.alignment, "MISS");

    await run("UPDATE production_observations SET envelope_json = NULL WHERE release_id = $1", [releaseId]);
    const withoutEnvelope = await agent.post(`/api/releases/${releaseId}/production-signals/align`).expect(200);
    assert.equal(withoutEnvelope.body.actualOutcome, withEnvelope.body.actualOutcome);
    assert.equal(withoutEnvelope.body.alignment, withEnvelope.body.alignment);
    assert.deepEqual(withoutEnvelope.body.observation_ids, withEnvelope.body.observation_ids);

    const listedLegacy = await agent.get(`/api/releases/${releaseId}/production-signals`).expect(200);
    assert.equal(listedLegacy.body.observations[0].envelope.envelope_version, 0);

    await run(
      `UPDATE production_observations
          SET envelope_json = $2
        WHERE release_id = $1`,
      [
        releaseId,
        JSON.stringify({
          envelope_version: 1,
          batch_id: "pobsb_tampered",
          payload: { value: 0.1 },
          integrity: { content_hash: "sha256:deadbeef", hash_alg: "sha256", signed: false }
        })
      ]
    );
    const tamperedGet = await agent.get(`/api/releases/${releaseId}/production-signals`).expect(200);
    assert.equal(tamperedGet.body.observations[0].envelope.integrity.content_hash_valid, false);
    assert.equal(tamperedGet.body.observations[0].envelope.envelope_status, "hash_mismatch");
    const afterTamper = await agent.post(`/api/releases/${releaseId}/production-signals/align`).expect(200);
    assert.equal(afterTamper.body.actualOutcome, "INCIDENT");
    assert.equal(afterTamper.body.alignment, "MISS");
  });

  it("keeps corrupt and unknown stored envelopes distinct from historical V0 rows", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_corrupt_env");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-corrupt-v1", accuracy: 95 });
    const ts = nowIso();
    await run(
      `INSERT INTO production_observations (release_id, workspace_id, signal_name, value, observed_at, source, idempotency_key, created_at, envelope_json)
       VALUES ($1, $2, 'accuracy', 93, $3, 'api_human', 'corrupt-row', $3, '{not-json')`,
      [releaseId, ws, ts]
    );
    await run(
      `INSERT INTO production_observations (release_id, workspace_id, signal_name, value, observed_at, source, idempotency_key, created_at, envelope_json)
       VALUES ($1, $2, 'safety', 96, $3, 'api_human', 'future-row', $3, $4)`,
      [releaseId, ws, ts, JSON.stringify({ envelope_version: 2, batch_id: "pobsb_future" })]
    );

    const listed = await agent.get(`/api/releases/${releaseId}/production-signals`).expect(200);
    const corrupt = listed.body.observations.find((row) => row.signal_name === "accuracy");
    const unknown = listed.body.observations.find((row) => row.signal_name === "safety");
    assert.equal(corrupt.envelope.envelope_status, "corrupt");
    assert.equal(corrupt.envelope.legacy, false);
    assert.notEqual(corrupt.envelope.envelope_version, 0);
    assert.equal(unknown.envelope.envelope_status, "unsupported_version");
    assert.equal(unknown.envelope.envelope_version, 2);

    const align = await agent.post(`/api/releases/${releaseId}/production-signals/align`).expect(200);
    assert.equal(align.body.actualOutcome, "HEALTHY");
  });

  it("redacts actor identity on GET for viewers and agent API keys", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_redact");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-redact-v1", accuracy: 95 });
    await agent
      .post(`/api/releases/${releaseId}/production-signals`)
      .send(await productionIngestBody(releaseId, { error_rate: 0.2 }, { idempotency_key: `redact-${releaseId}` }))
      .expect(200);

    const humanGet = await agent.get(`/api/releases/${releaseId}/production-signals`).expect(200);
    assert.equal(humanGet.body.observations[0].envelope.provenance.actor_name, null);
    assert.ok(humanGet.body.observations[0].envelope.provenance.actor_id);
    assert.equal(humanGet.body.observations[0].envelope.integrity.content_hash_valid, true);

    const key = (await agent.post(`/api/workspaces/${ws}/api-keys`).send({ name: "obs-reader" }).expect(201)).body.api_key;
    const agentGet = await request(app)
      .get(`/api/releases/${releaseId}/production-signals`)
      .set("Authorization", `Bearer ${key}`)
      .expect(200);
    assert.equal(agentGet.body.observations[0].envelope.provenance.actor_id, null);
    assert.equal(agentGet.body.observations[0].envelope.provenance.actor_name, null);
    assert.equal(agentGet.body.observations[0].envelope.integrity.content_hash_valid, true);

    const me = await agent.get("/api/auth/me").expect(200);
    await setUserRole(me.body.user.id, ws, "engineer");
    const engineerGet = await agent.get(`/api/releases/${releaseId}/production-signals`).expect(200);
    assert.equal(engineerGet.body.observations[0].envelope.provenance.actor_id, null);
    assert.equal(engineerGet.body.observations[0].envelope.provenance.actor_name, null);
    assert.equal(engineerGet.body.observations[0].envelope.integrity.content_hash_valid, true);

    await setUserRole(me.body.user.id, ws, "viewer");
    const viewerGet = await agent.get(`/api/releases/${releaseId}/production-signals`).expect(200);
    assert.equal(viewerGet.body.observations[0].envelope.provenance.actor_id, null);
    assert.equal(viewerGet.body.observations[0].envelope.provenance.actor_name, null);
    assert.equal(viewerGet.body.observations[0].envelope.integrity.content_hash_valid, true);
  });

  it("serialises concurrent ingestion and concurrent first-time alignments", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_align_lock");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-align-lock", accuracy: 95 });
    const bodyA = await productionIngestBody(releaseId, { error_rate: 0.2 }, { idempotency_key: `lock-a-${releaseId}` });
    const bodyB = await productionIngestBody(releaseId, { accuracy: 93 }, { idempotency_key: `lock-b-${releaseId}` });

    const [first, second] = await Promise.all([
      agent.post(`/api/releases/${releaseId}/production-signals`).send(bodyA),
      agent.post(`/api/releases/${releaseId}/production-signals`).send(bodyB)
    ]);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);

    const afterIngest = await queryOne(
      "SELECT actual_outcome, observation_ids_json FROM outcome_alignments WHERE release_id = $1",
      [releaseId]
    );
    const ingestIds = JSON.parse(afterIngest.observation_ids_json);
    assert.equal(ingestIds.length, 2);
    assert.equal(afterIngest.actual_outcome, "HEALTHY");

    const releaseB = await createVerdictedRelease(agent, ws, { version: "v2-align-first", accuracy: 95 });
    const ts = nowIso();
    await run(
      `INSERT INTO production_observations (release_id, workspace_id, signal_name, value, observed_at, source, idempotency_key, created_at)
       VALUES ($1, $2, 'accuracy', 93, $3, 'api_human', 'first-a', $3),
              ($1, $2, 'safety', 96, $3, 'api_human', 'first-b', $3)`,
      [releaseB, ws, ts]
    );
    const [alignA, alignB] = await Promise.all([
      agent.post(`/api/releases/${releaseB}/production-signals/align`),
      agent.post(`/api/releases/${releaseB}/production-signals/align`)
    ]);
    assert.equal(alignA.status, 200);
    assert.equal(alignB.status, 200);
    assert.equal(alignA.body.actualOutcome, "HEALTHY");
    assert.equal(alignB.body.actualOutcome, "HEALTHY");
    assert.equal(alignA.body.observation_ids.length, 2);
    assert.deepEqual(alignA.body.observation_ids, alignB.body.observation_ids);

    const stored = await queryOne("SELECT observation_ids_json, actual_outcome FROM outcome_alignments WHERE release_id = $1", [
      releaseB
    ]);
    assert.equal(stored.actual_outcome, "HEALTHY");
    assert.equal(JSON.parse(stored.observation_ids_json).length, 2);
  });

  it("returns the original batch identity on duplicate POST without rewriting the observation", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_dup_env");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-dup-v1", accuracy: 95 });
    const body = await productionIngestBody(releaseId, { error_rate: 0.4 }, { idempotency_key: `dup-${releaseId}` });
    const first = await agent.post(`/api/releases/${releaseId}/production-signals`).send(body).expect(200);
    const replay = await agent.post(`/api/releases/${releaseId}/production-signals`).send(body).expect(409);
    assert.equal(replay.body.error, "duplicate_request");
    assert.equal(replay.body.details.batch_id, first.body.batch_id);
    assert.equal(replay.body.details.envelopes[0].envelope.batch_id, first.body.batch_id);
    assert.equal(
      replay.body.details.envelopes[0].envelope.integrity.content_hash,
      first.body.envelopes[0].envelope.integrity.content_hash
    );

    const rows = await queryAll("SELECT id FROM production_observations WHERE release_id = $1", [releaseId]);
    assert.equal(rows.length, 1);
  });

  it("returns 409 with the original batch identity for concurrent duplicate POSTs", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_dup_conc");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-dup-conc", accuracy: 95 });
    const body = await productionIngestBody(releaseId, { error_rate: 0.4 }, { idempotency_key: `dup-conc-${releaseId}` });

    const responses = await withTimeout(
      Promise.all([
        agent.post(`/api/releases/${releaseId}/production-signals`).send(body),
        agent.post(`/api/releases/${releaseId}/production-signals`).send(body),
        agent.post(`/api/releases/${releaseId}/production-signals`).send(body)
      ]),
      15000,
      "concurrent duplicate POST"
    );
    const statuses = responses.map((res) => res.status).sort();
    assert.deepEqual(statuses, [200, 409, 409]);
    const winner = responses.find((res) => res.status === 200);
    const duplicates = responses.filter((res) => res.status === 409);
    assert.ok(winner.body.batch_id);
    for (const dup of duplicates) {
      assert.equal(dup.body.error, "duplicate_request");
      assert.equal(dup.body.details.batch_id, winner.body.batch_id);
      assert.equal(dup.body.details.envelopes[0].envelope.batch_id, winner.body.batch_id);
      assert.equal(
        dup.body.details.envelopes[0].envelope.integrity.content_hash,
        winner.body.envelopes[0].envelope.integrity.content_hash
      );
      assert.equal(JSON.stringify(dup.body).includes("current transaction is aborted"), false);
    }
    const rows = await queryAll("SELECT id, batch_id FROM production_observations WHERE release_id = $1", [releaseId]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].batch_id, winner.body.batch_id);
  });

  it("does not deadlock concurrent live alignment and multi-release workspace recalculation", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_lock_order");
    const releaseA = await createVerdictedRelease(agent, ws, { version: "v2-lock-a", accuracy: 95 });
    const releaseB = await createVerdictedRelease(agent, ws, { version: "v2-lock-b", accuracy: 95 });
    await agent
      .post(`/api/releases/${releaseA}/production-signals`)
      .send(await productionIngestBody(releaseA, { error_rate: 0.2 }, { idempotency_key: `lock-a-${releaseA}` }))
      .expect(200);
    await agent
      .post(`/api/releases/${releaseB}/production-signals`)
      .send(await productionIngestBody(releaseB, { accuracy: 93 }, { idempotency_key: `lock-b-${releaseB}` }))
      .expect(200);

    let liveDuringHold;
    await withTimeout(
      transaction(async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [ws]);
        await tx.queryAll("SELECT release_id FROM outcome_alignments WHERE workspace_id = $1 FOR UPDATE", [ws]);
        liveDuringHold = computeOutcomeAlignment(releaseA, ws);
        await new Promise((resolve) => setTimeout(resolve, 150));
        await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`prod_align:${releaseA}`]);
      }),
      10000,
      "workspace lock hold with live alignment"
    );
    const heldLive = await withTimeout(liveDuringHold, 10000, "live alignment after lock hold");
    assert.equal(heldLive.actualOutcome, "HEALTHY");

    const [recalc, alignA, alignB] = await withTimeout(
      Promise.all([
        recomputeWorkspaceProductionAlignments(ws, { updateVcsWindowLabels: false }),
        computeOutcomeAlignment(releaseA, ws),
        agent.post(`/api/releases/${releaseB}/production-signals/align`)
      ]),
      15000,
      "concurrent recalculation and alignment"
    );
    assert.ok(recalc);
    assert.equal(alignA.actualOutcome, "HEALTHY");
    assert.equal(alignB.status, 200);
    assert.equal(alignB.body.actualOutcome, "HEALTHY");
  });

  it("returns alignment_compute_failed after observations are recorded when alignment cannot complete", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_align_fail");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-align-fail", accuracy: 95 });
    await run(`
      CREATE OR REPLACE FUNCTION verdikt_test_fail_align() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'forced alignment failure';
      END;
      $$ LANGUAGE plpgsql
    `);
    await run(`
      CREATE TRIGGER verdikt_test_fail_align
      BEFORE INSERT OR UPDATE ON outcome_alignments
      FOR EACH ROW EXECUTE PROCEDURE verdikt_test_fail_align()
    `);
    try {
      const failed = await agent
        .post(`/api/releases/${releaseId}/production-signals`)
        .send(await productionIngestBody(releaseId, { error_rate: 0.2 }, { idempotency_key: `align-fail-${releaseId}` }));
      assert.equal(failed.status, 500);
      assert.equal(failed.body.error, "alignment_compute_failed");
      assert.equal(failed.body.details.release_id, releaseId);
      assert.deepEqual(failed.body.details.inserted, ["error_rate"]);
      const stored = await queryAll("SELECT id FROM production_observations WHERE release_id = $1", [releaseId]);
      assert.equal(stored.length, 1);
    } finally {
      await run("DROP TRIGGER IF EXISTS verdikt_test_fail_align ON outcome_alignments");
      await run("DROP FUNCTION IF EXISTS verdikt_test_fail_align()");
    }
  });

  it("does not present tampered integrity metadata as a verified envelope", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_integrity_meta");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-integrity-meta", accuracy: 95 });
    await agent
      .post(`/api/releases/${releaseId}/production-signals`)
      .send(await productionIngestBody(releaseId, { error_rate: 0.2 }, { idempotency_key: `meta-${releaseId}` }))
      .expect(200);

    const stored = await queryOne("SELECT envelope_json FROM production_observations WHERE release_id = $1", [releaseId]);
    const envelope = JSON.parse(stored.envelope_json);
    envelope.integrity.signed = true;
    envelope.integrity.hash_alg = "md5";
    await run("UPDATE production_observations SET envelope_json = $2 WHERE release_id = $1", [
      releaseId,
      JSON.stringify(envelope)
    ]);

    const listed = await agent.get(`/api/releases/${releaseId}/production-signals`).expect(200);
    assert.equal(listed.body.observations[0].envelope.integrity.content_hash_valid, false);
    assert.equal(listed.body.observations[0].envelope.envelope_status, "hash_mismatch");
    assert.notEqual(listed.body.observations[0].envelope.envelope_status, "ok");
    assert.equal(listed.body.observations[0].envelope.integrity.signed, false);
    assert.equal(listed.body.observations[0].envelope.integrity.hash_alg, null);
    assert.notEqual(listed.body.observations[0].envelope.integrity.signed, true);
    assert.notEqual(listed.body.observations[0].envelope.integrity.hash_alg, "md5");
  });

  it("redacts actor identity for internal cross-workspace readers", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_xws_owner");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-xws-v1", accuracy: 95 });
    await agent
      .post(`/api/releases/${releaseId}/production-signals`)
      .send(await productionIngestBody(releaseId, { error_rate: 0.2 }, { idempotency_key: `xws-${releaseId}` }))
      .expect(200);

    const ownerGet = await agent.get(`/api/releases/${releaseId}/production-signals`).expect(200);
    assert.ok(ownerGet.body.observations[0].envelope.provenance.actor_id);

    const internalEmail = `ops_${crypto.randomBytes(4).toString("hex")}@internal.test`;
    const internal = request.agent(app);
    await internal.post("/api/auth/register").send({ email: internalEmail, password: "password123", name: "Ops" }).expect(200);
    await internal.post("/api/auth/login").send({ email: internalEmail, password: "password123" }).expect(200);
    const internalGet = await internal.get(`/api/releases/${releaseId}/production-signals`).expect(200);
    assert.equal(internalGet.body.observations[0].envelope.provenance.actor_id, null);
    assert.equal(internalGet.body.observations[0].envelope.provenance.actor_name, null);
    assert.equal(internalGet.body.observations[0].envelope.integrity.content_hash_valid, true);
  });

  it("treats empty-string envelope_json as corrupt on GET rather than legacy V0", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_empty_env");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-empty-env", accuracy: 95 });
    const ts = nowIso();
    await run(
      `INSERT INTO production_observations (release_id, workspace_id, signal_name, value, observed_at, source, idempotency_key, created_at, envelope_json)
       VALUES ($1, $2, 'accuracy', 93, $3, 'api_human', 'empty-row', $3, '')`,
      [releaseId, ws, ts]
    );

    const listed = await agent.get(`/api/releases/${releaseId}/production-signals`).expect(200);
    assert.equal(listed.body.observations[0].envelope.envelope_status, "corrupt");
    assert.equal(listed.body.observations[0].envelope.legacy, false);
    assert.notEqual(listed.body.observations[0].envelope.envelope_version, 0);
    const raw = await queryOne("SELECT envelope_json FROM production_observations WHERE release_id = $1", [releaseId]);
    assert.equal(raw.envelope_json, "");
  });

  it("recovers closed-window VCS alignment on duplicate retry after a failed alignment", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_vcs_align_retry");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-vcs-align-retry", accuracy: 95 });
    await agent
      .post(`/api/releases/${releaseId}/production-signals`)
      .send(await productionIngestBody(releaseId, { error_rate: 0.2 }, { idempotency_key: `healthy-${releaseId}` }))
      .expect(200);
    const before = await queryOne("SELECT actual_outcome, alignment FROM outcome_alignments WHERE release_id = $1", [
      releaseId
    ]);
    assert.equal(before.actual_outcome, "HEALTHY");
    assert.equal(before.alignment, "CORRECT");

    const rel = await queryOne("SELECT commit_sha FROM releases WHERE id = $1", [releaseId]);
    await agent
      .put(`/api/workspaces/${ws}/vcs-integration`)
      .send({ provider: "github", owner: "useverdikt", repo: "Verdikt", access_token: "ghp_test_token_123456" })
      .expect(200);
    const start = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    const end = new Date(Date.now() - 60 * 1000).toISOString();
    await run(
      `INSERT INTO vcs_monitoring_windows
        (release_id, workspace_id, commit_sha, pr_number, monitoring_start, monitoring_end, window_minutes, status, created_at, scan_count)
       VALUES ($1, $2, $3, 290, $4, $5, 120, 'scanning', $6, 0)
       ON CONFLICT (release_id) DO UPDATE SET monitoring_start = excluded.monitoring_start, monitoring_end = excluded.monitoring_end, status = 'scanning', scan_count = 0, pr_number = 290`,
      [releaseId, ws, rel.commit_sha, start, end, nowIso()]
    );
    global.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/repos/useverdikt/Verdikt")) {
        return { ok: true, status: 200, json: async () => ({ default_branch: "main" }) };
      }
      if (u.includes("/pulls/290")) {
        return { ok: true, status: 200, json: async () => ({ base: { ref: "main" } }) };
      }
      if (u.includes("/commits?")) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ sha: "abcd1111", commit: { message: `Revert leak ${rel.commit_sha}` } }]
        };
      }
      return { ok: true, status: 200, json: async () => [] };
    };

    await run(`
      CREATE OR REPLACE FUNCTION verdikt_test_fail_align() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'forced alignment failure';
      END;
      $$ LANGUAGE plpgsql
    `);
    await run(`
      CREATE TRIGGER verdikt_test_fail_align
      BEFORE INSERT OR UPDATE ON outcome_alignments
      FOR EACH ROW EXECUTE PROCEDURE verdikt_test_fail_align()
    `);

    try {
      const windowRow = await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId]);
      await assert.rejects(() => scanWindow(windowRow), /alignment_compute_failed/);
      const afterFail = await queryOne(
        "SELECT status, scan_count FROM vcs_monitoring_windows WHERE release_id = $1",
        [releaseId]
      );
      assert.equal(afterFail.status, "scanning");
      assert.equal(Number(afterFail.scan_count), 0);
      const stale = await queryOne("SELECT actual_outcome, alignment FROM outcome_alignments WHERE release_id = $1", [
        releaseId
      ]);
      assert.equal(stale.actual_outcome, "HEALTHY");
      assert.equal(stale.alignment, "CORRECT");
      const inserted = await queryAll(
        "SELECT id, signal_name, idempotency_key FROM production_observations WHERE release_id = $1 ORDER BY id ASC",
        [releaseId]
      );
      assert.ok(inserted.some((row) => row.signal_name === "vcs_reverts" && Number(row.id) > 0));
      const observationCount = inserted.length;

      await assert.rejects(
        async () => scanWindow(await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId])),
        /alignment_compute_failed/
      );
      const afterFailedRetry = await queryOne(
        "SELECT status, scan_count FROM vcs_monitoring_windows WHERE release_id = $1",
        [releaseId]
      );
      assert.equal(afterFailedRetry.status, "scanning");
      assert.notEqual(afterFailedRetry.status, "complete");
      const stillStale = await queryOne("SELECT actual_outcome, alignment FROM outcome_alignments WHERE release_id = $1", [
        releaseId
      ]);
      assert.equal(stillStale.actual_outcome, "HEALTHY");
      const afterFailedRetryRows = await queryAll("SELECT id FROM production_observations WHERE release_id = $1", [
        releaseId
      ]);
      assert.equal(afterFailedRetryRows.length, observationCount);

      await run("DROP TRIGGER IF EXISTS verdikt_test_fail_align ON outcome_alignments");
      const retryStatus = await scanWindow(
        await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId])
      );
      assert.equal(retryStatus, "complete");
      const afterRetry = await queryOne(
        "SELECT status, inferred_outcome FROM vcs_monitoring_windows WHERE release_id = $1",
        [releaseId]
      );
      assert.equal(afterRetry.status, "complete");
      assert.equal(afterRetry.inferred_outcome, "INCIDENT");
      const recovered = await queryOne(
        "SELECT actual_outcome, alignment, observation_ids_json FROM outcome_alignments WHERE release_id = $1",
        [releaseId]
      );
      assert.equal(recovered.actual_outcome, "INCIDENT");
      assert.equal(recovered.alignment, "MISS");
      const recoveredIds = JSON.parse(recovered.observation_ids_json);
      const revert = inserted.find((row) => row.signal_name === "vcs_reverts");
      assert.ok(recoveredIds.map(String).includes(String(revert.id)));
      const afterRetryRows = await queryAll("SELECT id FROM production_observations WHERE release_id = $1", [releaseId]);
      assert.equal(afterRetryRows.length, observationCount);

      const repeated = await scanWindow(
        await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId])
      );
      assert.equal(repeated, "complete");
      const afterRepeat = await queryAll("SELECT id FROM production_observations WHERE release_id = $1", [releaseId]);
      assert.equal(afterRepeat.length, observationCount);
      const stillIncident = await queryOne("SELECT actual_outcome, alignment FROM outcome_alignments WHERE release_id = $1", [
        releaseId
      ]);
      assert.equal(stillIncident.actual_outcome, "INCIDENT");
      assert.equal(stillIncident.alignment, "MISS");
    } finally {
      await run("DROP TRIGGER IF EXISTS verdikt_test_fail_align ON outcome_alignments");
      await run("DROP FUNCTION IF EXISTS verdikt_test_fail_align()");
    }
  });

  it("recovers closed-window alignment when a retry sees a successful empty provider response", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_vcs_empty_retry");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-vcs-empty-retry", accuracy: 95 });
    await agent
      .post(`/api/releases/${releaseId}/production-signals`)
      .send(await productionIngestBody(releaseId, { error_rate: 0.2 }, { idempotency_key: `healthy-empty-${releaseId}` }))
      .expect(200);

    const rel = await queryOne("SELECT commit_sha FROM releases WHERE id = $1", [releaseId]);
    await agent
      .put(`/api/workspaces/${ws}/vcs-integration`)
      .send({ provider: "github", owner: "useverdikt", repo: "Verdikt", access_token: "ghp_test_token_123456" })
      .expect(200);
    const start = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    const end = new Date(Date.now() - 60 * 1000).toISOString();
    await run(
      `INSERT INTO vcs_monitoring_windows
        (release_id, workspace_id, commit_sha, pr_number, monitoring_start, monitoring_end, window_minutes, status, created_at, scan_count)
       VALUES ($1, $2, $3, 291, $4, $5, 120, 'scanning', $6, 0)
       ON CONFLICT (release_id) DO UPDATE SET monitoring_start = excluded.monitoring_start, monitoring_end = excluded.monitoring_end, status = 'scanning', scan_count = 0, pr_number = 291`,
      [releaseId, ws, rel.commit_sha, start, end, nowIso()]
    );

    let providerMode = "revert";
    global.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/repos/useverdikt/Verdikt")) {
        return { ok: true, status: 200, json: async () => ({ default_branch: "main" }) };
      }
      if (u.includes("/pulls/291")) {
        return { ok: true, status: 200, json: async () => ({ base: { ref: "main" } }) };
      }
      if (u.includes("/commits?") && providerMode === "revert") {
        return {
          ok: true,
          status: 200,
          json: async () => [{ sha: "abcd2222", commit: { message: `Revert leak ${rel.commit_sha}` } }]
        };
      }
      return { ok: true, status: 200, json: async () => [] };
    };

    await run(`
      CREATE OR REPLACE FUNCTION verdikt_test_fail_align() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'forced alignment failure';
      END;
      $$ LANGUAGE plpgsql
    `);
    await run(`
      CREATE TRIGGER verdikt_test_fail_align
      BEFORE INSERT OR UPDATE ON outcome_alignments
      FOR EACH ROW EXECUTE PROCEDURE verdikt_test_fail_align()
    `);

    try {
      await assert.rejects(
        async () => scanWindow(await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId])),
        /alignment_compute_failed/
      );
      const afterFail = await queryOne(
        "SELECT status, scan_count FROM vcs_monitoring_windows WHERE release_id = $1",
        [releaseId]
      );
      assert.equal(afterFail.status, "scanning");
      const stored = await queryAll(
        "SELECT id, signal_name FROM production_observations WHERE release_id = $1 ORDER BY id ASC",
        [releaseId]
      );
      assert.ok(stored.some((row) => row.signal_name === "vcs_reverts"));
      const observationCount = stored.length;
      assert.equal(await alignmentNeedsObservationRecompute(releaseId), true);

      providerMode = "empty";
      await assert.rejects(
        async () => scanWindow(await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId])),
        /alignment_compute_failed/
      );
      const afterEmptyFail = await queryOne(
        "SELECT status FROM vcs_monitoring_windows WHERE release_id = $1",
        [releaseId]
      );
      assert.equal(afterEmptyFail.status, "scanning");
      const stillStale = await queryOne("SELECT actual_outcome, alignment FROM outcome_alignments WHERE release_id = $1", [
        releaseId
      ]);
      assert.equal(stillStale.actual_outcome, "HEALTHY");
      assert.equal(stillStale.alignment, "CORRECT");

      await run("DROP TRIGGER IF EXISTS verdikt_test_fail_align ON outcome_alignments");
      const retryStatus = await scanWindow(
        await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId])
      );
      assert.equal(retryStatus, "complete");
      const recovered = await queryOne(
        "SELECT actual_outcome, alignment, observation_ids_json FROM outcome_alignments WHERE release_id = $1",
        [releaseId]
      );
      assert.equal(recovered.actual_outcome, "INCIDENT");
      assert.equal(recovered.alignment, "MISS");
      const recoveredWindow = await queryOne(
        "SELECT status, inferred_outcome, inferred_signals_json FROM vcs_monitoring_windows WHERE release_id = $1",
        [releaseId]
      );
      assert.equal(recoveredWindow.status, "complete");
      assert.equal(recoveredWindow.inferred_outcome, "INCIDENT");
      assert.notEqual(recoveredWindow.inferred_outcome, "NO_INCIDENT_FOUND");
      assert.equal(Number(JSON.parse(recoveredWindow.inferred_signals_json).vcs_reverts), 1);
      const revert = stored.find((row) => row.signal_name === "vcs_reverts");
      assert.ok(JSON.parse(recovered.observation_ids_json).map(String).includes(String(revert.id)));
      assert.equal(await alignmentNeedsObservationRecompute(releaseId), false);
      const afterRetryRows = await queryAll("SELECT id FROM production_observations WHERE release_id = $1", [releaseId]);
      assert.equal(afterRetryRows.length, observationCount);

      const repeated = await scanWindow(
        await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId])
      );
      assert.equal(repeated, "complete");
      const afterRepeatRows = await queryAll("SELECT id FROM production_observations WHERE release_id = $1", [releaseId]);
      assert.equal(afterRepeatRows.length, observationCount);
      const stillIncident = await queryOne("SELECT actual_outcome, alignment FROM outcome_alignments WHERE release_id = $1", [
        releaseId
      ]);
      assert.equal(stillIncident.actual_outcome, "INCIDENT");
      assert.equal(stillIncident.alignment, "MISS");
      const stillIncidentWindow = await queryOne(
        "SELECT inferred_outcome FROM vcs_monitoring_windows WHERE release_id = $1",
        [releaseId]
      );
      assert.equal(stillIncidentWindow.inferred_outcome, "INCIDENT");
    } finally {
      await run("DROP TRIGGER IF EXISTS verdikt_test_fail_align ON outcome_alignments");
      await run("DROP FUNCTION IF EXISTS verdikt_test_fail_align()");
    }
  });

  it("treats timestamp-equal observations as stale when eligible IDs are missing from alignment", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_ts_equal");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-ts-equal", accuracy: 95 });
    await agent
      .post(`/api/releases/${releaseId}/production-signals`)
      .send(await productionIngestBody(releaseId, { error_rate: 0.2 }, { idempotency_key: `healthy-ts-${releaseId}` }))
      .expect(200);

    const rel = await queryOne("SELECT commit_sha FROM releases WHERE id = $1", [releaseId]);
    await agent
      .put(`/api/workspaces/${ws}/vcs-integration`)
      .send({ provider: "github", owner: "useverdikt", repo: "Verdikt", access_token: "ghp_test_token_123456" })
      .expect(200);
    const start = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    const end = new Date(Date.now() - 60 * 1000).toISOString();
    await run(
      `INSERT INTO vcs_monitoring_windows
        (release_id, workspace_id, commit_sha, pr_number, monitoring_start, monitoring_end, window_minutes, status, created_at, scan_count)
       VALUES ($1, $2, $3, 292, $4, $5, 120, 'scanning', $6, 0)
       ON CONFLICT (release_id) DO UPDATE SET monitoring_start = excluded.monitoring_start, monitoring_end = excluded.monitoring_end, status = 'scanning', scan_count = 0, pr_number = 292`,
      [releaseId, ws, rel.commit_sha, start, end, nowIso()]
    );
    global.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/repos/useverdikt/Verdikt")) {
        return { ok: true, status: 200, json: async () => ({ default_branch: "main" }) };
      }
      if (u.includes("/pulls/292")) {
        return { ok: true, status: 200, json: async () => ({ base: { ref: "main" } }) };
      }
      if (u.includes("/commits?")) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ sha: "abcd3333", commit: { message: `Revert leak ${rel.commit_sha}` } }]
        };
      }
      return { ok: true, status: 200, json: async () => [] };
    };

    await run(`
      CREATE OR REPLACE FUNCTION verdikt_test_fail_align() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'forced alignment failure';
      END;
      $$ LANGUAGE plpgsql
    `);
    await run(`
      CREATE TRIGGER verdikt_test_fail_align
      BEFORE INSERT OR UPDATE ON outcome_alignments
      FOR EACH ROW EXECUTE PROCEDURE verdikt_test_fail_align()
    `);

    try {
      await assert.rejects(
        async () => scanWindow(await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId])),
        /alignment_compute_failed/
      );
      const align = await queryOne("SELECT updated_at, actual_outcome FROM outcome_alignments WHERE release_id = $1", [
        releaseId
      ]);
      assert.equal(align.actual_outcome, "HEALTHY");
      const alignedAt =
        align.updated_at instanceof Date ? align.updated_at.toISOString() : new Date(align.updated_at).toISOString();
      await run("UPDATE production_observations SET created_at = $2 WHERE release_id = $1", [releaseId, alignedAt]);
      assert.equal(await alignmentNeedsObservationRecompute(releaseId), true);

      await run("DROP TRIGGER IF EXISTS verdikt_test_fail_align ON outcome_alignments");
      const retryStatus = await scanWindow(
        await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId])
      );
      assert.equal(retryStatus, "complete");
      const recovered = await queryOne(
        "SELECT actual_outcome, alignment, observation_ids_json FROM outcome_alignments WHERE release_id = $1",
        [releaseId]
      );
      assert.equal(recovered.actual_outcome, "INCIDENT");
      assert.equal(recovered.alignment, "MISS");
      const revert = await queryOne(
        "SELECT id FROM production_observations WHERE release_id = $1 AND signal_name = 'vcs_reverts'",
        [releaseId]
      );
      assert.ok(JSON.parse(recovered.observation_ids_json).map(String).includes(String(revert.id)));
      assert.equal(await alignmentNeedsObservationRecompute(releaseId), false);
    } finally {
      await run("DROP TRIGGER IF EXISTS verdikt_test_fail_align ON outcome_alignments");
      await run("DROP FUNCTION IF EXISTS verdikt_test_fail_align()");
    }
  });

  it("does not treat a concurrent eligible insert as current alignment", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_conc_insert");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-conc-insert", accuracy: 95 });
    const body = await productionIngestBody(releaseId, { error_rate: 0.2 }, { idempotency_key: `healthy-conc-${releaseId}` });
    await agent.post(`/api/releases/${releaseId}/production-signals`).send(body).expect(200);
    const before = await queryOne(
      "SELECT actual_outcome, alignment, updated_at, observation_ids_json FROM outcome_alignments WHERE release_id = $1",
      [releaseId]
    );
    assert.equal(before.actual_outcome, "HEALTHY");
    const alignedIds = JSON.parse(before.observation_ids_json).map(String);

    const rel = await queryOne("SELECT commit_sha, verdict_issued_at FROM releases WHERE id = $1", [releaseId]);
    const alignedAt =
      before.updated_at instanceof Date ? before.updated_at.toISOString() : new Date(before.updated_at).toISOString();
    await run(
      `INSERT INTO production_observations
        (release_id, workspace_id, signal_name, value, observed_at, source, idempotency_key, created_at)
       VALUES ($1, $2, 'error_rate', 7.2, $3, 'api_human', $4, $5)`,
      [releaseId, ws, rel.verdict_issued_at || alignedAt, `conc-insert-${releaseId}`, alignedAt]
    );
    await run(
      `INSERT INTO production_observations
        (release_id, workspace_id, signal_name, value, observed_at, source, idempotency_key, metadata_json, created_at)
       VALUES ($1, $2, 'vcs_reverts', 1, $3, 'vcs_inference', $4, $5, $6)`,
      [
        releaseId,
        ws,
        rel.verdict_issued_at || alignedAt,
        `ineligible-vcs-${releaseId}`,
        JSON.stringify({ findings_summary: "historical" }),
        alignedAt
      ]
    );

    assert.equal(await alignmentNeedsObservationRecompute(releaseId), true);
    const replay = await agent.post(`/api/releases/${releaseId}/production-signals`).send(body).expect(409);
    assert.equal(replay.body.error, "duplicate_request");
    const recovered = await queryOne(
      "SELECT actual_outcome, alignment, observation_ids_json FROM outcome_alignments WHERE release_id = $1",
      [releaseId]
    );
    assert.equal(recovered.actual_outcome, "INCIDENT");
    assert.equal(recovered.alignment, "MISS");
    const recoveredIds = JSON.parse(recovered.observation_ids_json).map(String);
    const inserted = await queryOne(
      "SELECT id FROM production_observations WHERE release_id = $1 AND idempotency_key = $2",
      [releaseId, `conc-insert-${releaseId}`]
    );
    const ineligible = await queryOne(
      "SELECT id FROM production_observations WHERE release_id = $1 AND idempotency_key = $2",
      [releaseId, `ineligible-vcs-${releaseId}`]
    );
    assert.ok(recoveredIds.includes(String(inserted.id)));
    assert.equal(recoveredIds.includes(String(ineligible.id)), false);
    assert.ok(alignedIds.every((id) => recoveredIds.includes(id)));
    assert.equal(await alignmentNeedsObservationRecompute(releaseId), false);

    const rows = await queryAll("SELECT id FROM production_observations WHERE release_id = $1", [releaseId]);
    const secondReplay = await agent.post(`/api/releases/${releaseId}/production-signals`).send(body).expect(409);
    assert.equal(secondReplay.body.error, "duplicate_request");
    const afterRepeat = await queryAll("SELECT id FROM production_observations WHERE release_id = $1", [releaseId]);
    assert.equal(afterRepeat.length, rows.length);
  });

  it("recovers HTTP alignment on duplicate POST after alignment_compute_failed", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_http_align_retry");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-http-align-retry", accuracy: 95 });
    const body = await productionIngestBody(releaseId, { error_rate: 7.2 }, { idempotency_key: `http-retry-${releaseId}` });

    await run(`
      CREATE OR REPLACE FUNCTION verdikt_test_fail_align() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'forced alignment failure';
      END;
      $$ LANGUAGE plpgsql
    `);
    await run(`
      CREATE TRIGGER verdikt_test_fail_align
      BEFORE INSERT OR UPDATE ON outcome_alignments
      FOR EACH ROW EXECUTE PROCEDURE verdikt_test_fail_align()
    `);

    try {
      const failed = await agent.post(`/api/releases/${releaseId}/production-signals`).send(body);
      assert.equal(failed.status, 500);
      assert.equal(failed.body.error, "alignment_compute_failed");
      const stored = await queryAll("SELECT id, batch_id FROM production_observations WHERE release_id = $1", [releaseId]);
      assert.equal(stored.length, 1);
      assert.equal(await alignmentNeedsObservationRecompute(releaseId), true);

      const retryFail = await agent.post(`/api/releases/${releaseId}/production-signals`).send(body);
      assert.equal(retryFail.status, 500);
      assert.equal(retryFail.body.error, "alignment_compute_failed");
      const stillMissing = await queryOne("SELECT release_id FROM outcome_alignments WHERE release_id = $1", [releaseId]);
      assert.equal(stillMissing, undefined);

      await run("DROP TRIGGER IF EXISTS verdikt_test_fail_align ON outcome_alignments");
      const recovered = await agent.post(`/api/releases/${releaseId}/production-signals`).send(body).expect(409);
      assert.equal(recovered.body.error, "duplicate_request");
      assert.equal(recovered.body.details.batch_id, stored[0].batch_id);
      const alignment = await queryOne(
        "SELECT actual_outcome, alignment, observation_ids_json FROM outcome_alignments WHERE release_id = $1",
        [releaseId]
      );
      assert.equal(alignment.actual_outcome, "INCIDENT");
      assert.equal(alignment.alignment, "MISS");
      assert.ok(JSON.parse(alignment.observation_ids_json).map(String).includes(String(stored[0].id)));
      const after = await queryAll("SELECT id FROM production_observations WHERE release_id = $1", [releaseId]);
      assert.equal(after.length, 1);
    } finally {
      await run("DROP TRIGGER IF EXISTS verdikt_test_fail_align ON outcome_alignments");
      await run("DROP FUNCTION IF EXISTS verdikt_test_fail_align()");
    }
  });

  it("does not create an alignment on silent close when only ineligible historical VCS rows exist", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_silent_ineligible");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-silent-ineligible", accuracy: 95 });
    const rel = await queryOne("SELECT commit_sha, verdict_issued_at FROM releases WHERE id = $1", [releaseId]);
    await run(
      `INSERT INTO production_observations
        (release_id, workspace_id, signal_name, value, observed_at, source, idempotency_key, metadata_json, created_at)
       VALUES ($1, $2, 'vcs_reverts', 1, $3, 'vcs_inference', $4, $5, $6)`,
      [
        releaseId,
        ws,
        rel.verdict_issued_at,
        `historical-ineligible-${releaseId}`,
        JSON.stringify({ findings_summary: "historical" }),
        nowIso()
      ]
    );
    await agent
      .put(`/api/workspaces/${ws}/vcs-integration`)
      .send({ provider: "github", owner: "useverdikt", repo: "Verdikt", access_token: "ghp_test_token_123456" })
      .expect(200);
    const start = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    const end = new Date(Date.now() - 60 * 1000).toISOString();
    await run(
      `INSERT INTO vcs_monitoring_windows
        (release_id, workspace_id, commit_sha, pr_number, monitoring_start, monitoring_end, window_minutes, status, created_at)
       VALUES ($1, $2, $3, NULL, $4, $5, 120, 'pending', $6)
       ON CONFLICT (release_id) DO UPDATE SET monitoring_start = excluded.monitoring_start, monitoring_end = excluded.monitoring_end, status = 'pending'`,
      [releaseId, ws, rel.commit_sha, start, end, nowIso()]
    );
    global.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/repos/useverdikt/Verdikt")) {
        return { ok: true, status: 200, json: async () => ({ default_branch: "main" }) };
      }
      return { ok: true, status: 200, json: async () => [] };
    };

    assert.equal(await alignmentNeedsObservationRecompute(releaseId), false);
    const status = await scanWindow(await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId]));
    assert.equal(status, "complete");
    const win = await queryOne("SELECT inferred_outcome FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId]);
    assert.equal(win.inferred_outcome, "NO_INCIDENT_FOUND");
    const obs = await queryAll("SELECT id FROM production_observations WHERE release_id = $1", [releaseId]);
    assert.equal(obs.length, 1);
    const alignment = await queryOne("SELECT release_id FROM outcome_alignments WHERE release_id = $1", [releaseId]);
    assert.equal(alignment, undefined);
  });

  it("keeps a silent VCS window NO_INCIDENT_FOUND when only runtime observations produced alignment", async () => {
    const { agent, ws } = await registerWorkspace(app, "v2_silent_runtime");
    const releaseId = await createVerdictedRelease(agent, ws, { version: "v2-silent-runtime", accuracy: 95 });
    await agent
      .post(`/api/releases/${releaseId}/production-signals`)
      .send(await productionIngestBody(releaseId, { error_rate: 7.2 }, { idempotency_key: `runtime-${releaseId}` }))
      .expect(200);
    const rel = await queryOne("SELECT commit_sha FROM releases WHERE id = $1", [releaseId]);
    await agent
      .put(`/api/workspaces/${ws}/vcs-integration`)
      .send({ provider: "github", owner: "useverdikt", repo: "Verdikt", access_token: "ghp_test_token_123456" })
      .expect(200);
    const start = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    const end = new Date(Date.now() - 60 * 1000).toISOString();
    await run(
      `INSERT INTO vcs_monitoring_windows
        (release_id, workspace_id, commit_sha, pr_number, monitoring_start, monitoring_end, window_minutes, status, created_at)
       VALUES ($1, $2, $3, NULL, $4, $5, 120, 'pending', $6)
       ON CONFLICT (release_id) DO UPDATE SET monitoring_start = excluded.monitoring_start, monitoring_end = excluded.monitoring_end, status = 'pending'`,
      [releaseId, ws, rel.commit_sha, start, end, nowIso()]
    );
    global.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/repos/useverdikt/Verdikt")) {
        return { ok: true, status: 200, json: async () => ({ default_branch: "main" }) };
      }
      return { ok: true, status: 200, json: async () => [] };
    };

    const status = await scanWindow(await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId]));
    assert.equal(status, "complete");
    const win = await queryOne("SELECT inferred_outcome FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId]);
    assert.equal(win.inferred_outcome, "NO_INCIDENT_FOUND");
    const alignment = await queryOne("SELECT actual_outcome, alignment FROM outcome_alignments WHERE release_id = $1", [
      releaseId
    ]);
    assert.equal(alignment.actual_outcome, "INCIDENT");
    assert.equal(alignment.alignment, "MISS");
  });
});

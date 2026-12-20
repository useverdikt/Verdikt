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

const { queryAll, queryOne, run } = require("../src/database");
const { nowIso } = require("../src/lib/time");
const {
  createApp,
  ensureWorkspaceSeeded,
  seedDefaultThresholdsForTest,
  writeAudit
} = require("./helpers/backendFixtures");
const {
  deriveActualOutcome,
  aggregateProductionObservations,
  ingestProductionSignals,
  computeOutcomeAlignment,
  computeProductionAdjustment,
  getWorkspaceProductionHealth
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
});

"use strict";

/**
 * correlationEngine.js
 * Pairwise Pearson correlation + failure mode classification.
 */

const { queryAll, transaction } = require("../database");
const { nowIso } = require("../lib/time");

const FAILURE_MODE_RULES = [
  {
    id: "ai_quality_regression",
    label: "AI Quality Regression",
    description: "Core AI evaluation metrics dropped below acceptable thresholds.",
    signals: ["accuracy", "relevance", "hallucination", "tone", "safety"],
    minMatch: 2
  },
  {
    id: "safety_breach",
    label: "Safety / Alignment Breach",
    description: "Safety or hallucination signals indicate unacceptable model risk.",
    signals: ["safety", "hallucination"],
    minMatch: 1,
    hard: true
  },
  {
    id: "performance_degradation",
    label: "Performance Degradation",
    description: "Latency and/or throughput signals exceed acceptable bounds.",
    signals: ["p95latency", "p99latency", "startup", "screenload", "fps"],
    minMatch: 2
  },
  {
    id: "stability_failure",
    label: "Stability Failure",
    description: "Crash, error, or OOM rates exceed allowed maximums.",
    signals: ["crashrate", "anrrate", "errorrate", "oomrate", "jserrors", "errorunderload"],
    minMatch: 2
  },
  {
    id: "test_coverage_gap",
    label: "Test Coverage Gap",
    description: "Smoke or regression test pass rates are insufficient.",
    signals: ["smoke", "e2e_regression", "manual_qa_pct"],
    minMatch: 1
  },
  {
    id: "recovery_sla_miss",
    label: "Recovery SLA Miss",
    description: "Recovery or latency under load exceeds SLA threshold.",
    signals: ["recovery", "errorunderload", "p99latency"],
    minMatch: 2
  }
];

function pearson(xs, ys) {
  const n = xs.length;
  if (n < 3) return null;
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0,
    dx2 = 0,
    dy2 = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  const denom = Math.sqrt(dx2 * dy2);
  return denom === 0 ? 0 : Math.max(-1, Math.min(1, num / denom));
}

async function computeAndPersistCorrelations(workspaceId, windowN = 20) {
  const certReleases = await queryAll(
    `
    SELECT id FROM releases
    WHERE workspace_id = $1 AND status IN ('CERTIFIED','CERTIFIED_WITH_OVERRIDE')
      AND verdict_issued_at IS NOT NULL
    ORDER BY verdict_issued_at DESC
    LIMIT $2
  `,
    [workspaceId, windowN]
  );

  if (certReleases.length < 3) return { computed: 0, reason: "insufficient_certified_releases" };

  // Batch-load all signals across the certified release window in one query (eliminates N+1).
  const releaseIds = certReleases.map((r) => r.id);
  const relIndexById = new Map(releaseIds.map((id, idx) => [id, idx]));
  const allSigs = await queryAll(
    "SELECT release_id, signal_id, value FROM signals WHERE release_id = ANY($1::text[]) ORDER BY id ASC",
    [releaseIds]
  );
  const latestByRel = new Map();
  for (const s of allSigs) {
    let seen = latestByRel.get(s.release_id);
    if (!seen) {
      seen = {};
      latestByRel.set(s.release_id, seen);
    }
    seen[s.signal_id] = s.value;
  }

  const signalMap = {};
  for (const [relId, seen] of latestByRel.entries()) {
    const relIdx = relIndexById.get(relId);
    for (const [sid, val] of Object.entries(seen)) {
      if (!signalMap[sid]) signalMap[sid] = new Map();
      signalMap[sid].set(relIdx, val);
    }
  }

  const signalIds = Object.keys(signalMap);
  const pairs = [];
  for (let i = 0; i < signalIds.length; i++) {
    const a = signalIds[i];
    const aMap = signalMap[a];
    if (aMap.size < 3) continue;
    for (let j = i + 1; j < signalIds.length; j++) {
      const b = signalIds[j];
      const bMap = signalMap[b];
      if (bMap.size < 3) continue;
      const xs = [];
      const ys = [];
      for (const [k, aVal] of aMap.entries()) {
        if (bMap.has(k)) {
          xs.push(aVal);
          ys.push(bMap.get(k));
        }
      }
      if (xs.length < 3) continue;
      const r = pearson(xs, ys);
      if (r !== null) pairs.push({ a, b, r, n: xs.length });
    }
  }

  const now = nowIso();
  if (pairs.length === 0) return { computed: 0, release_window: certReleases.length };

  // Single multi-row upsert instead of P sequential round-trips.
  const placeholders = [];
  const params = [];
  let p = 1;
  for (const pair of pairs) {
    placeholders.push(`($${p}, $${p + 1}, $${p + 2}, $${p + 3}, $${p + 4}, $${p + 5})`);
    params.push(workspaceId, pair.a, pair.b, Math.round(pair.r * 1000) / 1000, pair.n, now);
    p += 6;
  }
  await transaction(async (tx) => {
    await tx.run(
      `INSERT INTO signal_correlations (workspace_id, signal_a, signal_b, correlation, sample_count, computed_at)
       VALUES ${placeholders.join(", ")}
       ON CONFLICT(workspace_id, signal_a, signal_b) DO UPDATE SET
         correlation  = excluded.correlation,
         sample_count = excluded.sample_count,
         computed_at  = excluded.computed_at`,
      params
    );
  });

  return { computed: pairs.length, release_window: certReleases.length };
}

async function getCorrelations(workspaceId, minAbs = 0.3) {
  return queryAll(
    `
    SELECT signal_a, signal_b, correlation, sample_count, computed_at
    FROM signal_correlations
    WHERE workspace_id = $1 AND ABS(correlation) >= $2
    ORDER BY ABS(correlation) DESC
  `,
    [workspaceId, minAbs]
  );
}

async function classifyFailureModes(releaseId, workspaceId, failedSignalIds) {
  const failed = new Set((failedSignalIds || []).map(String));
  const now = nowIso();
  const classifications = [];

  for (const rule of FAILURE_MODE_RULES) {
    const matchedSignals = rule.signals.filter((s) => failed.has(s));
    if (matchedSignals.length < rule.minMatch) continue;

    const rawConf = matchedSignals.length / rule.signals.length;
    const confidence = rule.hard ? Math.min(1, rawConf + 0.3) : rawConf;

    classifications.push({
      failure_mode: rule.id,
      label: rule.label,
      description: rule.description,
      confidence: Math.round(confidence * 100) / 100,
      matched_signals: matchedSignals,
      hard: !!rule.hard
    });
  }

  if (classifications.length === 0) return [];

  const placeholders = [];
  const params = [];
  let p = 1;
  for (const c of classifications) {
    placeholders.push(`($${p}, $${p + 1}, $${p + 2}, $${p + 3}, $${p + 4}, $${p + 5})`);
    params.push(releaseId, workspaceId, c.failure_mode, c.confidence, JSON.stringify(c.matched_signals), now);
    p += 6;
  }
  await transaction(async (tx) => {
    await tx.run(
      `INSERT INTO failure_mode_classifications
         (release_id, workspace_id, failure_mode, confidence, signals_json, computed_at)
       VALUES ${placeholders.join(", ")}
       ON CONFLICT(release_id, failure_mode) DO UPDATE SET
         confidence   = excluded.confidence,
         signals_json = excluded.signals_json,
         computed_at  = excluded.computed_at`,
      params
    );
  });

  return classifications.sort((a, b) => b.confidence - a.confidence);
}

async function getFailureModeTrends(workspaceId, _limit = 30) {
  const rows = await queryAll(
    `
    SELECT f.failure_mode, COUNT(*) as count, MAX(f.computed_at) as last_seen
    FROM failure_mode_classifications f
    WHERE f.workspace_id = $1
    GROUP BY f.failure_mode
    ORDER BY count DESC
  `,
    [workspaceId]
  );

  return rows.map((r) => ({
    failure_mode: r.failure_mode,
    label: FAILURE_MODE_RULES.find((x) => x.id === r.failure_mode)?.label || r.failure_mode,
    description: FAILURE_MODE_RULES.find((x) => x.id === r.failure_mode)?.description || "",
    count: r.count,
    last_seen: r.last_seen
  }));
}

module.exports = {
  computeAndPersistCorrelations,
  getCorrelations,
  classifyFailureModes,
  getFailureModeTrends,
  FAILURE_MODE_RULES
};

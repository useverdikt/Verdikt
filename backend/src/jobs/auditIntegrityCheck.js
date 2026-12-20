"use strict";

const { verifyAuditIntegrity } = require("../services/auditIntegrity");
const {
  HISTORICAL_AUDIT_FORK_BASELINE,
  classifyForksAgainstBaseline
} = require("../lib/auditForkBaseline");
const opsAlert = require("../lib/opsAlert");
const { log } = require("../lib/observability");

function evaluateAuditMonitoring(
  result,
  { workspaceId = null, baseline = HISTORICAL_AUDIT_FORK_BASELINE } = {}
) {
  const { known_forks, unexpected_forks } = classifyForksAgainstBaseline(result?.forks, {
    workspaceId,
    baseline
  });
  const issueCount =
    (result?.tampered?.length || 0) +
    (result?.broken_chain?.length || 0) +
    (result?.missing_hash?.length || 0) +
    (result?.duplicate_hashes?.length || 0) +
    unexpected_forks.length;
  const hashesValid =
    result?.hashes_valid !== undefined ? result.hashes_valid === true : result?.valid === true;
  const dagValid =
    result?.dag_valid !== undefined ? result.dag_valid === true : result?.valid === true;
  const monitoring_ok =
    result?.valid === true && hashesValid && dagValid && unexpected_forks.length === 0 && issueCount === 0;
  return {
    monitoring_ok,
    issueCount,
    known_forks,
    unexpected_forks
  };
}

function integrityIssueCount(result, opts = {}) {
  return evaluateAuditMonitoring(result, opts).issueCount;
}

function sampleIssueIds(result, unexpectedForks = [], limit = 8) {
  const rows = [
    ...(result?.tampered || []),
    ...(result?.broken_chain || []),
    ...(result?.missing_hash || []),
    ...(result?.duplicate_hashes || []),
    ...unexpectedForks.map((f) => ({ id: f.continuation_child_id || f.parent_id }))
  ];
  return rows.slice(0, limit).map((r) => r.id);
}

async function reportAuditIntegrity(
  result,
  { notify = true, workspaceId = null, baseline = HISTORICAL_AUDIT_FORK_BASELINE } = {}
) {
  const evaluation = evaluateAuditMonitoring(result, { workspaceId, baseline });
  const enriched = {
    ...result,
    known_forks: evaluation.known_forks,
    unexpected_forks: evaluation.unexpected_forks,
    monitoring_ok: evaluation.monitoring_ok
  };

  if (evaluation.monitoring_ok) {
    log("info", "audit_integrity_ok", {
      workspaceId: workspaceId || "all",
      total: result.total,
      ok: result.ok,
      hashesValid: result.hashes_valid !== false,
      dagValid: result.dag_valid !== false,
      linearChain: result.linear_chain !== false,
      knownForkCount: evaluation.known_forks.length,
      unexpectedForkCount: 0,
      offCanonicalPathCount: result.off_canonical_path_ids?.length || 0
    });
    return enriched;
  }

  const fields = {
    workspaceId: workspaceId || "all",
    total: result?.total || 0,
    issueCount: evaluation.issueCount,
    hashesValid: result?.hashes_valid === true,
    dagValid: result?.dag_valid === true,
    linearChain: result?.linear_chain === true,
    tamperedCount: result?.tampered?.length || 0,
    brokenChainCount: result?.broken_chain?.length || 0,
    missingHashCount: result?.missing_hash?.length || 0,
    duplicateHashCount: result?.duplicate_hashes?.length || 0,
    knownForkCount: evaluation.known_forks.length,
    unexpectedForkCount: evaluation.unexpected_forks.length,
    sampleIds: sampleIssueIds(result, evaluation.unexpected_forks)
  };
  if (notify) {
    await opsAlert.notifyOps({
      event: "audit_integrity_failed",
      subject: "Verdikt: audit chain integrity FAILED",
      text: [
        "verifyAuditIntegrity reported an integrity failure or unexpected audit fork.",
        `Workspace: ${workspaceId || "all"}`,
        `Total rows: ${fields.total}`,
        `Hashes valid: ${fields.hashesValid}`,
        `DAG valid: ${fields.dagValid}`,
        `Linear chain: ${fields.linearChain}`,
        `Tampered: ${fields.tamperedCount}`,
        `Broken pointers: ${fields.brokenChainCount}`,
        `Duplicate hashes: ${fields.duplicateHashCount}`,
        `Missing hash: ${fields.missingHashCount}`,
        `Known historical forks: ${fields.knownForkCount}`,
        `Unexpected forks: ${fields.unexpectedForkCount}`,
        `Sample ids: ${fields.sampleIds.join(", ") || "none"}`
      ].join("\n"),
      fields
    });
  } else {
    log("error", "audit_integrity_failed", fields);
  }
  return enriched;
}

async function runAuditIntegrityCheck({
  workspaceId = null,
  notify = true,
  baseline = HISTORICAL_AUDIT_FORK_BASELINE
} = {}) {
  const result = await verifyAuditIntegrity(workspaceId);
  return reportAuditIntegrity(result, { notify, workspaceId, baseline });
}

function startAuditIntegrityCheckJob() {
  if (process.env.NODE_ENV === "test" && process.env.AUDIT_INTEGRITY_CHECK_MS == null) return null;
  const intervalMs = Number(process.env.AUDIT_INTEGRITY_CHECK_MS ?? 24 * 60 * 60 * 1000);
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return null;
  const initialDelayMs = Math.max(5_000, Number(process.env.AUDIT_INTEGRITY_CHECK_INITIAL_DELAY_MS || 60_000));
  const run = () => {
    void runAuditIntegrityCheck().catch((err) => {
      log("error", "audit_integrity_check_unhandled", { error: String(err?.message || err).slice(0, 500) });
    });
  };
  const timeout = setTimeout(run, initialDelayMs);
  const interval = setInterval(run, intervalMs);
  if (typeof timeout.unref === "function") timeout.unref();
  if (typeof interval.unref === "function") interval.unref();
  return { timeout, interval };
}

function stopAuditIntegrityCheckJob(handle) {
  if (!handle) return;
  if (handle.timeout) clearTimeout(handle.timeout);
  if (handle.interval) clearInterval(handle.interval);
}

module.exports = {
  HISTORICAL_AUDIT_FORK_BASELINE,
  classifyForksAgainstBaseline,
  evaluateAuditMonitoring,
  integrityIssueCount,
  reportAuditIntegrity,
  runAuditIntegrityCheck,
  startAuditIntegrityCheckJob,
  stopAuditIntegrityCheckJob
};

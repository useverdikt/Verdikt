"use strict";

const { writeGateAuditIfNeeded } = require("./gateAudit");
const { computeReleaseTrajectory } = require("./gateTrajectory");
const { getMissingRequiredSignals } = require("./verdictEngine");
const { computeGateAction, computeCollectionAgeMs } = require("./releaseIdentity");
const { getWorkspacePolicy } = require("./workspaceConfig");
const { computeGateAllowance, resolveGateMode } = require("./gateAllowance");
const { isProdEnvironment } = require("../lib/releaseStatus");
const { getReleaseIntelligence, computeVerdict } = require("./domain");
const { buildGateBlockers } = require("./gateBlockers");
const { buildGateRemediation } = require("./gateRemediation");
const { buildGateCertification } = require("./gateCertification");
const { buildGateCalibrationContext } = require("./gateCalibrationContext");
const { getWorkspaceRemediationDebt } = require("./remediationDebt");
const { getWorkspaceIncidentCorroboration } = require("./incidentContext");
const { isEmergencyReleaseType } = require("../lib/emergencyReleaseType");
const { log, inc } = require("../lib/observability");
const {
  resolveGateEvidence,
  isCertifiedSnapshotMissing,
  attachSnapshotMeta
} = require("./gateContext");
const { queryAll } = require("../database");
const {
  parseReleaseAuthorProvenance,
  summarizeReleaseProvenance,
  normalizeEvidenceIndependenceMode,
  evaluateEvidenceIndependencePolicy
} = require("../lib/provenance");

async function resolveGateFailedSignals({
  intelligence,
  release,
  latest,
  thresholdMap,
  evidenceSource,
  computeVerdictFn = computeVerdict
}) {
  const persisted = intelligence?.verdict?.threshold_failed_signals;
  if (evidenceSource === "snapshot" && Array.isArray(persisted)) {
    inc("gate_failed_signals_snapshot_hit");
    return persisted;
  }

  if (release.status === "UNCERTIFIED" || release.status === "CERTIFIED_WITH_OVERRIDE") {
    // Live UNCERTIFIED evidence may reflect threshold edits made after the
    // verdict. Snapshot releases without the field are legacy records.
    inc(
      evidenceSource === "snapshot"
        ? "gate_failed_signals_legacy_fallback"
        : "gate_failed_signals_live_recalculation"
    );
    const verdict = await computeVerdictFn(
      release.workspace_id,
      release.id,
      latest,
      release,
      thresholdMap
    );
    return Array.isArray(verdict?.failed_signals) ? verdict.failed_signals : [];
  }

  return [];
}

/**
 * Build the standard release gate payload (used by release_id and commit_sha routes).
 */
async function buildReleaseGateResponse(release, { mode: modeOverride, auth, skipAudit = false } = {}) {
  const releaseId = release.id;
  const allowStatuses = new Set(["CERTIFIED", "CERTIFIED_WITH_OVERRIDE"]);
  const allowed = allowStatuses.has(release.status);
  const reasonByStatus = {
    COLLECTING: "release still collecting required signals",
    UNCERTIFIED: "release is uncertified",
    CERTIFIED: "release certified",
    CERTIFIED_WITH_OVERRIDE: "release certified with override",
    CERTIFICATION_REVOKED: "certification was revoked; merge is blocked"
  };
  const reason = reasonByStatus[release.status] || `release status is ${release.status}`;

  const isEmergencyRelease = isEmergencyReleaseType(release.release_type);

  const [policy, intelligence, trajectoryInfo, remediationDebt, evidence, incidentCorroboration, calibration] =
    await Promise.all([
      getWorkspacePolicy(release.workspace_id),
      getReleaseIntelligence(releaseId),
      computeReleaseTrajectory({
        workspaceId: release.workspace_id,
        releaseId,
        releaseRow: release
      }),
      getWorkspaceRemediationDebt(release.workspace_id),
      resolveGateEvidence(release),
      isEmergencyRelease ? getWorkspaceIncidentCorroboration(release.workspace_id) : null,
      buildGateCalibrationContext(release.workspace_id).catch((err) => {
        log("error", "gate_calibration_failed", {
          workspaceId: release.workspace_id,
          error: String(err?.message || err).slice(0, 200)
        });
        return null;
      })
    ]);

  const { thresholdMap, latest, snapshot, source: evidenceSource, riskProfileSummary } = evidence;
  // Live maps are still returned when a cert snapshot is missing so blockers /
  // remediation stay useful while merge is blocked with recover_certification.
  const snapshotMissing = isCertifiedSnapshotMissing(release, evidence);

  const mode = resolveGateMode(modeOverride, policy);
  const independenceMode = normalizeEvidenceIndependenceMode(policy?.evidence_independence_mode);

  const [failedSignals, missingRequiredSignals, liveProvenanceRows] = await Promise.all([
    resolveGateFailedSignals({
      intelligence,
      release,
      latest,
      thresholdMap,
      evidenceSource
    }),
    getMissingRequiredSignals(
      release.workspace_id,
      releaseId,
      latest,
      release,
      thresholdMap
    ),
    snapshot?.provenance_snapshot
      ? Promise.resolve(null)
      : queryAll(
          "SELECT id, signal_id, value, source, provenance_json, created_at FROM signals WHERE release_id = $1 ORDER BY id ASC",
          [releaseId]
        )
  ]);
  const fullProvenance =
    snapshot?.provenance_snapshot ||
    summarizeReleaseProvenance(parseReleaseAuthorProvenance(release), liveProvenanceRows || []);
  const evidenceIndependence = evaluateEvidenceIndependencePolicy(independenceMode, fullProvenance);
  const gateProvenanceSummary = {
    author_type: fullProvenance.author.author_type,
    agent_name: fullProvenance.author.agent_name || null,
    independence_status: fullProvenance.summary.independence_status,
    independent_signals: fullProvenance.summary.independent_signals,
    verified_external_signals: fullProvenance.summary.verified_external_signals,
    self_reported_signals: fullProvenance.summary.self_reported_signals,
    total_signals: fullProvenance.summary.total_signals,
    policy_mode: evidenceIndependence.mode,
    policy_satisfied: !evidenceIndependence.blocked,
    violating_signal_ids: evidenceIndependence.violating_signal_ids
  };

  // Remediation debt: after an emergency merge without certification, the
  // workspace must clear the debt with a clean CERTIFIED release before
  // non-emergency merges can proceed via override or bypass. Emergency
  // releases (e.g. incident_hotfix) are exempt so teams can keep fighting a
  // live incident without being blocked by the circuit breaker. Strict mode
  // normally requires CERTIFIED without override; emergency hotfixes with
  // corroborated incident context may still merge on override.
  const { gateAllowed, strictBlocked, blockedByRemediationDebt, blockedByEvidenceIndependence } =
    computeGateAllowance({
      status: release.status,
      mode,
      isEmergencyRelease,
      incidentCorroborated: !!incidentCorroboration?.eligible,
      remediationDebtActive: !!remediationDebt.active,
      snapshotMissing,
      evidenceIndependenceBlocked: evidenceIndependence.blocked
    });
  let gateReason = strictBlocked ? "strict mode requires CERTIFIED without override" : reason;
  if (blockedByRemediationDebt) gateReason = remediationDebt.message;
  if (blockedByEvidenceIndependence) gateReason = evidenceIndependence.reason;

  if (snapshotMissing) {
    gateReason = "certification snapshot is missing; gate blocked until evidence is frozen";
    log("warn", "gate_snapshot_missing", {
      releaseId,
      workspaceId: release.workspace_id,
      status: release.status
    });
  }

  const blockingSignals = failedSignals.map((f) => f.signal_id).filter(Boolean);
  const collectionAgeMs = computeCollectionAgeMs(release);
  const prodLocked = release.status === "UNCERTIFIED" && isProdEnvironment(release.environment);
  const action = computeGateAction({
    status: release.status,
    gateAllowed,
    blockingSignals,
    missingRequiredSignals,
    collectionAgeMs,
    blockedByRemediationDebt,
    snapshotMissing,
    strictBlocked,
    prodLocked,
    blockedByEvidenceIndependence
  });
  const actionKey = String(action || "unknown").toLowerCase();
  inc(`gate_action_${actionKey}`);
  // Collecting is high-volume during CI grace polls — counter only; log other actions.
  if (actionKey !== "collecting") {
    log("info", "gate_action", {
      action: actionKey,
      releaseId,
      workspaceId: release.workspace_id,
      status: release.status,
      mode,
      allowed: gateAllowed,
      commitSha: release.commit_sha || null
    });
  }

  const { blockers, next_step: nextStep } = buildGateBlockers({
    status: release.status,
    mode,
    gateAllowed,
    gateReason,
    blockingSignals,
    missingRequiredSignals,
    failedSignals,
    remediationDebt,
    isEmergencyRelease,
    prodLocked: prodLocked && !blockedByRemediationDebt,
    evidenceIndependence,
    riskElevatedSignals: riskProfileSummary?.elevated_signals || []
  });

  const remediation =
    !gateAllowed || release.status === "COLLECTING"
      ? attachSnapshotMeta(
          await buildGateRemediation({
            release,
            intelligence,
            failedSignals,
            thresholdMap,
            latest,
            missingRequiredSignals
          }),
          snapshot
        )
      : null;

  const certification = gateAllowed
    ? attachSnapshotMeta(
        await buildGateCertification({
          release,
          intelligence,
          thresholdMap,
          latest,
          missingRequiredSignals
        }),
        snapshot
      )
    : null;

  if (!skipAudit) {
    await writeGateAuditIfNeeded({
      workspaceId: release.workspace_id,
      releaseId,
      actorType: auth?.authType === "api_key" ? "AGENT" : "SYSTEM",
      actorName: auth?.authType === "api_key" ? auth.apiKeyName || "agent_runtime" : "ci_pipeline",
      details: {
        mode,
        allowed: gateAllowed,
        status: release.status,
        reason: gateReason,
        trajectory: trajectoryInfo.trajectory,
        action,
        commit_sha: release.commit_sha || null
      }
    });
  }

  // Lazy require avoids a load-time cycle with releaseBrief.js.
  const { decorateGateWithHandoff } = require("./releaseBrief");
  return decorateGateWithHandoff({
    release_id: releaseId,
    workspace_id: release.workspace_id,
    commit_sha: release.commit_sha || null,
    pr_number: release.pr_number ?? null,
    release_type: release.release_type || null,
    status: release.status,
    mode,
    certified: allowed,
    can_merge: gateAllowed,
    action,
    emergency_release: isEmergencyRelease,
    remediation_debt_exempt: isEmergencyRelease && remediationDebt.active,
    incident_corroborated: incidentCorroboration?.eligible ?? null,
    blocking_signals: blockingSignals,
    missing_required_signals: missingRequiredSignals,
    blockers,
    next_step: nextStep,
    remediation,
    certification,
    calibration,
    remediation_debt: remediationDebt,
    snapshot_pending: snapshotMissing,
    provenance: gateProvenanceSummary,
    risk_profile: riskProfileSummary || null,
    gate: {
      allowed: gateAllowed,
      reason: gateReason,
      exit_code: gateAllowed ? 0 : 1,
      trajectory: trajectoryInfo.trajectory,
      degrading_signals: trajectoryInfo.degrading_signals,
      improving_signals: trajectoryInfo.improving_signals,
      trend_note: trajectoryInfo.trend_note
    }
  });
}

module.exports = { buildReleaseGateResponse, resolveGateFailedSignals };

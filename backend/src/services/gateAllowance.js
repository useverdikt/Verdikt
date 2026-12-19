"use strict";

const { queryAll } = require("../database");
const { getWorkspacePolicy } = require("./workspaceConfig");
const { getWorkspaceRemediationDebt } = require("./remediationDebt");
const { getWorkspaceIncidentCorroboration } = require("./incidentContext");
const { getCertificationSnapshot } = require("./certificationSnapshots");
const { isEmergencyReleaseType } = require("../lib/emergencyReleaseType");
const {
  normalizeEvidenceIndependenceMode,
  evaluateEvidenceIndependencePolicy,
  parseReleaseAuthorProvenance,
  summarizeReleaseProvenance
} = require("../lib/provenance");

function resolveGateMode(modeOverride, policy) {
  if (modeOverride === "strict" || modeOverride === "default") return modeOverride;
  return policy?.gate_mode === "strict" ? "strict" : "default";
}

/**
 * Whether the gate allows merge, from status and workspace policy. Shared by
 * the gate response and merge promotion so "shipped without certification"
 * means the same thing as a blocked gate.
 */
function computeGateAllowance({
  status,
  mode,
  isEmergencyRelease = false,
  incidentCorroborated = false,
  remediationDebtActive = false,
  snapshotMissing = false,
  evidenceIndependenceBlocked = false
}) {
  const certLike = status === "CERTIFIED" || status === "CERTIFIED_WITH_OVERRIDE";
  const strictBlocked =
    mode === "strict" &&
    status === "CERTIFIED_WITH_OVERRIDE" &&
    !(isEmergencyRelease && incidentCorroborated);
  const blockedByRemediationDebt = remediationDebtActive && !isEmergencyRelease && status !== "CERTIFIED";
  const blockedByEvidenceIndependence = status === "CERTIFIED" && !!evidenceIndependenceBlocked;
  const gateAllowed =
    certLike &&
    !strictBlocked &&
    !blockedByRemediationDebt &&
    !snapshotMissing &&
    !blockedByEvidenceIndependence;
  return {
    gateAllowed,
    strictBlocked,
    blockedByRemediationDebt,
    blockedByEvidenceIndependence
  };
}

/**
 * Policy view of the gate at merge time. The certification snapshot is left
 * out: a snapshot still being frozen is a transient evidence gap, not a merge
 * against policy, and must not open remediation debt.
 */
async function loadMergePolicyAllowance(release) {
  const isEmergencyRelease = isEmergencyReleaseType(release.release_type);
  const [policy, remediationDebt, incident] = await Promise.all([
    getWorkspacePolicy(release.workspace_id),
    getWorkspaceRemediationDebt(release.workspace_id),
    isEmergencyRelease ? getWorkspaceIncidentCorroboration(release.workspace_id) : null
  ]);
  const mode = resolveGateMode(null, policy);
  const independenceMode = normalizeEvidenceIndependenceMode(policy?.evidence_independence_mode);
  let evidenceIndependenceBlocked = false;
  if (independenceMode !== "off" && release.status === "CERTIFIED") {
    const snapshot = await getCertificationSnapshot(release.id).catch(() => null);
    let fullProvenance = snapshot?.provenance_snapshot || null;
    if (!fullProvenance) {
      const rows = await queryAll(
        "SELECT id, signal_id, value, source, provenance_json, created_at FROM signals WHERE release_id = $1 ORDER BY id ASC",
        [release.id]
      );
      fullProvenance = summarizeReleaseProvenance(parseReleaseAuthorProvenance(release), rows || []);
    }
    evidenceIndependenceBlocked = evaluateEvidenceIndependencePolicy(independenceMode, fullProvenance).blocked;
  }
  return {
    mode,
    ...computeGateAllowance({
      status: release.status,
      mode,
      isEmergencyRelease,
      incidentCorroborated: !!incident?.eligible,
      remediationDebtActive: !!remediationDebt?.active,
      evidenceIndependenceBlocked
    })
  };
}

module.exports = { resolveGateMode, computeGateAllowance, loadMergePolicyAllowance };

"use strict";

/**
 * Machine-readable blockers for gate / MCP responses so agents and humans
 * know exactly why a release is blocked and what to do next.
 */
function buildGateBlockers({
  status,
  mode,
  gateAllowed,
  gateReason,
  blockingSignals = [],
  missingRequiredSignals = [],
  failedSignals = [],
  remediationDebt = null,
  isEmergencyRelease = false,
  prodLocked = false,
  evidenceIndependence = null,
  riskElevatedSignals = []
}) {
  if (gateAllowed) {
    return {
      blockers: [],
      next_step: "Merge or deploy — gate passed for the current mode."
    };
  }

  const blockers = [];
  const seen = new Set();

  const push = (blocker) => {
    const key = `${blocker.type}:${blocker.signal_id || blocker.code || blocker.message || ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    blockers.push(blocker);
  };

  if (status === "COLLECTING") {
    push({
      type: "collecting",
      code: "release_collecting",
      message: gateReason || "Release is still collecting required signals.",
      next_step:
        "Apply verdikt:rc on the PR (or create_release with commit_sha), connect signal sources in Settings, ensure eval runs are tagged with the PR head SHA, then check gate again."
    });
  }

  if (status === "CERTIFICATION_REVOKED") {
    push({
      type: "revoked",
      code: "certification_revoked",
      message: gateReason || "Certification was revoked. Merge is blocked.",
      next_step: "Do not merge. Push a new commit to open a new release if the change should be recertified."
    });
  }

  if (prodLocked) {
    push({
      type: "prod_locked",
      code: "prod_uncertified_locked",
      message: "Release is UNCERTIFIED and live in production; new signals cannot change the verdict.",
      next_step:
        "Escalate for a human retroactive override, or push a fix as a new commit and certify that release."
    });
  }

  const riskElevatedSet = new Set(Array.isArray(riskElevatedSignals) ? riskElevatedSignals : []);
  for (const signalId of missingRequiredSignals || []) {
    if (!signalId) continue;
    const isRiskElevated = riskElevatedSet.has(signalId);
    push({
      type: "missing_signal",
      signal_id: signalId,
      ...(isRiskElevated ? { risk_elevated: true } : {}),
      message: isRiskElevated
        ? `Required signal "${signalId}" (elevated by workspace risk-adaptive policy) has no value yet.`
        : `Required signal "${signalId}" has no value yet.`,
      next_step: prodLocked
        ? "Signal ingest is closed for this production release; escalate or certify a new commit."
        : "Connect the integration for this signal in Settings → Signal sources, verify SHA tagging on the PR head commit, or POST the signal via API/MCP post_signals."
    });
  }

  for (const failure of failedSignals || []) {
    const signalId = failure?.signal_id;
    if (!signalId) continue;
    const rule = failure.rule ? String(failure.rule) : null;
    push({
      type: "threshold_failed",
      signal_id: signalId,
      value: failure.value ?? null,
      rule,
      failure_kind: failure.failure_kind || null,
      message: rule
        ? `Signal "${signalId}" failed gate (${rule}).`
        : `Signal "${signalId}" failed quality gate.`,
      next_step:
        "Fix the underlying eval/monitoring issue, re-run CI or integration pull, then check gate again. Adjust thresholds in Settings → Thresholds only if the bar should change."
    });
  }

  if (
    remediationDebt?.active &&
    !isEmergencyRelease &&
    status !== "CERTIFIED" &&
    !gateAllowed
  ) {
    const version = remediationDebt.source_version || "prior release";
    push({
      type: "remediation_debt",
      code: "remediation_debt_active",
      source_release_id: remediationDebt.source_release_id || null,
      source_version: remediationDebt.source_version || null,
      since: remediationDebt.since || null,
      lookback_days: remediationDebt.lookback_days ?? null,
      message: `Remediation debt active from emergency merge without certification (${version}). Non-emergency merges are blocked until a clean CERTIFIED prod release clears the debt.`,
      next_step:
        "Ship the next non-emergency release as CERTIFIED to prod (no override/bypass). Emergency (incident_hotfix) releases remain allowed during active incident context."
    });
  }

  if (
    mode === "strict" &&
    status === "CERTIFIED_WITH_OVERRIDE" &&
    !gateAllowed
  ) {
    push({
      type: "strict_mode",
      code: "override_not_allowed_in_strict",
      message: "Strict gate mode requires CERTIFIED without override.",
      next_step:
        "Push a new commit that certifies without override, use incident_hotfix with corroborated incident context, or switch to default gate mode in Settings → Governance."
    });
  }

  if (evidenceIndependence?.blocked && !gateAllowed) {
    const violating = Array.isArray(evidenceIndependence.violating_signal_ids)
      ? evidenceIndependence.violating_signal_ids
      : [];
    const violatingNote = violating.length ? ` (${violating.join(", ")})` : "";
    const isExternalOnly = evidenceIndependence.mode === "require_external_source";
    push({
      type: "evidence_independence",
      code: evidenceIndependence.code || "self_reported_evidence_blocked",
      policy_mode: evidenceIndependence.mode,
      violating_signal_ids: violating,
      message: `${evidenceIndependence.reason || "Evidence independence policy not satisfied."}${violatingNote}`,
      next_step: isExternalOnly
        ? status === "CERTIFIED"
          ? "Push a new commit and let connected integration pulls or HMAC-signed CI/eval webhooks supply all required signals (direct agent/manual pushes are blocked by workspace policy)."
          : "Submit required signals via connected integration pulls or HMAC-signed CI/eval webhooks (direct agent/manual pushes cannot satisfy workspace policy)."
        : status === "CERTIFIED"
          ? "Push a new commit verified by an independent source (integration pull, HMAC-signed CI/eval webhook, or separate verifier identity) instead of self-reported or simulator signals."
          : "Have an independent verifier (integration pull, HMAC-signed CI/eval webhook, or separate verifier identity) submit signals instead of self-reported or simulator signals."
    });
  }

  if (
    status === "UNCERTIFIED" &&
    blockers.length === 0 &&
    (blockingSignals.length > 0 || gateReason)
  ) {
    push({
      type: "uncertified",
      code: "release_uncertified",
      message: gateReason || "Release is uncertified.",
      next_step:
        "Review failed signals, fix root cause or escalate to a human approver, then re-check gate."
    });
  }

  const nextStep =
    blockers.find((b) => b.next_step)?.next_step ||
    gateReason ||
    "Fix blocking issues and check gate again.";

  return { blockers, next_step: nextStep };
}

module.exports = { buildGateBlockers };

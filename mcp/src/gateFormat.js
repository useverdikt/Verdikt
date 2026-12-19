function normalizedCommitSha(value) {
  return String(value || "").trim().toLowerCase();
}

/** Fail closed when a gate response belongs to a different commit. */
export function assertGateCommitSha(out, requestedCommitSha) {
  const requested = normalizedCommitSha(requestedCommitSha);
  const returned = normalizedCommitSha(out?.commit_sha);
  const matches =
    requested.length >= 7 &&
    returned.length >= 7 &&
    (requested === returned || requested.startsWith(returned) || returned.startsWith(requested));
  if (!matches) {
    const error = new Error(
      `gate_commit_sha_mismatch: requested=${requested || "missing"} returned=${returned || "missing"}`
    );
    error.code = "gate_commit_sha_mismatch";
    throw error;
  }
  return out;
}

/** Normalize gate API response with agent-facing guidance (read action, not exit_code alone). */
export function formatGateForAgent(out) {
  const action = out?.action || "unknown";
  const blockerTypes = new Set((out?.blockers || []).map((b) => b?.type));
  const guidance = {
    merge: "Merge/deploy allowed. GHA exit_code 0 is sufficient for branch protection.",
    collecting:
      "Signals still arriving. Poll check_gate again — do not treat as failure during the collection grace window.",
    self_heal:
      "Do not merge. Read remediation (summary, failures, suggested_actions) for workspace-specific context, fix root cause, re-post signals if needed, then check_gate again.",
    recover_certification: out?.snapshot_pending
      ? "Do not merge. Certification snapshot is missing — wait for snapshot backfill/retry; gate stays blocked until evidence is frozen."
      : blockerTypes.has("evidence_independence") && !blockerTypes.has("remediation_debt")
        ? "Do not merge. Workspace evidence independence policy rejected self-reported or non-external signals — push a new commit verified by an independent external source (integration pull or signed CI/eval webhook)."
        : blockerTypes.has("strict_mode") && !blockerTypes.has("remediation_debt")
          ? "Do not merge. Strict gate mode requires CERTIFIED without override — push a new commit that certifies cleanly, or use incident_hotfix during corroborated incident context."
          : "Do not merge. Remediation debt is active — ship a clean CERTIFIED prod release (no override/bypass) to clear the circuit breaker, or use incident_hotfix during corroborated incident context.",
    escalate: blockerTypes.has("prod_locked")
      ? "Do not merge. This production release is locked as UNCERTIFIED and signals cannot change it — call escalate for a human retroactive override, or certify a new commit."
      : "Do not merge. Call escalate tool; wait for human override in Escalations inbox.",
    revoked: "Do not merge. A human revoked this certification. Push a new commit to open a new release if the change should be recertified."
  };
  const brief = out?.governance_brief || null;
  const hubLinks = out?.hub_links || brief?.hub_links || null;
  const blocked = action !== "merge" && action !== "unknown";
  return {
    ...out,
    remediation: out?.remediation || null,
    certification: out?.certification || null,
    calibration: out?.calibration || null,
    hub_links: hubLinks,
    governance_brief: brief,
    agent_guidance: {
      read_field: "action",
      action,
      remediation: out?.remediation || null,
      certification: out?.certification || null,
      calibration: out?.calibration || null,
      blockers: out?.blockers || [],
      next_step: out?.next_step || guidance[action] || "Call check_gate again after signals update.",
      do_not_use_exit_code_alone:
        "exit_code is 1 for every blocked state, so it cannot tell collecting (wait) from escalate or recover_certification (act). Read action.",
      next_step_legacy: guidance[action] || "Call check_gate again after signals update.",
      gha_note:
        "GitHub Actions should poll action: wait on collecting/self_heal, exit 0 on merge, exit 1 on escalate, recover_certification, revoked, or timeout. gate.exit_code alone is not enough during COLLECTING.",
      governance_brief: brief,
      hub_links: hubLinks,
      suggested_verb: brief?.suggested_verb || null,
      when_blocked: blocked
        ? brief
          ? "Read governance_brief (suggested_verb, top_blockers, regression_story, hub_links.release). Call release_brief only if you need the full remediation payload or a RELEASE_BRIEF_READ audit."
          : "Call release_brief once — do not poll check_gate alone without reading that context."
        : null
    },
    recommended_next: out?.next_step || guidance[action] || null
  };
}

/** Agent-facing wrapper for release-brief API (deterministic governance context). */
export function formatReleaseBriefForAgent(brief) {
  const gateAction = brief?.gate_action || "unknown";
  const suggestedVerb = brief?.suggested_verb || "poll";
  return {
    ...brief,
    agent_guidance: {
      read_fields: ["gate_action", "suggested_verb", "top_blockers", "regression_story", "next_step"],
      gate_action: gateAction,
      suggested_verb: suggestedVerb,
      suggested_next_tool: brief?.suggested_next_tool || null,
      top_blockers: brief?.top_blockers || [],
      regression_story: brief?.regression_story || null,
      remediation_debt: brief?.remediation_debt || null,
      hub_links: brief?.hub_links || null,
      next_step: brief?.next_step || brief?.agent_note || null,
      when_to_use:
        "Call release_brief when check_gate action is not merge — do not poll check_gate alone without reading this context.",
      ci_note:
        suggestedVerb === "poll"
          ? "Poll check_gate in CI while collecting; use release_brief for narrative context when debugging blocks."
          : suggestedVerb === "escalate"
            ? "Do not merge. Call escalate after reviewing top_blockers."
            : "Merge allowed when gate_action is merge."
    }
  };
}

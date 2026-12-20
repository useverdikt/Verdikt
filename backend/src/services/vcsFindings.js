"use strict";

/**
 * Pure VCS finding classification for post-deploy monitor (integrity-first).
 *
 * Heuristic matches (message regex / labels only) are recorded on the window
 * and never scored. Confirmed matches require corroborating release identity
 * (commit SHA in the finding text) or a matching release PR relationship
 * (the finding is the release PR, or the text reverts that PR).
 *
 * A bare #<pr_number> reference is not sufficient on its own.
 */

const REVERT_RE = /^revert\b/i;
const HOTFIX_RE = /\b(hotfix|hot-fix|hot fix|bugfix|bug-fix|emergency fix|rollback|patch:|fix!)\b/i;
const INCIDENT_LABELS = new Set(["incident", "p0", "p1", "emergency", "hotfix", "rollback", "sev1", "sev2", "critical"]);
const HOTFIX_LABELS = new Set(["hotfix", "hot-fix", "patch", "bug", "bugfix"]);

function emptyFindings() {
  return {
    revert_commits: [],
    hotfix_commits: [],
    incident_prs_merged: [],
    investigating_prs: []
  };
}

function textContainsCommitSha(text, commitSha) {
  const sha = String(commitSha || "").trim().toLowerCase();
  if (sha.length < 7) return false;
  const hay = String(text || "").toLowerCase();
  if (!hay) return false;
  // Hex tokens must sit on non-hex boundaries so a SHA cannot match as an
  // unrestricted substring of a longer identifier.
  for (const match of hay.matchAll(/(?:^|[^0-9a-f])([0-9a-f]{7,40})(?![0-9a-f])/g)) {
    const token = match[1];
    if (sha.startsWith(token) || token.startsWith(sha)) return true;
  }
  return false;
}

function normalizePrNumber(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function textRevertsReleasePr(text, releasePrNumber) {
  const pr = normalizePrNumber(releasePrNumber);
  if (!pr) return false;
  const re = new RegExp(`\\breverts\\s+(?:[\\w.-]+\\/[\\w.-]+)?#${pr}\\b`, "i");
  return re.test(String(text || ""));
}

function isConfirmedAttribution({ text, findingPrNumber = null, commitSha = null, releasePrNumber = null } = {}) {
  if (textContainsCommitSha(text, commitSha)) return true;
  const releasePr = normalizePrNumber(releasePrNumber);
  if (!releasePr) return false;
  if (normalizePrNumber(findingPrNumber) === releasePr) return true;
  return textRevertsReleasePr(text, releasePr);
}

function matchKindForAttribution(opts) {
  return isConfirmedAttribution(opts) ? "confirmed" : "heuristic";
}

function classifyCommitMessage(msg, sha, commitSha, releasePrNumber = null) {
  const full = String(msg || "");
  const line = full.split("\n")[0].trim();
  if (!line) return null;
  if (commitSha && sha === commitSha) return null;
  let kind = null;
  if (REVERT_RE.test(line)) kind = "revert";
  else if (HOTFIX_RE.test(line)) kind = "hotfix";
  if (!kind) return null;
  return {
    kind,
    sha: String(sha || "").slice(0, 8),
    message: line,
    match_kind: matchKindForAttribution({ text: full, commitSha, releasePrNumber })
  };
}

/**
 * Classify a GitHub/GitLab pull/MR for monitor window attribution.
 * @param {object} pr - { number, title, body, labels, state, created_at, merged_at }
 */
function classifyPullRequest(pr, { sinceMs, untilMs, commitSha = null, releasePrNumber = null } = {}) {
  const createdMs = Date.parse(pr.created_at);
  if (!Number.isFinite(createdMs) || createdMs < sinceMs) return null;

  const labels = (pr.labels || []).map((l) => String(typeof l === "string" ? l : l.name).toLowerCase());
  const isIncidentLabel = labels.some((l) => INCIDENT_LABELS.has(l));
  const isHotfixLabel = labels.some((l) => HOTFIX_LABELS.has(l)) && !isIncidentLabel;
  if (!isIncidentLabel && !isHotfixLabel) return null;

  const mergedMs = pr.merged_at ? Date.parse(pr.merged_at) : null;
  const mergedInWindow =
    mergedMs != null && Number.isFinite(mergedMs) && mergedMs >= sinceMs && mergedMs <= untilMs;
  const isOpen = String(pr.state || "").toLowerCase() === "open";
  const identityText = `${pr.title || ""}\n${pr.body || pr.description || ""}`;
  const match_kind = matchKindForAttribution({
    text: identityText,
    findingPrNumber: pr.number,
    commitSha,
    releasePrNumber
  });

  const base = { number: pr.number, title: pr.title, labels, match_kind };

  if (mergedInWindow) {
    return { bucket: isIncidentLabel ? "incident_prs_merged" : "hotfix_commits", entry: base };
  }
  if (isOpen) {
    return { bucket: "investigating_prs", entry: base };
  }
  return null;
}

function isConfirmedFinding(entry) {
  return entry && entry.match_kind === "confirmed";
}

function findingsToSignals(findings) {
  return {
    vcs_reverts: findings.revert_commits.length,
    vcs_hotfixes: findings.hotfix_commits.length,
    vcs_incident_prs: findings.incident_prs_merged.length,
    vcs_investigating_prs: findings.investigating_prs.length
  };
}

function findingsToScoringSignals(findings) {
  return {
    vcs_reverts: findings.revert_commits.filter(isConfirmedFinding).length,
    vcs_hotfixes: findings.hotfix_commits.filter(isConfirmedFinding).length,
    vcs_incident_prs: findings.incident_prs_merged.filter(isConfirmedFinding).length,
    vcs_investigating_prs: findings.investigating_prs.filter(isConfirmedFinding).length
  };
}

function hasConfirmedFindings(signals) {
  return signals.vcs_reverts > 0 || signals.vcs_hotfixes > 0 || signals.vcs_incident_prs > 0;
}

function deriveInferredOutcome(signals, windowClosed) {
  if (hasConfirmedFindings(signals)) {
    if (signals.vcs_reverts > 0 || signals.vcs_incident_prs > 0 || signals.vcs_hotfixes >= 2) {
      return "INCIDENT";
    }
    return "DEGRADED";
  }
  if (signals.vcs_investigating_prs > 0) return "INVESTIGATING";
  if (windowClosed) return "NO_INCIDENT_FOUND";
  return "UNKNOWN";
}

function buildFindingsSummary(findings, outcome) {
  const parts = [];
  if (findings.revert_commits.length > 0) {
    parts.push(
      `${findings.revert_commits.length} revert commit(s): ${findings.revert_commits.map((c) => `"${c.message.slice(0, 50)}"`).join(", ")}`
    );
  }
  if (findings.hotfix_commits.length > 0) {
    parts.push(
      `${findings.hotfix_commits.length} hotfix on main: ${findings.hotfix_commits.map((c) => `"${c.message.slice(0, 50)}"`).join(", ")}`
    );
  }
  if (findings.incident_prs_merged.length > 0) {
    parts.push(
      `${findings.incident_prs_merged.length} merged incident PR(s): ${findings.incident_prs_merged.map((p) => `"${p.title.slice(0, 50)}"`).join(", ")}`
    );
  }
  if (findings.investigating_prs.length > 0) {
    parts.push(
      `${findings.investigating_prs.length} open labelled PR(s) investigating: ${findings.investigating_prs.map((p) => `"${p.title.slice(0, 50)}"`).join(", ")}`
    );
  }
  if (parts.length === 0) parts.push("No reverts, hotfixes, or incident PRs found in VCS window");
  return `${outcome}: ${parts.join("; ")}`;
}

function shouldIngestSignals(signals, _windowClosed, { previousInvestigating = 0 } = {}) {
  if (hasConfirmedFindings(signals) || signals.vcs_investigating_prs > 0) return true;
  return Number(previousInvestigating) > 0 && Number(signals.vcs_investigating_prs) === 0;
}

module.exports = {
  REVERT_RE,
  HOTFIX_RE,
  INCIDENT_LABELS,
  HOTFIX_LABELS,
  emptyFindings,
  textContainsCommitSha,
  textRevertsReleasePr,
  isConfirmedAttribution,
  classifyCommitMessage,
  classifyPullRequest,
  findingsToSignals,
  findingsToScoringSignals,
  hasConfirmedFindings,
  deriveInferredOutcome,
  buildFindingsSummary,
  shouldIngestSignals
};

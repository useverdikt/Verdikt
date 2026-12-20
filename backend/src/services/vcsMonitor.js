"use strict";

/**
 * vcsMonitor.js — post-deploy Git incident-response monitoring from VCS activity.
 *
 * Integrity-first rules (see vcsFindings.js):
 *   HEURISTIC (window-only, never scored):
 *     - Regex/label matches without corroborating release identity
 *   CONFIRMED (INCIDENT / DEGRADED) — SHA in the finding text, or a matching
 *   release PR relationship (`Reverts #N` / the finding is the release PR):
 *     - Revert commit on main after deploy
 *     - Hotfix commit on main (2+ → INCIDENT, 1 → DEGRADED)
 *     - Incident-labelled PR merged within the monitor window
 *   INVESTIGATING (no MISS alone):
 *     - Confirmed open incident/hotfix-labelled PR during window — not merged
 *   NO_INCIDENT_FOUND (closed window, no confirmed Git findings):
 *     - Recorded on the VCS window only; never ingested as production HEALTHY
 *   IGNORED:
 *     - Closed-unmerged labelled PRs
 *   A bare #<pr_number> in text is not sufficient attribution.
 */

const { queryOne, queryAll, run } = require("../database");
const { nowIso } = require("../lib/time");
const { toFiniteNumberOrNull } = require("../lib/numberParse");
const { log, inc } = require("../lib/observability");
const { getVcsIntegration, githubRepoApiUrl } = require("./vcsWriteback");
const {
  ingestProductionSignals,
  ensureReleaseAlignmentCurrent,
  alignmentNeedsObservationRecompute,
  aggregateProductionObservations
} = require("./productionFeedback");
const {
  emptyFindings,
  classifyCommitMessage,
  classifyPullRequest,
  findingsToSignals,
  findingsToScoringSignals,
  hasConfirmedFindings,
  deriveInferredOutcome,
  buildFindingsSummary,
  shouldIngestSignals
} = require("./vcsFindings");

// ─── GitHub API helpers ───────────────────────────────────────────────────────

class VcsProviderError extends Error {
  constructor(provider, status, path) {
    super(`${provider} API ${status} for ${path}`);
    this.name = "VcsProviderError";
    this.provider = provider;
    this.status = Number(status);
    this.path = path;
  }
}

async function ghFetch(cfg, path) {
  const url = githubRepoApiUrl(cfg.owner, cfg.repo, path);
  const res = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${cfg.access_token}`,
      "X-GitHub-Api-Version": "2022-11-28"
    },
    signal: AbortSignal.timeout(10_000)
  });
  if (!res.ok) throw new VcsProviderError("GitHub", res.status, path);
  return res.json();
}

async function glFetch(cfg, path) {
  const projectPath = encodeURIComponent(`${cfg.owner}/${cfg.repo}`);
  const url = `https://gitlab.com/api/v4/projects/${projectPath}${path}`;
  const res = await fetch(url, {
    headers: { "PRIVATE-TOKEN": cfg.access_token },
    signal: AbortSignal.timeout(10_000)
  });
  if (!res.ok) throw new VcsProviderError("GitLab", res.status, path);
  return res.json();
}

// ─── GitHub scan ──────────────────────────────────────────────────────────────

async function scanGitHub(cfg, commitSha, prNumber, since, until) {
  const findings = emptyFindings();
  const sinceMs = Date.parse(since);
  const untilMs = Date.parse(until);

  const repo = await ghFetch(cfg, "");
  const defaultBranch = repo.default_branch || "main";
  let scanBranch = defaultBranch;
  if (prNumber) {
    if (!/^[1-9]\d{0,9}$/.test(String(prNumber))) {
      throw new VcsProviderError("GitHub", 400, "/pulls");
    }
    const pr = await ghFetch(cfg, `/pulls/${prNumber}`);
    scanBranch = pr.base?.ref || defaultBranch;
  }

  const sinceStr = new Date(since).toISOString();
  const untilStr = new Date(until).toISOString();
  const commits = await ghFetch(
    cfg,
    `/commits?sha=${encodeURIComponent(scanBranch)}&since=${sinceStr}&until=${untilStr}&per_page=100`
  );
  for (const c of commits || []) {
    const msg = c.commit?.message || "";
    const hit = classifyCommitMessage(msg, c.sha, commitSha, prNumber);
    if (!hit) continue;
    if (hit.kind === "revert") findings.revert_commits.push(hit);
    else findings.hotfix_commits.push(hit);
  }

  for (let page = 1; page <= 10; page += 1) {
    const prs = await ghFetch(
      cfg,
      `/pulls?state=all&sort=created&direction=desc&per_page=100&page=${page}`
    );
    for (const pr of prs || []) {
      const classified = classifyPullRequest(
        {
          number: pr.number,
          title: pr.title,
          body: pr.body,
          labels: pr.labels,
          state: pr.state,
          created_at: pr.created_at,
          merged_at: pr.merged_at
        },
        { sinceMs, untilMs, commitSha, releasePrNumber: prNumber }
      );
      if (!classified) continue;
      if (classified.bucket === "hotfix_commits") {
        findings.hotfix_commits.push({
          sha: `PR#${pr.number}`,
          message: pr.title,
          match_kind: classified.entry.match_kind
        });
      } else {
        findings[classified.bucket].push(classified.entry);
      }
    }
    if (!Array.isArray(prs) || prs.length < 100) break;
    const oldestCreatedMs = Math.min(
      ...prs.map((pr) => Date.parse(pr.created_at)).filter(Number.isFinite)
    );
    if (Number.isFinite(oldestCreatedMs) && oldestCreatedMs < sinceMs) break;
  }

  return findings;
}

// ─── GitLab scan ──────────────────────────────────────────────────────────────

async function scanGitLab(cfg, commitSha, prNumber, since, until) {
  const findings = emptyFindings();
  const sinceMs = Date.parse(since);
  const untilMs = Date.parse(until);

  const sinceStr = new Date(since).toISOString();
  const untilStr = new Date(until).toISOString();
  const commits = await glFetch(
    cfg,
    `/repository/commits?since=${sinceStr}&until=${untilStr}&per_page=100`
  );
  for (const c of commits || []) {
    const msg = c.title || c.message || "";
    const hit = classifyCommitMessage(msg, c.id, commitSha, prNumber);
    if (!hit) continue;
    if (hit.kind === "revert") findings.revert_commits.push(hit);
    else findings.hotfix_commits.push(hit);
  }

  const mrs = await glFetch(
    cfg,
    `/merge_requests?state=all&order_by=created_at&sort=desc&per_page=100`
  );
  for (const mr of mrs || []) {
    const classified = classifyPullRequest(
        {
          number: mr.iid,
          title: mr.title,
          body: mr.description,
          labels: mr.labels,
          state: mr.state,
          created_at: mr.created_at,
          merged_at: mr.merged_at
        },
        { sinceMs, untilMs, commitSha, releasePrNumber: prNumber }
      );
      if (!classified) continue;
      if (classified.bucket === "hotfix_commits") {
        findings.hotfix_commits.push({
          sha: `MR!${mr.iid}`,
          message: mr.title,
          match_kind: classified.entry.match_kind
        });
      } else {
        findings[classified.bucket].push(classified.entry);
      }
  }

  return findings;
}

// ─── Main scan function ───────────────────────────────────────────────────────

/** Retryable provider failures on a closed window stop after this many scans. */
const MAX_CLOSED_WINDOW_SCANS = Number(process.env.VCS_MONITOR_MAX_SCANS || 48);

/**
 * One key per window and scan: a refreshed window (new start) and each interim
 * scan record their own observations instead of being dropped as duplicates.
 */
function monitoringStartEpochMs(monitoringStart) {
  if (monitoringStart instanceof Date) {
    const ms = monitoringStart.getTime();
    return Number.isFinite(ms) ? ms : NaN;
  }
  if (typeof monitoringStart === "string" && monitoringStart.trim()) {
    const ms = Date.parse(monitoringStart);
    return Number.isFinite(ms) ? ms : NaN;
  }
  return NaN;
}

function vcsWindowKeyPrefix(window) {
  const startMs = monitoringStartEpochMs(window?.monitoring_start);
  return `vcs_${window.release_id}_${Number.isFinite(startMs) ? startMs : "nostart"}_`;
}

function vcsIngestKey(window, windowClosed) {
  const phase = windowClosed ? "final" : `interim_${Number(window.scan_count || 0)}`;
  return `${vcsWindowKeyPrefix(window)}${phase}`;
}

async function windowStillCurrent(releaseId, monitoringStart) {
  const row = await queryOne(
    "SELECT 1 AS ok FROM vcs_monitoring_windows WHERE release_id = $1 AND date_trunc('milliseconds', monitoring_start) = date_trunc('milliseconds', $2::timestamptz)",
    [releaseId, monitoringStart]
  );
  return Boolean(row);
}

function findingsHaveEntries(findings) {
  return Boolean(
    findings &&
      ((findings.revert_commits || []).length > 0 ||
        (findings.hotfix_commits || []).length > 0 ||
        (findings.incident_prs_merged || []).length > 0 ||
        (findings.investigating_prs || []).length > 0)
  );
}

function storedVcsScoringSignals(aggregated) {
  return {
    vcs_reverts: Number(aggregated?.vcs_reverts || 0),
    vcs_hotfixes: Number(aggregated?.vcs_hotfixes || 0),
    vcs_incident_prs: Number(aggregated?.vcs_incident_prs || 0),
    vcs_investigating_prs: Number(aggregated?.vcs_investigating_prs || 0)
  };
}

async function closedWindowRecordFromStoredEvidence({
  releaseId,
  monitoringStart,
  findings,
  scoringSignals,
  inferredOutcome
}) {
  if (inferredOutcome !== "NO_INCIDENT_FOUND") {
    return { findings, scoringSignals, inferredOutcome };
  }

  const postRows = await queryAll(
    "SELECT id, signal_name, value, source, metadata_json FROM production_observations WHERE release_id = $1 ORDER BY id ASC",
    [releaseId]
  );
  const aggregated = aggregateProductionObservations(postRows, { monitoringStart });
  const storedSignals = storedVcsScoringSignals(aggregated);
  const storedOutcome = deriveInferredOutcome(storedSignals, true);
  if (storedOutcome === "NO_INCIDENT_FOUND") {
    return { findings, scoringSignals, inferredOutcome };
  }

  let recordedFindings = findings;
  if (!findingsHaveEntries(findings)) {
    const existing = await queryOne(
      "SELECT findings_json FROM vcs_monitoring_windows WHERE release_id = $1",
      [releaseId]
    );
    try {
      const prior = existing?.findings_json ? JSON.parse(existing.findings_json) : null;
      if (findingsHaveEntries(prior)) recordedFindings = prior;
    } catch (_) {}
  }

  return {
    findings: recordedFindings,
    scoringSignals: storedSignals,
    inferredOutcome: storedOutcome
  };
}

async function scanWindow(window) {
  const { release_id, workspace_id, commit_sha, pr_number, monitoring_start, monitoring_end } = window;

  const cfg = await getVcsIntegration(workspace_id);
  if (!cfg) {
    const marked = await markWindow(release_id, monitoring_start, "no_vcs", null, null, null);
    return marked ? "no_vcs" : "superseded";
  }

  const now = Date.now();
  const endMs = Date.parse(monitoring_end);
  const windowClosed = now >= endMs;

  let findings;
  try {
    findings =
      cfg.provider === "github"
        ? await scanGitHub(cfg, commit_sha, pr_number, monitoring_start, monitoring_end)
        : await scanGitLab(cfg, commit_sha, pr_number, monitoring_start, monitoring_end);
  } catch (err) {
    inc("vcs_monitor_scan_failed");
    const providerStatus = toFiniteNumberOrNull(err?.status);
    const terminalProviderError =
      providerStatus != null &&
      providerStatus >= 400 &&
      providerStatus < 500 &&
      ![408, 429].includes(providerStatus);
    const retriesExhausted =
      !terminalProviderError && windowClosed && Number(window.scan_count || 0) + 1 >= MAX_CLOSED_WINDOW_SCANS;
    const failureStatus = terminalProviderError || retriesExhausted ? "error" : "scanning";
    log("error", "vcs_monitor_scan_failed", {
      releaseId: release_id,
      provider: cfg.provider,
      providerStatus,
      retryable: failureStatus === "scanning",
      error: err.message
    });
    const message = `${retriesExhausted ? "retry limit reached: " : ""}${err.message}`.slice(0, 200);
    const updated = await run(
      `UPDATE vcs_monitoring_windows
          SET status = $1, error_message = $2, last_scanned_at = $3, scan_count = scan_count + 1
        WHERE release_id = $4 AND date_trunc('milliseconds', monitoring_start) = date_trunc('milliseconds', $5::timestamptz)`,
      [failureStatus, message, nowIso(), release_id, monitoring_start]
    );
    return Number(updated?.changes || 0) === 1 ? failureStatus : "superseded";
  }

  const recordedSignals = findingsToSignals(findings);
  const scoringSignals = findingsToScoringSignals(findings);
  const inferredOutcome = deriveInferredOutcome(scoringSignals, windowClosed);

  if (!(await windowStillCurrent(release_id, monitoring_start))) return "superseded";

  // Exact prefix match on vcsIngestKey identity. Do not use unescaped LIKE:
  // `_` is a wildcard and would leak investigating state across windows.
  const windowKeyPrefix = vcsWindowKeyPrefix(window);
  const previousInvestigatingRow = await queryOne(
    `SELECT value FROM production_observations
      WHERE release_id = $1
        AND signal_name = 'vcs_investigating_prs'
        AND source = 'vcs_inference'
        AND idempotency_key IS NOT NULL
        AND LEFT(idempotency_key, LENGTH($2)) = $2
      ORDER BY id DESC LIMIT 1`,
    [release_id, windowKeyPrefix]
  );
  const previousInvestigating = Number(previousInvestigatingRow?.value || 0);

  if (shouldIngestSignals(scoringSignals, windowClosed, { previousInvestigating })) {
    const summary = buildFindingsSummary(findings, inferredOutcome);
    await ingestProductionSignals(release_id, workspace_id, scoringSignals, {
      source: "vcs_inference",
      allowVcsInference: true,
      idempotencyKey: vcsIngestKey(window, windowClosed),
      metadata: {
        provider: cfg.provider,
        findings_summary: summary,
        integrity_model: "v4",
        recorded_signals: recordedSignals,
        scoring_signals: scoringSignals,
        monitoring_start: Number.isFinite(Date.parse(monitoring_start))
          ? new Date(monitoring_start).toISOString()
          : monitoring_start,
        attribution: hasConfirmedFindings(scoringSignals) ? "confirmed" : null
      }
    });
    console.log(`[vcs_monitor] ${release_id} → ${inferredOutcome} (${JSON.stringify(scoringSignals)})`);
  }

  // Closed windows must not complete while stored eligible observations are
  // missing from the last successful alignment, including empty provider reads
  // and scans that skip ingest.
  if (windowClosed) {
    await ensureReleaseAlignmentCurrent(release_id, workspace_id);
  }

  const windowRecord = windowClosed
    ? await closedWindowRecordFromStoredEvidence({
        releaseId: release_id,
        monitoringStart: monitoring_start,
        findings,
        scoringSignals,
        inferredOutcome
      })
    : { findings, scoringSignals, inferredOutcome };

  const newStatus = windowClosed ? "complete" : "scanning";
  const marked = await markWindow(
    release_id,
    monitoring_start,
    newStatus,
    windowRecord.findings,
    windowRecord.scoringSignals,
    windowRecord.inferredOutcome
  );
  if (!marked) return "superseded";

  // An insert can land after the pre-complete currency check. Re-verify and
  // leave the window incomplete if alignment cannot incorporate those rows.
  if (windowClosed && (await alignmentNeedsObservationRecompute(release_id))) {
    try {
      await ensureReleaseAlignmentCurrent(release_id, workspace_id);
    } catch (err) {
      await markWindow(
        release_id,
        monitoring_start,
        "scanning",
        windowRecord.findings,
        windowRecord.scoringSignals,
        windowRecord.inferredOutcome
      );
      throw err;
    }
    if (await alignmentNeedsObservationRecompute(release_id)) {
      await markWindow(
        release_id,
        monitoring_start,
        "scanning",
        windowRecord.findings,
        windowRecord.scoringSignals,
        windowRecord.inferredOutcome
      );
      await ensureReleaseAlignmentCurrent(release_id, workspace_id);
      return "scanning";
    }
  }

  return newStatus;
}

/**
 * Writes scan results only to the window that was scanned. A prod promotion
 * that re-anchors the window (new monitoring_start) wins over a late scan.
 */
async function markWindow(releaseId, monitoringStart, status, findings, signals, outcome) {
  const result = await run(
    `
    UPDATE vcs_monitoring_windows SET
      status                = $1,
      last_scanned_at       = $2,
      scan_count            = scan_count + 1,
      findings_json         = $3,
      inferred_signals_json = $4,
      inferred_outcome      = $5,
      error_message         = NULL
    WHERE release_id = $6 AND date_trunc('milliseconds', monitoring_start) = date_trunc('milliseconds', $7::timestamptz)
  `,
    [
      status,
      nowIso(),
      findings ? JSON.stringify(findings) : null,
      signals ? JSON.stringify(signals) : null,
      outcome || null,
      releaseId,
      monitoringStart
    ]
  );
  return Number(result?.changes || 0) === 1;
}

// ─── Monitoring windows ─────────────────────────────────────────────────────

async function openMonitoringWindow(release, windowMinutes = 120) {
  const { id: releaseId, workspace_id, commit_sha, pr_number, verdict_issued_at } = release;

  if (!commit_sha) {
    await run(
      `
      INSERT INTO vcs_monitoring_windows
        (release_id, workspace_id, commit_sha, pr_number, monitoring_start, monitoring_end, window_minutes, status, created_at)
      VALUES ($1, $2, NULL, $3, $4, $5, $6, 'no_sha', $7)
      ON CONFLICT(release_id) DO NOTHING
    `,
      [releaseId, workspace_id, pr_number || null, verdict_issued_at || nowIso(), verdict_issued_at || nowIso(), windowMinutes, nowIso()]
    );
    return;
  }

  const start = verdict_issued_at || nowIso();
  const end = new Date(Date.parse(start) + windowMinutes * 60_000).toISOString();

  await run(
    `
    INSERT INTO vcs_monitoring_windows
      (release_id, workspace_id, commit_sha, pr_number, monitoring_start, monitoring_end, window_minutes, status, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8)
    ON CONFLICT(release_id) DO NOTHING
  `,
    [releaseId, workspace_id, commit_sha, pr_number || null, start, end, windowMinutes, nowIso()]
  );
}

/**
 * Reset monitor window anchored to prod merge time (integrity: window starts when code lands).
 */
async function refreshMonitoringWindowForProd(release, windowMinutes = 120) {
  const { id: releaseId, workspace_id, commit_sha, pr_number } = release;
  if (!commit_sha) {
    await openMonitoringWindow(release, windowMinutes);
    return;
  }

  const start = nowIso();
  const end = new Date(Date.parse(start) + windowMinutes * 60_000).toISOString();

  await run(
    `
    INSERT INTO vcs_monitoring_windows
      (release_id, workspace_id, commit_sha, pr_number, monitoring_start, monitoring_end, window_minutes, status, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8)
    ON CONFLICT(release_id) DO UPDATE SET
      monitoring_start = excluded.monitoring_start,
      monitoring_end = excluded.monitoring_end,
      window_minutes = excluded.window_minutes,
      status = 'pending',
      inferred_outcome = NULL,
      findings_json = NULL,
      inferred_signals_json = NULL,
      last_scanned_at = NULL,
      error_message = NULL
  `,
    [releaseId, workspace_id, commit_sha, pr_number || null, start, end, windowMinutes, nowIso()]
  );
}

async function getMonitoringWindow(releaseId) {
  const row = await queryOne("SELECT * FROM vcs_monitoring_windows WHERE release_id = $1", [releaseId]);
  if (!row) return null;
  return {
    ...row,
    findings: row.findings_json ? JSON.parse(row.findings_json) : null,
    inferred_signals: row.inferred_signals_json ? JSON.parse(row.inferred_signals_json) : null
  };
}

async function getWorkspaceMonitoringSummary(workspaceId) {
  const rows = await queryAll(
    `
    SELECT vmw.*, r.version
    FROM vcs_monitoring_windows vmw
    LEFT JOIN releases r ON r.id = vmw.release_id
    WHERE vmw.workspace_id = $1
    ORDER BY vmw.created_at DESC
    LIMIT 20
  `,
    [workspaceId]
  );

  return {
    total: rows.length,
    by_status: rows.reduce((acc, r) => {
      acc[r.status] = (acc[r.status] || 0) + 1;
      return acc;
    }, {}),
    by_outcome: rows.reduce((acc, r) => {
      if (r.inferred_outcome) acc[r.inferred_outcome] = (acc[r.inferred_outcome] || 0) + 1;
      return acc;
    }, {}),
    windows: rows.map((r) => ({
      release_id: r.release_id,
      version: r.version,
      status: r.status,
      inferred_outcome: r.inferred_outcome,
      scan_count: r.scan_count,
      monitoring_end: r.monitoring_end,
      last_scanned_at: r.last_scanned_at,
      inferred_signals: r.inferred_signals_json ? JSON.parse(r.inferred_signals_json) : null
    }))
  };
}

module.exports = {
  VcsProviderError,
  scanGitHub,
  scanGitLab,
  openMonitoringWindow,
  refreshMonitoringWindowForProd,
  scanWindow,
  vcsIngestKey,
  vcsWindowKeyPrefix,
  getMonitoringWindow,
  getWorkspaceMonitoringSummary
};

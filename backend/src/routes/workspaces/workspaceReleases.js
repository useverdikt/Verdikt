"use strict";

const { queryOne, queryAll } = require("../../database");
const { validateOutboundWebhookUrl } = require("../../lib/outboundUrl");
const { openReleaseSession } = require("../../services/releaseIdentity");
const { countShippedWithoutCertification } = require("../../services/releaseEnvironment");
const { getWorkspaceGovernanceStats } = require("../../services/governanceStats");
const { getWorkspaceIncidentCorroboration } = require("../../services/incidentContext");
const { isEmergencyReleaseType } = require("../../lib/emergencyReleaseType");
const {
  deriveAuthorProvenanceFromAuth,
  parseReleaseAuthorProvenance
} = require("../../lib/provenance");
const {
  buildReleaseRiskProfile,
  parseReleaseRiskProfile,
  parseWorkspaceRiskRules
} = require("../../lib/riskAdaptiveSignals");
const { getWorkspacePolicy } = require("../../services/workspaceConfig");
const { sendError,
  authMiddleware,
  requireNonViewer,
  requireHumanSession,
  requireWorkspaceMatch,
  verifyAuditIntegrity,
  ALLOWED_RELEASE_TYPES
} = require("../deps");
const { buildWorkspaceAuditExport } = require("../../services/auditExport");

module.exports = function registerRoutes(app) {
app.get("/api/workspaces/:workspaceId/releases", authMiddleware, requireWorkspaceMatch, async (req, res, next) => {
  try {
    const ws = req.params.workspaceId;
    const [countRow, shipped_without_certification_count, governance] = await Promise.all([
      queryOne("SELECT COUNT(*) AS c FROM releases WHERE workspace_id = $1", [ws]),
      countShippedWithoutCertification(ws),
      getWorkspaceGovernanceStats(ws)
    ]);
    const total_count = Number(countRow?.c ?? 0);
    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit || "50"), 10) || 50));
    const before = typeof req.query.before === "string" && req.query.before.trim() ? req.query.before.trim() : null;
    const rows = before
      ? await queryAll(
          `SELECT id, workspace_id, version, release_type, environment, status, created_at, updated_at, release_ref, trigger_source, collection_deadline, verdict_issued_at, evidence_quality, shipped_without_certification, shipped_without_certification_at
           FROM releases WHERE workspace_id = $1 AND created_at < $2
           ORDER BY created_at DESC LIMIT $3`,
          [ws, before, limit]
        )
      : await queryAll(
          `SELECT id, workspace_id, version, release_type, environment, status, created_at, updated_at, release_ref, trigger_source, collection_deadline, verdict_issued_at, evidence_quality, shipped_without_certification, shipped_without_certification_at
           FROM releases WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT $2`,
          [ws, limit]
        );
    const last = rows[rows.length - 1];
    const next_before = rows.length === limit && last ? last.created_at : null;
    return res.json({
      workspace_id: ws,
      total_count,
      shipped_without_certification_count,
      production_incidents_count: governance.production_incidents_count,
      false_certification_rate_pct: governance.false_certification_rate_pct,
      false_certification_sample_count: governance.false_certification_sample_count,
      remediation_debt_active: governance.remediation_debt_active,
      limit,
      next_before,
      has_more: !!next_before,
      releases: rows
    });
  } catch (e) {
    next(e);
  }
});

app.post("/api/workspaces/:workspaceId/releases", authMiddleware, requireWorkspaceMatch, requireNonViewer, async (req, res, next) => {
  try {
    const {
      version,
      release_type = "model_update",
      ai_context = {},
      commit_sha = null,
      pr_number = null,
      github_owner = null,
      github_repo = null,
      github_branch = null,
      callback_url = null,
      author_provenance = null,
      changed_files = null,
      labels = null
    } = req.body || {};
    if (!version) return sendError(res, req, 400, "version is required");
    if (typeof ai_context !== "object" || Array.isArray(ai_context)) {
      return sendError(res, req, 400, "ai_context must be an object");
    }
    if (author_provenance != null && (typeof author_provenance !== "object" || Array.isArray(author_provenance))) {
      return sendError(res, req, 400, "author_provenance must be an object");
    }
    if (changed_files != null && !Array.isArray(changed_files)) {
      return sendError(res, req, 400, "changed_files must be an array of file paths");
    }
    if (labels != null && !Array.isArray(labels)) {
      return sendError(res, req, 400, "labels must be an array of strings");
    }
    if (!ALLOWED_RELEASE_TYPES.has(release_type)) {
      return sendError(
        res,
        req,
        400,
        `release_type must be one of: ${[...ALLOWED_RELEASE_TYPES].join(", ")}`
      );
    }

    if (isEmergencyReleaseType(release_type)) {
      const incidentCtx = await getWorkspaceIncidentCorroboration(req.params.workspaceId);
      if (!incidentCtx.eligible) {
        return sendError(res, req, 400, "incident_hotfix requires active incident context", {
          details: {
            incident_context: incidentCtx,
            next_step:
              "Open incident_hotfix only during an active incident: remediation debt from a prior bypass, VCS monitor INVESTIGATING/INCIDENT, or a confirmed prod INCIDENT alignment."
          }
        });
      }
    }

    let normalizedCallbackUrl = null;
    if (callback_url != null && String(callback_url).trim()) {
      try {
        normalizedCallbackUrl = await validateOutboundWebhookUrl(String(callback_url).trim());
      } catch (_e) {
        const err = new Error("invalid_callback_url");
        err.status = 400;
        return next(err);
      }
    }

    const triggerSource = req.auth?.authType === "api_key" ? "agent" : "manual";
    const actorType = req.auth?.authType === "api_key" ? "AGENT" : "USER";
    const actorName =
      req.auth?.authType === "api_key"
        ? req.auth.apiKeyName || "agent_runtime"
        : req.auth.email || "release_owner";

    const derivedAuthorProvenance = deriveAuthorProvenanceFromAuth(req.auth, author_provenance);
    const wsPolicy = await getWorkspacePolicy(req.params.workspaceId);
    const riskProfile = buildReleaseRiskProfile({
      changedFiles: changed_files || [],
      labels: labels || [],
      releaseType: release_type,
      customRules: parseWorkspaceRiskRules(wsPolicy)
    });

    const out = await openReleaseSession({
      workspaceId: req.params.workspaceId,
      version,
      releaseRef: version,
      releaseType: release_type,
      environment: "pre-prod",
      source: triggerSource,
      mappings: {},
      aiContext: ai_context || {},
      commitSha: commit_sha,
      prNumber: pr_number,
      githubOwner: github_owner,
      githubRepo: github_repo,
      githubBranch: github_branch,
      callbackUrl: normalizedCallbackUrl,
      authorProvenance: derivedAuthorProvenance,
      riskProfile,
      auditEventType: "RELEASE_CREATED",
      auditActorType: actorType,
      auditActorName: actorName
    });

    const release = out.release;
    const statusCode = out.reused ? 200 : 201;

    return res.status(statusCode).json({
      id: release.id,
      workspace_id: req.params.workspaceId,
      version: release.version,
      release_type: release.release_type,
      environment: release.environment,
      commit_sha: release.commit_sha || null,
      pr_number: release.pr_number ?? null,
      github_owner: release.github_owner || null,
      github_repo: release.github_repo || null,
      github_branch: release.github_branch || null,
      status: release.status,
      collection_deadline: out.collection_deadline,
      callback_url: release.callback_url || null,
      trigger_source: triggerSource,
      author_provenance: parseReleaseAuthorProvenance(release),
      risk_profile: parseReleaseRiskProfile(release),
      reused: out.reused
    });
  } catch (e) {
    next(e);
  }
});

app.get(
  "/api/workspaces/:workspaceId/audit/export",
  authMiddleware,
  requireHumanSession,
  requireWorkspaceMatch,
  async (req, res, next) => {
    try {
      const format = String(req.query.format || "json").toLowerCase();
      if (format !== "json" && format !== "csv") {
        return sendError(res, req, 400, "format must be json or csv");
      }
      const exported = await buildWorkspaceAuditExport(req.params.workspaceId, format);
      res.setHeader("Content-Disposition", `attachment; filename="${exported.filename}"`);
      if (exported.format === "csv") {
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        return res.status(200).send(exported.body);
      }
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      return res.status(200).json(exported.body);
    } catch (e) {
      next(e);
    }
  }
);

app.get("/api/workspaces/:workspaceId/audit", authMiddleware, requireWorkspaceMatch, async (req, res, next) => {
  try {
    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit || "50"), 10) || 50));
    const beforeRaw = req.query.before;
    const beforeId = beforeRaw != null && String(beforeRaw).trim() !== "" ? Number(beforeRaw) : null;
    const params = [req.params.workspaceId];
    let sql =
      "SELECT id, event_type, actor_type, actor_name, release_id, details_json, created_at FROM audit_events WHERE workspace_id = $1";
    if (Number.isFinite(beforeId)) {
      sql += ` AND id < $${params.length + 1}`;
      params.push(beforeId);
    }
    sql += ` ORDER BY id DESC LIMIT $${params.length + 1}`;
    params.push(limit);

    const raw = await queryAll(sql, params);
    const rows = raw.map((e) => ({ ...e, details: JSON.parse(e.details_json || "{}") }));
    const next_before = rows.length === limit ? rows[rows.length - 1].id : null;
    return res.json({ workspace_id: req.params.workspaceId, events: rows, next_before });
  } catch (e) {
    next(e);
  }
});
// ─── Audit Integrity ──────────────────────────────────────────────────────────

/** Authenticated: verify audit log integrity for a workspace. */
app.get("/api/workspaces/:workspaceId/audit/integrity", authMiddleware, requireWorkspaceMatch, async (req, res, next) => {
  try {
    const result = await verifyAuditIntegrity(req.params.workspaceId);
    return res.json({ workspace_id: req.params.workspaceId, ...result });
  } catch (e) {
    next(e);
  }
});
};

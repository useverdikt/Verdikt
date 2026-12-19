"use strict";

const { run } = require("../../database");
const { queryOne } = require("../../database");
const { parseRequestBody } = require("../../lib/requestValidation");
const { toFiniteNumberOrNull } = require("../../lib/numberParse");
const { validateWorkspaceSlug } = require("../../lib/workspaceSlug");
const { validateSlackWebhookUrl } = require("../../lib/outboundUrl");
const { normalizeEvidenceIndependenceMode } = require("../../lib/provenance");
const {
  normalizeRiskAdaptiveMode,
  normalizeCustomRiskRules,
  parseWorkspaceRiskRules
} = require("../../lib/riskAdaptiveSignals");
const {
  policyBodySchema
} = require("../../schemas/governanceRequestSchemas");
const { getWorkspaceRemediationDebt } = require("../../services/remediationDebt");
const { sendError,
  nowIso,
  writeAudit,
  authMiddleware,
  requireHumanSession,
  requireNonViewer,
  requireWorkspaceMatch,
  getWorkspacePolicy,
  getOutboundWebhook,
  setOutboundWebhook,
  deleteOutboundWebhook
} = require("../deps");

module.exports = function registerRoutes(app) {
app.get("/api/workspaces/:workspaceId/remediation-debt", authMiddleware, requireWorkspaceMatch, async (req, res, next) => {
  try {
    return res.json(await getWorkspaceRemediationDebt(req.params.workspaceId));
  } catch (e) {
    next(e);
  }
});
app.get("/api/workspaces/:workspaceId/policies", authMiddleware, requireWorkspaceMatch, async (req, res, next) => {
  try {
    const policy = await getWorkspacePolicy(req.params.workspaceId);
    return res.json({
      workspace_id: req.params.workspaceId,
      policies: {
        require_ai_eval: policy.require_ai_eval === 1,
        ai_missing_policy: policy.ai_missing_policy,
        gate_mode: policy.gate_mode === "strict" ? "strict" : "default",
        escalation_notify_email: policy.escalation_notify_email || null,
        escalation_sla_hours: Number(policy.escalation_sla_hours ?? 24),
        public_cert_records: policy.public_cert_records !== false && policy.public_cert_records !== 0,
        show_signal_detail: policy.show_signal_detail !== false && policy.show_signal_detail !== 0,
        show_override_justification: policy.show_override_justification !== false && policy.show_override_justification !== 0,
        slack_webhook_url: policy.slack_webhook_url || null,
        calibration_mode: policy.calibration_mode === "auto_apply" ? "auto_apply" : "suggest_only",
        evidence_independence_mode: normalizeEvidenceIndependenceMode(policy.evidence_independence_mode),
        risk_adaptive_signals_mode: normalizeRiskAdaptiveMode(policy.risk_adaptive_signals_mode),
        risk_rules: parseWorkspaceRiskRules(policy),
        public_slug: policy.public_slug || null,
        public_display_name: policy.public_display_name || null
      }
    });
  } catch (e) {
    next(e);
  }
});

app.post("/api/workspaces/:workspaceId/policies", authMiddleware, requireHumanSession, requireWorkspaceMatch, requireNonViewer, async (req, res, next) => {
  try {
    const parsedBody = parseRequestBody(policyBodySchema, req, res, {
      message: "invalid policy request body"
    });
    if (!parsedBody.ok) return;
    const current = await getWorkspacePolicy(req.params.workspaceId);
    const {
      require_ai_eval, ai_missing_policy, gate_mode, escalation_notify_email, escalation_sla_hours,
      public_cert_records,
      show_signal_detail,
      show_override_justification,
      slack_webhook_url,
      calibration_mode,
      evidence_independence_mode,
      risk_adaptive_signals_mode,
      risk_rules,
      public_slug,
      public_display_name
    } = parsedBody.data;
    const nextRequireAi = typeof require_ai_eval === "boolean" ? (require_ai_eval ? 1 : 0) : current.require_ai_eval;
    const nextMissingPolicy =
      typeof ai_missing_policy === "string" && ["block_uncertified", "allow_without_ai"].includes(ai_missing_policy)
        ? ai_missing_policy
        : current.ai_missing_policy;
    const nextGateMode =
      gate_mode === "strict" || gate_mode === "default" ? gate_mode : current.gate_mode || "default";
    const nextNotifyEmail =
      escalation_notify_email === null || escalation_notify_email === ""
        ? null
        : typeof escalation_notify_email === "string"
          ? escalation_notify_email.trim().slice(0, 500) || null
          : current.escalation_notify_email;
    const parsedSlaHours = toFiniteNumberOrNull(escalation_sla_hours);
    const nextSlaHours = parsedSlaHours != null
      ? Math.max(1, Math.min(168, parsedSlaHours))
      : Number(current.escalation_sla_hours ?? 24);
    const currentPublic = current.public_cert_records !== false && current.public_cert_records !== 0;
    const nextPublicCertRecords = typeof public_cert_records === "boolean" ? public_cert_records : currentPublic;
    const currentSignalDetail = current.show_signal_detail !== false && current.show_signal_detail !== 0;
    const nextShowSignalDetail = typeof show_signal_detail === "boolean" ? show_signal_detail : currentSignalDetail;
    const currentOverrideJust = current.show_override_justification !== false && current.show_override_justification !== 0;
    const nextShowOverrideJust = typeof show_override_justification === "boolean" ? show_override_justification : currentOverrideJust;
    let nextSlackUrl = current.slack_webhook_url || null;
    if (slack_webhook_url === null || slack_webhook_url === "") {
      nextSlackUrl = null;
    } else if (typeof slack_webhook_url === "string") {
      const candidate = slack_webhook_url.trim().slice(0, 2000);
      if (!candidate) {
        nextSlackUrl = null;
      } else {
        try {
          nextSlackUrl = await validateSlackWebhookUrl(candidate);
        } catch (err) {
          return sendError(res, req, 400, err.message);
        }
      }
    }
    const nextCalibrationMode =
      calibration_mode === "auto_apply" || calibration_mode === "suggest_only"
        ? calibration_mode
        : current.calibration_mode === "auto_apply"
          ? "auto_apply"
          : "suggest_only";
    const nextEvidenceIndependenceMode =
      evidence_independence_mode !== undefined
        ? normalizeEvidenceIndependenceMode(evidence_independence_mode)
        : normalizeEvidenceIndependenceMode(current.evidence_independence_mode);
    const nextRiskAdaptiveMode =
      risk_adaptive_signals_mode !== undefined
        ? normalizeRiskAdaptiveMode(risk_adaptive_signals_mode)
        : normalizeRiskAdaptiveMode(current.risk_adaptive_signals_mode);
    const nextRiskRules =
      risk_rules !== undefined
        ? normalizeCustomRiskRules(risk_rules)
        : parseWorkspaceRiskRules(current);
    const nextRiskRulesJson = nextRiskRules.length ? JSON.stringify(nextRiskRules) : null;

    let nextPublicSlug = current.public_slug || null;
    if (public_slug !== undefined) {
      if (public_slug === null || public_slug === "") {
        nextPublicSlug = null;
      } else {
        const validated = validateWorkspaceSlug(public_slug);
        if (!validated.ok) return sendError(res, req, 400, validated.error);
        const taken = await queryOne(
          `SELECT workspace_id FROM workspace_policies
           WHERE LOWER(public_slug) = LOWER($1) AND workspace_id <> $2`,
          [validated.slug, req.params.workspaceId]
        );
        if (taken) return sendError(res, req, 409, "public slug already in use");
        nextPublicSlug = validated.slug;
      }
    }

    const nextDisplayName =
      public_display_name === null || public_display_name === ""
        ? null
        : typeof public_display_name === "string"
          ? public_display_name.trim().slice(0, 120) || null
          : current.public_display_name || null;

    await run(
      `UPDATE workspace_policies SET require_ai_eval = $1, ai_missing_policy = $2, gate_mode = $3,
       escalation_notify_email = $4, escalation_sla_hours = $5,
       public_cert_records = $6, show_signal_detail = $7, show_override_justification = $8,
       slack_webhook_url = $9, calibration_mode = $10, evidence_independence_mode = $11,
       risk_adaptive_signals_mode = $12, risk_rules_json = $13,
       public_slug = $14, public_display_name = $15,
       updated_at = $16 WHERE workspace_id = $17`,
      [
        nextRequireAi,
        nextMissingPolicy,
        nextGateMode,
        nextNotifyEmail,
        nextSlaHours,
        nextPublicCertRecords,
        nextShowSignalDetail,
        nextShowOverrideJust,
        nextSlackUrl,
        nextCalibrationMode,
        nextEvidenceIndependenceMode,
        nextRiskAdaptiveMode,
        nextRiskRulesJson,
        nextPublicSlug,
        nextDisplayName,
        nowIso(),
        req.params.workspaceId
      ]
    );
    await writeAudit({
      workspaceId: req.params.workspaceId,
      eventType: "POLICY_UPDATED",
      actorType: "USER",
      actorName: req.auth?.email || "workspace_admin",
      details: {
        require_ai_eval: nextRequireAi === 1,
        ai_missing_policy: nextMissingPolicy,
        gate_mode: nextGateMode,
        escalation_notify_email: nextNotifyEmail,
        escalation_sla_hours: nextSlaHours,
        public_cert_records: nextPublicCertRecords,
        show_signal_detail: nextShowSignalDetail,
        show_override_justification: nextShowOverrideJust,
        slack_webhook_url: nextSlackUrl ? "set" : null,
        calibration_mode: nextCalibrationMode,
        evidence_independence_mode: nextEvidenceIndependenceMode,
        risk_adaptive_signals_mode: nextRiskAdaptiveMode,
        risk_rules_count: nextRiskRules.length,
        public_slug: nextPublicSlug
      }
    });
    return res.json({
      ok: true,
      policies: {
        require_ai_eval: nextRequireAi === 1,
        ai_missing_policy: nextMissingPolicy,
        gate_mode: nextGateMode,
        escalation_notify_email: nextNotifyEmail,
        escalation_sla_hours: nextSlaHours,
        public_cert_records: nextPublicCertRecords,
        show_signal_detail: nextShowSignalDetail,
        show_override_justification: nextShowOverrideJust,
        slack_webhook_url: nextSlackUrl,
        calibration_mode: nextCalibrationMode,
        evidence_independence_mode: nextEvidenceIndependenceMode,
        risk_adaptive_signals_mode: nextRiskAdaptiveMode,
        risk_rules: nextRiskRules,
        public_slug: nextPublicSlug,
        public_display_name: nextDisplayName
      }
    });
  } catch (e) {
    next(e);
  }
});
// ─── Outbound Webhook ─────────────────────────────────────────────────────────

app.get("/api/workspaces/:workspaceId/outbound-webhook", authMiddleware, requireWorkspaceMatch, async (req, res, next) => {
  try {
    const hook = await getOutboundWebhook(req.params.workspaceId);
    if (!hook) return sendError(res, req, 404, "no outbound webhook configured");
    // Mask secret
    const safe = { ...hook, secret: hook.secret ? "***" : null };
    return res.json(safe);
  } catch (e) {
    next(e);
  }
});

app.put("/api/workspaces/:workspaceId/outbound-webhook", authMiddleware, requireHumanSession, requireWorkspaceMatch, requireNonViewer, async (req, res, next) => {
  try {
    const { url, secret, events } = req.body || {};
    if (!url || typeof url !== "string") return sendError(res, req, 400, "url is required");
    let safeUrl;
    try {
      const { validateOutboundWebhookUrl } = require("../../lib/outboundUrl");
      safeUrl = await validateOutboundWebhookUrl(url);
    } catch (err) {
      if (!err.status && !err.statusCode) err.status = 400;
      return next(err);
    }
    await setOutboundWebhook(req.params.workspaceId, { url: safeUrl, secret, events });
    await writeAudit({
      workspaceId: req.params.workspaceId,
      eventType: "OUTBOUND_WEBHOOK_CONFIGURED",
      actorType: "USER",
      actorName: req.auth?.email || "user",
      details: { url: safeUrl, events }
    });
    const hook = await getOutboundWebhook(req.params.workspaceId);
    return res.json({ ...hook, secret: hook?.secret ? "***" : null });
  } catch (e) {
    next(e);
  }
});

app.delete("/api/workspaces/:workspaceId/outbound-webhook", authMiddleware, requireHumanSession, requireWorkspaceMatch, requireNonViewer, async (req, res, next) => {
  try {
    await deleteOutboundWebhook(req.params.workspaceId);
    await writeAudit({
      workspaceId: req.params.workspaceId,
      eventType: "OUTBOUND_WEBHOOK_REMOVED",
      actorType: "USER",
      actorName: req.auth?.email || "user",
      details: {}
    });
    return res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});
};

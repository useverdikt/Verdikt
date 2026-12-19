"use strict";

const { queryOne, transaction } = require("../database");
const { nowIso } = require("../lib/time");
const { writeAudit } = require("./audit");
const { listReleaseDeltas } = require("./delta");
const {
  assessOverrideJustification,
  buildIntelligenceTrace,
  getReleaseIntelligence,
  upsertReleaseIntelligence
} = require("./domain");
const { signCertificationRecord } = require("./certSigner");
const { deliverVerdictWebhook } = require("./outboundWebhook");
const { deliverReleaseCallback } = require("./releaseCallback");
const { getThresholdMap, getWorkspacePolicy } = require("./workspaceConfig");
const { getLatestSignalMap } = require("./verdictEngine");
const certificationSnapshots = require("./certificationSnapshots");
const { isProdEnvironment } = require("../lib/releaseStatus");
const { enqueuePostVerdictOutbox } = require("./outboundEffectOutbox");
const { OUTBOX_MODE } = require("../config");
const { resolvePendingEscalationsForRelease } = require("./escalationResolution");
const {
  parseReleaseAuthorProvenance,
  summarizeReleaseProvenance
} = require("../lib/provenance");
const { resolveEffectiveThresholdMapForRelease } = require("../lib/riskAdaptiveSignals");

const OVERRIDE_EFFECT_TYPES = Object.freeze(["outbound_webhook", "release_callback"]);

function parseJsonObject(value) {
  if (value && typeof value === "object") return value;
  try {
    return JSON.parse(value || "{}");
  } catch {
    return {};
  }
}

function validateOverridePayload({ justification, metadata = {} }) {
  if (!justification || !String(justification).trim()) {
    return { ok: false, statusCode: 400, error: "justification is required" };
  }
  const impactSummary = typeof metadata.impact_summary === "string" ? metadata.impact_summary.trim() : "";
  const mitigationPlan = typeof metadata.mitigation_plan === "string" ? metadata.mitigation_plan.trim() : "";
  const followUpDueDate =
    typeof metadata.follow_up_due_date === "string" ? metadata.follow_up_due_date.trim() : "";
  if (impactSummary.length < 8 || mitigationPlan.length < 8 || !/^\d{4}-\d{2}-\d{2}$/.test(followUpDueDate)) {
    return {
      ok: false,
      statusCode: 400,
      error: "metadata.impact_summary, metadata.mitigation_plan, and metadata.follow_up_due_date (YYYY-MM-DD) are required"
    };
  }
  return { ok: true, impactSummary, mitigationPlan, followUpDueDate };
}

async function runOverrideSideEffects(release, _overrideAssessment) {
  let overrideCertSig = null;
  try {
    const freshRelease = await queryOne("SELECT * FROM releases WHERE id = $1", [release.id]);
    if (freshRelease) {
      const intel = await getReleaseIntelligence(release.id);
      overrideCertSig = await signCertificationRecord(freshRelease, intel?.verdict);

      if (OUTBOX_MODE !== "primary") {
        void deliverVerdictWebhook(freshRelease, intel?.verdict, overrideCertSig).catch((err) =>
          console.error("[override] outbound_webhook delivery error:", release.id, err?.message)
        );
        void deliverReleaseCallback(freshRelease, intel?.verdict, {}).catch((err) =>
          console.error("[override] release_callback delivery error:", release.id, err?.message)
        );
      }
    }
  } catch (err) {
    console.error("[override] side effects failed:", release.id, err?.message || err);
  }
  return overrideCertSig;
}

/** Rejection for overriding a release in `status`, or null when override is allowed. */
function overrideRejection(status) {
  const normalized = String(status || "").toUpperCase();
  if (normalized === "CERTIFIED") {
    return { ok: false, statusCode: 400, error: "override not needed for certified release" };
  }
  if (normalized === "CERTIFIED_WITH_OVERRIDE") {
    return {
      ok: false,
      statusCode: 400,
      error: "release already has an approved override; create a new release to change certification"
    };
  }
  if (normalized === "CERTIFICATION_REVOKED") {
    return {
      ok: false,
      statusCode: 409,
      error: "certification was revoked; push a new commit to open a new release if the change should be recertified"
    };
  }
  return null;
}

async function applyReleaseOverrideDbWrites(
  tx,
  staleRelease,
  {
    approver_type,
    approver_name,
    approver_role,
    justification,
    metadataWithRetroactive,
    retroactive,
    overrideAssessment,
    overrideTrace
  }
) {
  const release = await tx.queryOne("SELECT * FROM releases WHERE id = $1 FOR UPDATE", [staleRelease.id]);
  if (!release) return { ok: false, statusCode: 404, error: "release_not_found" };
  const rejection = overrideRejection(release.status);
  if (rejection) return rejection;

  const ts = nowIso();
  await tx.run(
    `INSERT INTO override_history (release_id, approver_type, approver_name, approver_role, justification, metadata_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      release.id,
      approver_type.toUpperCase(),
      approver_name,
      approver_role,
      justification,
      JSON.stringify(metadataWithRetroactive),
      ts
    ]
  );
  const existingOv = await tx.queryOne("SELECT created_at FROM overrides WHERE release_id = $1", [release.id]);
  const overrideCreatedAt = existingOv?.created_at || ts;
  await tx.run(
    `INSERT INTO overrides (release_id, approver_type, approver_name, approver_role, justification, metadata_json, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT(release_id) DO UPDATE SET
       approver_type = excluded.approver_type,
       approver_name = excluded.approver_name,
       approver_role = excluded.approver_role,
       justification = excluded.justification,
       metadata_json = excluded.metadata_json,
       updated_at = excluded.updated_at`,
    [
      release.id,
      approver_type.toUpperCase(),
      approver_name,
      approver_role,
      justification,
      JSON.stringify(metadataWithRetroactive),
      overrideCreatedAt,
      ts
    ]
  );

  const verdictIssuedAt = release.verdict_issued_at || ts;
  await tx.run(
    `UPDATE releases
        SET status = $1,
            updated_at = $2,
            verdict_issued_at = COALESCE(verdict_issued_at, $3)
      WHERE id = $4`,
    [
      "CERTIFIED_WITH_OVERRIDE",
      ts,
      verdictIssuedAt,
      release.id
    ]
  );

  await upsertReleaseIntelligence(release.id, release.workspace_id, {
    override: overrideAssessment,
    trace: overrideTrace
  }, tx);

  const [baseThresholdMap, policy, latest, provenanceSignalRows] = await Promise.all([
    getThresholdMap(release.workspace_id),
    getWorkspacePolicy(release.workspace_id),
    getLatestSignalMap(release.id),
    tx.queryAll(
      "SELECT id, signal_id, value, source, provenance_json, created_at FROM signals WHERE release_id = $1 ORDER BY id ASC",
      [release.id]
    )
  ]);
  const { effectiveThresholdMap: thresholdMap } = resolveEffectiveThresholdMapForRelease(
    baseThresholdMap,
    release,
    policy
  );
  const provenanceSnapshot = summarizeReleaseProvenance(
    parseReleaseAuthorProvenance(release),
    provenanceSignalRows
  );
  await certificationSnapshots.persistCertificationSnapshot({
    releaseId: release.id,
    workspaceId: release.workspace_id,
    thresholdMap,
    signalMap: latest,
    status: "CERTIFIED_WITH_OVERRIDE",
    provenanceSnapshot,
    allowUpdate: true,
    tx
  });

  await writeAudit({
    workspaceId: release.workspace_id,
    releaseId: release.id,
    eventType: "OVERRIDE_APPROVED",
    actorType: approver_type.toUpperCase(),
    actorName: approver_name,
    details: { approver_role, justification, metadata: metadataWithRetroactive },
    tx
  });
  if (retroactive) {
    await writeAudit({
      workspaceId: release.workspace_id,
      releaseId: release.id,
      eventType: "RETROACTIVE_OVERRIDE_AFTER_BYPASS_MERGE",
      actorType: approver_type.toUpperCase(),
      actorName: approver_name,
      details: {
        approver_role,
        justification,
        retroactive: true,
        shipped_without_certification_at: release.shipped_without_certification_at,
        environment: release.environment,
        prior_status: release.status
      },
      tx
    });
  }
  await writeAudit({
    workspaceId: release.workspace_id,
    releaseId: release.id,
    eventType: "OVERRIDE_JUSTIFICATION_ASSESSED",
    actorType: "SYSTEM",
    actorName: "assistive_intelligence",
    details: overrideAssessment,
    tx
  });

  const intelligenceRow = await tx.queryOne(
    "SELECT verdict_json FROM release_intelligence WHERE release_id = $1",
    [release.id]
  );
  const verdictIntelligence = parseJsonObject(intelligenceRow?.verdict_json);
  await enqueuePostVerdictOutbox({
    tx,
    releaseId: release.id,
    workspaceId: release.workspace_id,
    verdictStatus: "CERTIFIED_WITH_OVERRIDE",
    verdictIssuedAt,
    triggerSource: retroactive ? "retroactive_override" : "human_override",
    source: "override",
    failedSignals: Array.isArray(verdictIntelligence.failed_signals)
      ? verdictIntelligence.failed_signals
      : [],
    effectTypes: OVERRIDE_EFFECT_TYPES
  });
  await resolvePendingEscalationsForRelease(tx, {
    workspaceId: release.workspace_id,
    releaseId: release.id,
    releaseStatus: "CERTIFIED_WITH_OVERRIDE",
    trigger: retroactive ? "retroactive_override" : "human_override"
  });
  return { ok: true };
}

/**
 * Apply a human override to an uncertified release. Shared by release override route and escalation inbox.
 */
async function applyReleaseOverride(
  release,
  { approver_type = "PERSON", approver_name, approver_role, justification, metadata = {} },
  options = {}
) {
  if (!release?.id) return { ok: false, statusCode: 404, error: "release_not_found" };

  const validated = validateOverridePayload({ justification, metadata });
  if (!validated.ok) return validated;

  const rejection = overrideRejection(release.status);
  if (rejection) return rejection;

  const retroactive =
    Number(release.shipped_without_certification) === 1 && isProdEnvironment(release.environment);
  const metadataWithRetroactive = retroactive ? { ...metadata, retroactive: true } : metadata;

  const deltaRowsForOverride = await listReleaseDeltas(release.id);
  const regression_signals = deltaRowsForOverride.filter((d) => !d.passed).map((d) => d.signal_id);

  const overrideAssessment = await assessOverrideJustification({
    justification,
    metadata,
    workspaceId: release.workspace_id,
    regression_signals
  });
  const overrideTrace = buildIntelligenceTrace({
    releaseId: release.id,
    workspaceId: release.workspace_id,
    releaseType: release.release_type,
    output: overrideAssessment
  });

  const { tx: outerTx = null, skipSideEffects = false } = options;
  const dbPayload = {
    approver_type,
    approver_name,
    approver_role,
    justification,
    metadataWithRetroactive,
    retroactive,
    overrideAssessment,
    overrideTrace
  };

  const written = outerTx
    ? await applyReleaseOverrideDbWrites(outerTx, release, dbPayload)
    : await transaction((tx) => applyReleaseOverrideDbWrites(tx, release, dbPayload));
  if (!written.ok) return written;

  let overrideCertSig = null;
  if (!skipSideEffects && !outerTx) {
    overrideCertSig = await runOverrideSideEffects(release, overrideAssessment);
  }

  return {
    ok: true,
    release_id: release.id,
    status: "CERTIFIED_WITH_OVERRIDE",
    assistive: { override_assessment: overrideAssessment },
    cert_signature: overrideCertSig
  };
}

module.exports = {
  applyReleaseOverride,
  applyReleaseOverrideDbWrites,
  runOverrideSideEffects,
  OVERRIDE_EFFECT_TYPES,
  overrideRejection,
  validateOverridePayload
};

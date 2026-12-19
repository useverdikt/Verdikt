"use strict";

const { sendError } = require("../lib/apiError");

const crypto = require("crypto");

const { queryAll, run } = require("../database");
const config = require("../config");
const { webhookRateLimit } = require("../middleware/rateLimit");
const { verifyInboundWebhookSignature } = require("../services/inboundWebhookSecrets");
const {
  getGithubLabelTrigger,
  DEFAULT_GITHUB_LABEL_NAME
} = require("../services/githubLabelTrigger");
const {
  consumeInstallState,
  setWorkspaceInstallation,
  fetchInstallationMeta,
  buildSetupRedirectUrl,
  resolveWorkspaceForGithubRepo
} = require("../services/githubApp");
const {
  mapIntegrationSignals,
  releaseVerdictLockedAgainstIngest,
  releaseIngestLockError,
  resolveReleaseForWorkspaceIngest
} = require("../services/domain");
const { openReleaseSession, buildGithubMappings } = require("../services/releaseIdentity");
const { scheduleIntegrationPullForRelease } = require("../services/labelTriggerIntegrationPull");
const { promoteReleaseOnMerge } = require("../services/releaseEnvironment");

/** A merge into one of these base branches ships to production. */
const PROD_BASE_BRANCHES = new Set(["main", "master", "production", "prod"]);
const { commitShaMatches } = require("../lib/releaseIngestPick");
const { ingestIntegrationSignals, resolveIntegrationIdempotencyKey } = require("../services/signalIngest");
const {
  replayDuplicateSignalIngestIfPresent
} = require("../services/signalIngestIdempotency");
const { ackGitHubWebhookFailure } = require("../lib/githubWebhookAck");
const {
  deriveAuthorProvenanceFromGithubPr,
  normalizeAuthorProvenance,
  buildSignalProvenance
} = require("../lib/provenance");
const { validateSignalEvidence } = require("../lib/evidenceValidity");
const {
  buildReleaseRiskProfile,
  parseReleaseRiskProfile,
  parseWorkspaceRiskRules
} = require("../lib/riskAdaptiveSignals");
const { getWorkspacePolicy } = require("../services/workspaceConfig");

const {
  AI_SIGNAL_DEFINITIONS,
  SECURITY_SIGNAL_IDS,
  DEFAULT_COLLECTION_WINDOW_MINUTES,
  GITHUB_WEBHOOK_SECRET
} = config;

function timingSafeHexEq(aHex, bHex) {
  try {
    const a = Buffer.from(String(aHex || ""), "hex");
    const b = Buffer.from(String(bHex || ""), "hex");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function prHasLabel(payload, labelName) {
  const labels = payload?.pull_request?.labels || [];
  return labels.some((row) => String(row?.name || "").trim() === labelName);
}

async function openCertWindowFromGithubPr(req, res, payload, { sourceAction }) {
  const owner = payload?.repository?.owner?.login;
  const repo = payload?.repository?.name;
  const prNumber = payload?.pull_request?.number;
  const commitSha = String(payload?.pull_request?.head?.sha || "").trim();
  const branch = String(payload?.pull_request?.head?.ref || "").trim();
  if (!owner || !repo || !prNumber || !commitSha) {
    return sendError(res, req, 400, "Missing required pull_request payload fields");
  }

  let workspaceId = await resolveWorkspaceForGithubRepo(owner, repo);
  if (!workspaceId) return res.json({ ok: true, ignored: "repo_not_connected" });
  const triggerCfg = await getGithubLabelTrigger(workspaceId);
  const configuredLabel = String(triggerCfg?.label_name || DEFAULT_GITHUB_LABEL_NAME).trim();
  const triggerEnabled = triggerCfg?.enabled === true;
  if (!triggerEnabled) return res.json({ ok: true, ignored: "label_trigger_disabled", workspace_id: workspaceId });

  const appliedLabel = String(payload?.label?.name || "").trim();
  if (sourceAction === "labeled") {
    if (appliedLabel !== configuredLabel) {
      return res.json({
        ok: true,
        ignored: "label_mismatch",
        expected_label: configuredLabel,
        received_label: appliedLabel
      });
    }
  } else if (!prHasLabel(payload, configuredLabel)) {
    return res.json({ ok: true, ignored: "label_not_present", expected_label: configuredLabel });
  }

  const labelName = sourceAction === "labeled" ? appliedLabel : configuredLabel;
  const legacyReleaseRef = `pr/${prNumber}@${commitSha.slice(0, 8)}`;
  const prTitle = String(payload?.pull_request?.title || "").replace(/\s+/g, " ").trim();
  const titledWithPr = prTitle ? `${prTitle} (#${prNumber})` : "";
  const releaseRef = titledWithPr ? titledWithPr.slice(0, 180) : legacyReleaseRef;
  const releaseType = classifyGithubReleaseType(payload, "model_update");
  const triggerMode = sourceAction === "synchronize" ? "github_synchronize" : "github_label";
  const wsPolicy = await getWorkspacePolicy(workspaceId);
  const prChangedFiles = Array.isArray(payload?.changed_files)
    ? payload.changed_files
    : Array.isArray(payload?.pull_request?.files)
      ? payload.pull_request.files
      : [];
  const prRiskProfile = buildReleaseRiskProfile({
    changedFiles: prChangedFiles,
    labels: payload?.pull_request?.labels || [],
    releaseType,
    customRules: parseWorkspaceRiskRules(wsPolicy)
  });
  const out = await openReleaseSession({
    workspaceId,
    version: releaseRef,
    releaseRef,
    releaseType,
    environment: "pre-prod",
    source: "github_label",
    mappings: buildGithubMappings({
      owner,
      repo,
      branch,
      pr_url: payload?.pull_request?.html_url || null
    }),
    aiContext: {
      trigger_mode: triggerMode,
      label: labelName,
      pr_title: prTitle || null,
      legacy_release_ref: legacyReleaseRef,
      release_type_auto: releaseType
    },
    collectionWindowMinutes: DEFAULT_COLLECTION_WINDOW_MINUTES,
    commitSha,
    prNumber,
    githubOwner: owner,
    githubRepo: repo,
    githubBranch: branch,
    authorProvenance: deriveAuthorProvenanceFromGithubPr(payload),
    riskProfile: prRiskProfile
  });

  if (out.reused) {
    // A redelivered label on a release whose verdict is locked must not re-pull
    // integrations (the ingest would be rejected and only adds audit noise).
    const locked = releaseVerdictLockedAgainstIngest(out.release);
    if (!locked) {
      scheduleIntegrationPullForRelease(out.release, { requestId: req.requestId, trigger: "github_label" });
    }
    return res.status(200).json({
      ok: true,
      reused: true,
      release_id: out.release?.id || null,
      integration_pull: locked ? "skipped_verdict_locked" : "scheduled"
    });
  }
  console.log(`[${req.requestId}] github ${triggerMode}`, {
    workspace_id: workspaceId,
    repo: `${owner}/${repo}`,
    pr_number: prNumber,
    release_id: out.release?.id
  });
  scheduleIntegrationPullForRelease(out.release, { requestId: req.requestId, trigger: "github_label" });
  return res.status(201).json({
    ok: true,
    release_id: out.release?.id || null,
    workspace_id: workspaceId,
    trigger: triggerMode
  });
}

function verifyGitHubWebhookSignature(req) {
  if (!GITHUB_WEBHOOK_SECRET) return false;
  const signature = req.headers["x-hub-signature-256"];
  if (typeof signature !== "string" || !signature.startsWith("sha256=")) return false;
  const rawBody = req.rawBody || "";
  if (!rawBody) return false;
  const expected = crypto.createHmac("sha256", GITHUB_WEBHOOK_SECRET).update(rawBody).digest("hex");
  return timingSafeHexEq(expected, signature.slice("sha256=".length));
}

const { classifyGithubReleaseType } = require("../services/githubReleaseClassification");

module.exports = function registerWebhookRoutes(app) {
app.get("/api/hooks/github/setup", async (req, res, next) => {
  try {
    const state = typeof req.query.state === "string" ? req.query.state.trim() : "";
    const installationId = Number(req.query.installation_id || 0);
    if (!state || !Number.isFinite(installationId) || installationId <= 0) {
      return sendError(res, req, 400, "state and installation_id are required");
    }
    const installState = await consumeInstallState(state);
    if (!installState) {
      return sendError(res, req, 400, "invalid or expired state");
    }
    let meta = null;
    try {
      meta = await fetchInstallationMeta(installationId);
    } catch (_) {}
    await setWorkspaceInstallation(installState.workspace_id, installationId, {
      accountLogin: meta?.account?.login || null,
      accountType: meta?.account?.type || null,
      userId: installState.user_id || null
    });
    const redirectUrl = buildSetupRedirectUrl({ github: "connected" });
    if (!redirectUrl) {
      return res.json({ ok: true, workspace_id: installState.workspace_id, installation_id: installationId });
    }
    return res.redirect(302, redirectUrl);
  } catch (e) {
    next(e);
  }
});

app.post("/api/hooks/github", webhookRateLimit, async (req, res, _next) => {
  try {
    if (!GITHUB_WEBHOOK_SECRET) {
      return sendError(res, req, 503, "GitHub webhook not configured on server");
    }
    if (!verifyGitHubWebhookSignature(req)) {
      return sendError(res, req, 401, "Invalid GitHub webhook signature");
    }

    const event = String(req.headers["x-github-event"] || "");
    if (event === "ping") return res.json({ ok: true, event: "ping" });
    if (event !== "pull_request") return res.json({ ok: true, ignored: `event:${event}` });

    const payload = req.body || {};

    // ── PR merged → promote matching release environment to prod ─────────────
    if (payload.action === "closed" && payload.pull_request?.merged === true) {
      const owner = payload?.repository?.owner?.login;
      const repo = payload?.repository?.name;
      const prNumber = payload?.pull_request?.number;
      const baseBranch = String(payload?.pull_request?.base?.ref || "").trim();
      const isMainBranch = PROD_BASE_BRANCHES.has(baseBranch.toLowerCase());
      if (!owner || !repo || !prNumber) {
        return res.json({ ok: true, ignored: "merge_missing_fields" });
      }
      let workspaceId = await resolveWorkspaceForGithubRepo(owner, repo);
      if (!workspaceId) return res.json({ ok: true, ignored: "repo_not_connected" });

      // A release is one per workspace + commit, so the merged head commit may
      // belong to a release opened from a different PR in the same repo.
      const mergeHeadSha = String(payload?.pull_request?.head?.sha || "").trim();
      const matched = await queryAll(
        `SELECT * FROM releases
          WHERE workspace_id = $1
            AND (
                  pr_number = $2
               OR ($3 <> '' AND commit_sha IS NOT NULL
                   AND (github_repo IS NULL OR (LOWER(github_owner) = LOWER($4) AND LOWER(github_repo) = LOWER($5)))
                   AND (LOWER(commit_sha) = LOWER($3)
                        OR (LENGTH(commit_sha) >= 7 AND starts_with(LOWER($3), LOWER(commit_sha)))))
                )
          ORDER BY created_at DESC`,
        [workspaceId, prNumber, mergeHeadSha, owner, repo]
      );
      if (!matched.length) return res.json({ ok: true, ignored: "no_matching_release", pr_number: prNumber });

      const toPromote = mergeHeadSha
        ? matched.filter((rel) => rel.commit_sha && commitShaMatches(rel.commit_sha, mergeHeadSha))
        : matched;
      if (!toPromote.length) {
        return res.json({
          ok: true,
          ignored: "no_matching_sha",
          pr_number: prNumber,
          commit_sha: mergeHeadSha || null
        });
      }

      const newEnv = isMainBranch ? "prod" : baseBranch;
      let promoted = 0;
      let alreadyPromoted = 0;
      let shippedWithoutCertification = 0;
      for (const rel of toPromote) {
        const result = await promoteReleaseOnMerge(rel, {
          workspaceId,
          prNumber,
          baseBranch,
          newEnv,
          isMainBranch
        });
        if (result.promoted) promoted++;
        else alreadyPromoted++;
        if (result.shipped_without_certification) shippedWithoutCertification++;
      }
      console.log(`[${req.requestId}] github merge promotion`, {
        workspace_id: workspaceId,
        pr_number: prNumber,
        releases_promoted: promoted,
        releases_already_promoted: alreadyPromoted,
        shipped_without_certification: shippedWithoutCertification,
        new_environment: newEnv
      });
      return res.json({
        ok: true,
        promoted,
        already_promoted: alreadyPromoted,
        shipped_without_certification: shippedWithoutCertification,
        environment: newEnv,
        pr_number: prNumber
      });
    }

    if (payload.action === "synchronize") {
      return await openCertWindowFromGithubPr(req, res, payload, { sourceAction: "synchronize" });
    }

    if (payload.action !== "labeled") return res.json({ ok: true, ignored: `action:${payload.action || "unknown"}` });
    return await openCertWindowFromGithubPr(req, res, payload, { sourceAction: "labeled" });
  } catch (e) {
    return ackGitHubWebhookFailure(req, res, e);
  }
});

app.post("/api/workspaces/:workspaceId/integrations/evals", webhookRateLimit, async (req, res, next) => {
  try {
  if (!(await verifyInboundWebhookSignature(req, req.params.workspaceId))) {
    return sendError(res, req, 401, "Invalid webhook signature");
  }
  const {
    provider = "generic",
    payload = {},
    source,
    release_id,
    release_ref,
    version,
    commit_sha,
    pr_number,
    github_owner,
    github_repo
  } = req.body || {};
  const release = await resolveReleaseForWorkspaceIngest(req.params.workspaceId, {
    release_id,
    release_ref,
    version,
    commit_sha,
    pr_number,
    github_owner,
    github_repo
  });
  if (!release) {
    return sendError(res, req, 404, "release not found for workspace", {
      details: {
        hint: "provide release_id, commit_sha (+ optional pr_number/repo), release_ref, or version"
      }
    });
  }
  const mapped = mapIntegrationSignals(provider, payload);
  const evalValidity = validateSignalEvidence({ release, body: req.body, mapperResult: mapped });
  if (!evalValidity.ok) {
    return sendError(res, req, evalValidity.statusCode, evalValidity.code, {
      message: evalValidity.message,
      details: evalValidity.details
    });
  }
  const mappedSignalIds = Object.keys(mapped.signals);
  const ingestSource = typeof source === "string" && source.trim() ? source.trim() : `integration:${String(provider)}`;
  const idempotencyKey = resolveIntegrationIdempotencyKey(req, [
    req.headers["x-github-delivery"]
  ]);
  const duplicate = mappedSignalIds.length
    ? await replayDuplicateSignalIngestIfPresent(release, ingestSource, idempotencyKey)
    : null;
  if (duplicate) {
    return res.json({
      ...duplicate,
      inserted_count: 0,
      integration: {
        provider: String(provider),
        mapped_signal_ids: mappedSignalIds,
        ingest_mode: "workspace_webhook"
      }
    });
  }
  if (releaseVerdictLockedAgainstIngest(release)) {
    return sendError(res, req, 409, releaseIngestLockError(release), {
      details: {
        status: release.status,
        release_id: release.id,
        environment: release.environment || null
      }
    });
  }
  if (!mappedSignalIds.length) {
    return sendError(res, req, 400, "no supported numeric signals found in payload", {
      details: {
        supported_signal_ids: Object.keys(AI_SIGNAL_DEFINITIONS).concat(
          ["p95latency", "p99latency"],
          SECURITY_SIGNAL_IDS
        )
      }
    });
  }
  const out = await ingestIntegrationSignals({
    release,
    mappedSignals: mapped.signals,
    source: ingestSource,
    idempotencyKey,
    provenance: buildSignalProvenance({
      source: ingestSource,
      verifierType: "signed_webhook",
      provider: String(provider),
      validityMeta: evalValidity.validityMeta
    }),
    auditDetails: {
      provider: String(provider),
      ingest_mode: "workspace_webhook",
      ...(mapped.mapper_meta ? { mapper_meta: mapped.mapper_meta } : {})
    }
  });
  return res.json({
    ...out,
    integration: {
      provider: String(provider),
      mapped_signal_ids: mappedSignalIds,
      ingest_mode: "workspace_webhook",
      ...(mapped.mapper_meta ? { mapper_meta: mapped.mapper_meta } : {})
    }
  });
  } catch (e) {
    next(e);
  }
});

app.post("/api/workspaces/:workspaceId/integrations/ci", webhookRateLimit, async (req, res, next) => {
  try {
    if (!(await verifyInboundWebhookSignature(req, req.params.workspaceId))) {
      return sendError(res, req, 401, "Invalid webhook signature");
    }

    const {
      commit_sha,
      pr_number,
      repo_owner,
      repo_name,
      github_branch,
      signals,
      provider = "ci",
      payload,
      sarif,
      dependency_audit,
      api_diff,
      changed_files,
      labels,
      release_id,
      release_ref,
      version,
      source = "ci_webhook"
    } = req.body || {};

    const sha = typeof commit_sha === "string" ? commit_sha.trim() : null;
    if (!release_id && !sha) {
      return sendError(res, req, 400, "commit_sha or release_id is required");
    }
    const hasStructuredPayload =
      payload !== undefined || sarif !== undefined || dependency_audit !== undefined || api_diff !== undefined;
    if (signals !== undefined && (!signals || typeof signals !== "object" || Array.isArray(signals))) {
      return sendError(res, req, 400, "signals must be an object of signal_id -> numeric value");
    }
    if (signals === undefined && !hasStructuredPayload) {
      return sendError(res, req, 400, "signals or structured payload (payload, sarif, dependency_audit, api_diff) is required");
    }

    let release = await resolveReleaseForWorkspaceIngest(req.params.workspaceId, {
      release_id,
      release_ref,
      version,
      commit_sha: sha,
      pr_number,
      github_owner: repo_owner,
      github_repo: repo_name
    });

    if (!release && sha) {
      const ref = release_ref || version || `ci@${sha.slice(0, 8)}`;
      const ciPolicy = await getWorkspacePolicy(req.params.workspaceId);
      const ciRiskProfile = buildReleaseRiskProfile({
        changedFiles: Array.isArray(changed_files) ? changed_files : [],
        labels: Array.isArray(labels) ? labels : [],
        releaseType: "model_update",
        customRules: parseWorkspaceRiskRules(ciPolicy)
      });
      const opened = await openReleaseSession({
        workspaceId: req.params.workspaceId,
        version: version || ref,
        releaseRef: ref,
        releaseType: "model_update",
        environment: "pre-prod",
        source: "ci_webhook",
        mappings: buildGithubMappings({
          owner: repo_owner,
          repo: repo_name,
          branch: github_branch
        }),
        aiContext: { trigger_mode: "ci_webhook" },
        commitSha: sha,
        prNumber: pr_number,
        githubOwner: repo_owner,
        githubRepo: repo_name,
        githubBranch: github_branch,
        authorProvenance: normalizeAuthorProvenance({
          author_type: "ci",
          actor_name: "ci_webhook",
          source: "ci_webhook"
        }),
        riskProfile: ciRiskProfile,
        auditEventType: "RELEASE_TRIGGERED",
        auditActorName: "ci_webhook"
      });
      release = opened.release;
    }

    if (!release) {
      return sendError(res, req, 404, "release not found for workspace", {
        details: {
          hint: "apply verdikt:rc label first or provide matching commit_sha/pr_number/repo"
        }
      });
    }
    if (
      release.status === "COLLECTING" &&
      (Array.isArray(changed_files) || Array.isArray(labels))
    ) {
      const existingProfile = parseReleaseRiskProfile(release) || {};
      const ciPolicy = await getWorkspacePolicy(req.params.workspaceId);
      const mergedProfile = buildReleaseRiskProfile({
        changedFiles: [
          ...(Array.isArray(existingProfile.changed_files) ? existingProfile.changed_files : []),
          ...(Array.isArray(changed_files) ? changed_files : [])
        ],
        labels: [
          ...(Array.isArray(existingProfile.labels) ? existingProfile.labels : []),
          ...(Array.isArray(labels) ? labels : [])
        ],
        releaseType: release.release_type || existingProfile.release_type || null,
        customRules: parseWorkspaceRiskRules(ciPolicy)
      });
      const serialized = JSON.stringify(mergedProfile);
      await run("UPDATE releases SET risk_profile_json = $1 WHERE id = $2 AND status = 'COLLECTING'", [
        serialized,
        release.id
      ]);
      release = { ...release, risk_profile_json: serialized };
    }
    const structuredMapped = payload !== undefined ? mapIntegrationSignals(provider, payload) : { signals: {} };
    const ciMapped = mapIntegrationSignals("ci", {
      ...(signals ? { signals } : {}),
      ...(sarif !== undefined ? { sarif } : {}),
      ...(dependency_audit !== undefined ? { dependency_audit } : {}),
      ...(api_diff !== undefined ? { api_diff } : {})
    });
    const combinedInvalid = structuredMapped.invalid ? structuredMapped : ciMapped.invalid ? ciMapped : null;
    const mapperMeta = structuredMapped.mapper_meta || ciMapped.mapper_meta || null;
    const ciValidity = validateSignalEvidence({
      release,
      body: req.body,
      mapperResult: combinedInvalid || { mapper_meta: mapperMeta }
    });
    if (!ciValidity.ok) {
      return sendError(res, req, ciValidity.statusCode, ciValidity.code, {
        message: ciValidity.message,
        details: ciValidity.details
      });
    }
    const mergedSignals = { ...structuredMapped.signals, ...ciMapped.signals };
    const mappedSignalIds = Object.keys(mergedSignals);
    const ingestSource = typeof source === "string" && source.trim() ? source.trim() : "ci_webhook";
    const idempotencyKey = resolveIntegrationIdempotencyKey(req, [
      req.headers["x-github-delivery"]
    ]);
    const duplicate = mappedSignalIds.length
      ? await replayDuplicateSignalIngestIfPresent(release, ingestSource, idempotencyKey)
      : null;
    if (duplicate) {
      return res.json({
        ...duplicate,
        inserted_count: 0,
        release_id: release.id,
        integration: {
          provider: String(provider),
          mapped_signal_ids: mappedSignalIds,
          ingest_mode: "ci_webhook",
          ...(mapperMeta ? { mapper_meta: mapperMeta } : {})
        }
      });
    }
    if (releaseVerdictLockedAgainstIngest(release)) {
      return sendError(res, req, 409, releaseIngestLockError(release), {
        details: {
          status: release.status,
          release_id: release.id,
          environment: release.environment || null
        }
      });
    }
    if (!mappedSignalIds.length) {
      return sendError(res, req, 400, "no supported numeric signals found in payload", {
        details: {
          supported_signal_ids: Object.keys(AI_SIGNAL_DEFINITIONS).concat(
            ["p95latency", "p99latency", "smoke", "e2e_regression"],
            SECURITY_SIGNAL_IDS
          )
        }
      });
    }
    const out = await ingestIntegrationSignals({
      release,
      mappedSignals: mergedSignals,
      source: ingestSource,
      idempotencyKey,
      provenance: buildSignalProvenance({
        source: ingestSource,
        verifierType: "signed_webhook",
        provider: "ci",
        validityMeta: ciValidity.validityMeta
      }),
      auditDetails: {
        provider: String(provider),
        ingest_mode: "ci_webhook",
        commit_sha: sha,
        pr_number: pr_number ?? null,
        repo: repo_owner && repo_name ? `${repo_owner}/${repo_name}` : null,
        ...(mapperMeta ? { mapper_meta: mapperMeta } : {})
      }
    });
    return res.json({
      ...out,
      release_id: release.id,
      integration: {
        provider: String(provider),
        mapped_signal_ids: mappedSignalIds,
        ingest_mode: "ci_webhook",
        ...(mapperMeta ? { mapper_meta: mapperMeta } : {})
      }
    });
  } catch (e) {
    next(e);
  }
});
};

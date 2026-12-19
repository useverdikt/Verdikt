"use strict";

/**
 * Author vs. Verifier provenance normalization, derivation, and summary.
 * Pure helpers (no DB access) shared across release creation, signal ingest,
 * frozen certification snapshots, cert bundles, gate payloads, and public records.
 */

const { classifySignalSource } = require("../services/evidenceQuality");

const AUTHOR_TYPES = new Set(["human", "agent", "bot", "ci", "unknown"]);
const VERIFIER_TYPES = new Set([
  "integration_pull",
  "signed_webhook",
  "agent_api_key",
  "human_session",
  "simulator",
  "csv_import",
  "unknown"
]);

const CODING_AGENT_LOGIN_HINTS = [
  "cursor",
  "devin",
  "claude",
  "copilot",
  "codex",
  "openhands",
  "sweep",
  "aider",
  "factory"
];

function cleanStr(val, maxLen = 160) {
  if (val == null) return null;
  const s = String(val).trim();
  if (!s) return null;
  return s.slice(0, maxLen);
}

function parseJsonSafe(raw) {
  if (!raw) return null;
  if (typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeAuthorType(raw, fallback = "unknown") {
  const s = String(raw || "").trim().toLowerCase();
  return AUTHOR_TYPES.has(s) ? s : fallback;
}

function normalizeVerifierType(raw, fallback = "unknown") {
  const s = String(raw || "").trim().toLowerCase();
  return VERIFIER_TYPES.has(s) ? s : fallback;
}

/**
 * Normalize an author provenance object to a compact, bounded shape.
 */
function normalizeAuthorProvenance(input, defaults = {}) {
  const src = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const base = defaults && typeof defaults === "object" ? defaults : {};

  const author_type = normalizeAuthorType(src.author_type ?? base.author_type, "unknown");
  const out = {
    author_type,
    actor_id: cleanStr(src.actor_id ?? base.actor_id, 160),
    actor_name: cleanStr(src.actor_name ?? base.actor_name, 160),
    agent_session_id: cleanStr(src.agent_session_id ?? base.agent_session_id, 120),
    agent_name: cleanStr(src.agent_name ?? base.agent_name, 120),
    agent_model: cleanStr(src.agent_model ?? base.agent_model, 120),
    source: cleanStr(src.source ?? base.source, 64) || "unknown"
  };
  const openedBy = cleanStr(src.opened_by_user_id ?? base.opened_by_user_id, 160);
  if (openedBy) out.opened_by_user_id = openedBy;
  const ghType = cleanStr(src.github_user_type ?? base.github_user_type, 64);
  if (ghType) out.github_user_type = ghType;
  return out;
}

/**
 * Derive authoritative author provenance from request auth + optional caller metadata.
 * An agent API key cannot claim author_type = "human".
 */
function deriveAuthorProvenanceFromAuth(auth, explicitInput = null) {
  const explicit =
    explicitInput && typeof explicitInput === "object" && !Array.isArray(explicitInput)
      ? explicitInput
      : {};

  if (auth?.authType === "api_key") {
    return normalizeAuthorProvenance(
      {
        agent_name: explicit.agent_name,
        agent_model: explicit.agent_model,
        actor_name: explicit.actor_name
      },
      {
        author_type: "agent",
        actor_id: auth.apiKeyId || null,
        actor_name: auth.apiKeyName || "agent_runtime",
        agent_session_id: auth.agentSessionId || null,
        source: "agent"
      }
    );
  }

  const declaredType = explicit.author_type ? normalizeAuthorType(explicit.author_type, "human") : "human";
  return normalizeAuthorProvenance(
    {
      author_type: declaredType,
      agent_name: explicit.agent_name,
      agent_model: explicit.agent_model,
      agent_session_id: explicit.agent_session_id,
      actor_name: explicit.actor_name
    },
    {
      author_type: "human",
      actor_id: auth?.sub || null,
      actor_name: auth?.email || "release_owner",
      opened_by_user_id: declaredType !== "human" ? auth?.sub || null : null,
      source: "manual"
    }
  );
}

/**
 * Derive author provenance from a GitHub pull_request webhook payload.
 */
function deriveAuthorProvenanceFromGithubPr(payload) {
  const login = cleanStr(payload?.pull_request?.user?.login, 120);
  const ghType = cleanStr(payload?.pull_request?.user?.type, 40);
  const lowerLogin = String(login || "").toLowerCase();
  const isCodingAgent = CODING_AGENT_LOGIN_HINTS.some((hint) => lowerLogin.includes(hint));
  const isBot = String(ghType || "").toLowerCase() === "bot" || lowerLogin.endsWith("[bot]");

  let author_type = "human";
  if (isCodingAgent) author_type = "agent";
  else if (isBot) author_type = "bot";
  else if (!login) author_type = "unknown";

  return normalizeAuthorProvenance({
    author_type,
    actor_id: login ? `github:${login}` : null,
    actor_name: login || null,
    agent_name: isCodingAgent ? login : null,
    github_user_type: ghType || null,
    source: "github_label"
  });
}

function parseReleaseAuthorProvenance(releaseRow) {
  const parsed = parseJsonSafe(releaseRow?.author_provenance_json);
  if (parsed) return normalizeAuthorProvenance(parsed);
  // Graceful fallback for legacy releases created before migration 051
  const trigger = String(releaseRow?.trigger_source || "").trim().toLowerCase();
  if (trigger === "agent") return normalizeAuthorProvenance({ author_type: "agent", source: "agent" });
  if (trigger === "ci_webhook") return normalizeAuthorProvenance({ author_type: "ci", source: "ci_webhook" });
  if (trigger === "manual") return normalizeAuthorProvenance({ author_type: "human", source: "manual" });
  if (trigger === "github_label") return normalizeAuthorProvenance({ author_type: "unknown", source: "github_label" });
  return normalizeAuthorProvenance({ author_type: "unknown", source: trigger || "unknown" });
}

/**
 * Build verifier provenance for an incoming signal write.
 */
function buildSignalProvenance({
  source = null,
  auth = null,
  verifierType = null,
  provider = null,
  validityMeta = null
} = {}) {
  const srcStr = cleanStr(source, 120) || "manual";
  const lowerSrc = srcStr.toLowerCase();
  const evidence_tier = classifySignalSource(srcStr);

  let resolvedVerifier = verifierType ? normalizeVerifierType(verifierType, "unknown") : null;
  if (!resolvedVerifier) {
    if (lowerSrc.startsWith("pulled:")) resolvedVerifier = "integration_pull";
    else if (lowerSrc.startsWith("simulator:")) resolvedVerifier = "simulator";
    else if (lowerSrc.startsWith("csv:")) resolvedVerifier = "csv_import";
    else if (auth?.authType === "api_key") resolvedVerifier = "agent_api_key";
    else if (auth && auth.sub) resolvedVerifier = "human_session";
    else if (lowerSrc.includes("webhook")) resolvedVerifier = "signed_webhook";
    else resolvedVerifier = "unknown";
  }

  let actor_type = "SYSTEM";
  let actor_id = null;
  let actor_name = srcStr;
  let api_key_id = null;
  let agent_session_id = null;

  if (resolvedVerifier === "agent_api_key" || auth?.authType === "api_key") {
    actor_type = "AGENT";
    api_key_id = cleanStr(auth?.apiKeyId, 160);
    actor_id = api_key_id;
    actor_name = cleanStr(auth?.apiKeyName, 160) || "agent_runtime";
    agent_session_id = cleanStr(auth?.agentSessionId, 120);
  } else if (resolvedVerifier === "human_session" && auth?.sub) {
    actor_type = "USER";
    actor_id = cleanStr(auth.sub, 160);
    actor_name = cleanStr(auth.email, 160) || "user";
  } else if (resolvedVerifier === "signed_webhook") {
    actor_type = "SYSTEM";
    actor_id = provider ? `webhook:${cleanStr(provider, 64)}` : "webhook:ci";
    actor_name = srcStr;
  } else if (resolvedVerifier === "integration_pull") {
    actor_type = "SYSTEM";
    actor_id = srcStr;
    actor_name = srcStr;
  }

  const validity = validityMeta && typeof validityMeta === "object" ? validityMeta : {};
  const suppressedResults =
    Number.isInteger(validity.suppressed_results) && validity.suppressed_results > 0
      ? validity.suppressed_results
      : null;

  return {
    verifier_type: resolvedVerifier,
    evidence_tier,
    actor_type,
    actor_id,
    actor_name,
    api_key_id,
    agent_session_id,
    provider: cleanStr(provider, 80),
    source: srcStr,
    ...(cleanStr(validity.evaluated_commit_sha, 64)
      ? { evaluated_commit_sha: cleanStr(validity.evaluated_commit_sha, 64) }
      : {}),
    ...(cleanStr(validity.evaluated_at, 64)
      ? { evaluated_at: cleanStr(validity.evaluated_at, 64) }
      : {}),
    ...(suppressedResults != null ? { suppressed_results: suppressedResults } : {})
  };
}

function parseSignalProvenance(signalRow) {
  const parsed = parseJsonSafe(signalRow?.provenance_json);
  if (parsed) {
    const suppressed =
      Number.isInteger(parsed.suppressed_results) && parsed.suppressed_results > 0
        ? parsed.suppressed_results
        : null;
    return {
      verifier_type: normalizeVerifierType(parsed.verifier_type, "unknown"),
      evidence_tier: parsed.evidence_tier || classifySignalSource(signalRow?.source),
      actor_type: cleanStr(parsed.actor_type, 32) || "SYSTEM",
      actor_id: cleanStr(parsed.actor_id, 160),
      actor_name: cleanStr(parsed.actor_name, 160),
      api_key_id: cleanStr(parsed.api_key_id, 160),
      agent_session_id: cleanStr(parsed.agent_session_id, 120),
      provider: cleanStr(parsed.provider, 80),
      source: cleanStr(parsed.source ?? signalRow?.source, 120) || "manual",
      ...(cleanStr(parsed.evaluated_commit_sha, 64)
        ? { evaluated_commit_sha: cleanStr(parsed.evaluated_commit_sha, 64) }
        : {}),
      ...(cleanStr(parsed.evaluated_at, 64)
        ? { evaluated_at: cleanStr(parsed.evaluated_at, 64) }
        : {}),
      ...(suppressed != null ? { suppressed_results: suppressed } : {})
    };
  }
  return buildSignalProvenance({ source: signalRow?.source || "manual" });
}

/**
 * Determine whether a signal was self-reported by the release author or synthetic (simulator).
 * Integration pulls and HMAC-signed CI/eval webhooks are always independent.
 */
function isSignalSelfReported(authorProvenance, signalProvenance) {
  const sig = signalProvenance || {};
  const auth = authorProvenance || {};
  const vtype = sig.verifier_type || "unknown";

  if (vtype === "integration_pull" || vtype === "signed_webhook") {
    return false;
  }
  if (vtype === "simulator") {
    return true;
  }

  // Same agent session opened release and posted signal
  if (auth.agent_session_id && sig.agent_session_id && auth.agent_session_id === sig.agent_session_id) {
    return true;
  }

  // Same agent API key opened release and posted signal
  const sigKeyId = sig.api_key_id || (vtype === "agent_api_key" ? sig.actor_id : null);
  if (auth.author_type === "agent" && auth.actor_id && sigKeyId && auth.actor_id === sigKeyId) {
    return true;
  }

  // Same human user manually opened release and manually typed the signal
  if (
    auth.author_type === "human" &&
    vtype === "human_session" &&
    auth.actor_id &&
    sig.actor_id &&
    auth.actor_id === sig.actor_id
  ) {
    return true;
  }

  return false;
}

/**
 * Pick latest row per signal_id (highest numeric id wins; last wins if id absent).
 */
function selectLatestSignalRows(signalRows) {
  const map = new Map();
  for (const row of signalRows || []) {
    const id = cleanStr(row?.signal_id, 120);
    if (!id) continue;
    const prev = map.get(id);
    if (!prev) {
      map.set(id, row);
      continue;
    }
    const rowId = Number(row.id);
    const prevId = Number(prev.id);
    if (Number.isFinite(rowId) && Number.isFinite(prevId)) {
      if (rowId > prevId) map.set(id, row);
    } else {
      map.set(id, row);
    }
  }
  return [...map.values()];
}

/**
 * Build frozen or live Author vs. Verifier provenance summary for a release.
 */
function summarizeReleaseProvenance(authorProvenance, signalRows) {
  const author = normalizeAuthorProvenance(authorProvenance);
  const latest = selectLatestSignalRows(signalRows);
  const verifiers = {};

  let independent = 0;
  let verifiedExternal = 0;
  let selfReported = 0;
  let simulator = 0;

  for (const row of latest) {
    const signalId = String(row.signal_id);
    const prov = parseSignalProvenance(row);
    const selfFlag = isSignalSelfReported(author, prov);
    const isExternal = prov.verifier_type === "integration_pull" || prov.verifier_type === "signed_webhook";

    if (prov.verifier_type === "simulator") simulator += 1;
    if (selfFlag) {
      selfReported += 1;
    } else {
      independent += 1;
      if (isExternal) verifiedExternal += 1;
    }

    verifiers[signalId] = {
      ...prov,
      self_reported: selfFlag,
      independent: !selfFlag
    };
  }

  const total = latest.length;
  let independence_status = "unknown";
  if (total > 0) {
    if (selfReported === 0) independence_status = "independent";
    else if (independent === 0) independence_status = "self_reported";
    else independence_status = "mixed";
  }

  return {
    author,
    verifiers,
    summary: {
      total_signals: total,
      independent_signals: independent,
      verified_external_signals: verifiedExternal,
      self_reported_signals: selfReported,
      simulator_signals: simulator,
      independence_status
    }
  };
}

/**
 * Strip private emails / internal user or key IDs before rendering on unauthenticated public cert pages.
 */
function sanitizeProvenanceForPublic(provenance) {
  if (!provenance || typeof provenance !== "object") return null;
  const author = provenance.author || {};
  const verifiersOut = {};
  for (const [signalId, v] of Object.entries(provenance.verifiers || {})) {
    verifiersOut[signalId] = {
      verifier_type: v?.verifier_type || "unknown",
      evidence_tier: v?.evidence_tier || "unknown",
      provider: v?.provider || null,
      self_reported: Boolean(v?.self_reported),
      independent: Boolean(v?.independent),
      ...(v?.evaluated_at ? { evaluated_at: v.evaluated_at } : {}),
      ...(Number.isInteger(v?.suppressed_results) && v.suppressed_results > 0
        ? { suppressed_results: v.suppressed_results }
        : {})
    };
  }
  return {
    author: {
      author_type: author.author_type || "unknown",
      agent_name: author.agent_name || null,
      agent_model: author.agent_model || null,
      source: author.source || "unknown"
    },
    verifiers: verifiersOut,
    summary: provenance.summary || null
  };
}

const EVIDENCE_INDEPENDENCE_MODES = Object.freeze([
  "off",
  "require_independent_verifier",
  "require_external_source"
]);

function normalizeEvidenceIndependenceMode(value) {
  const s = String(value || "").trim().toLowerCase();
  return EVIDENCE_INDEPENDENCE_MODES.includes(s) ? s : "off";
}

/**
 * Evaluate workspace evidence-independence policy against a release's provenance summary.
 * Pure, deterministic, side-effect free.
 *
 * - "off": never blocks (default, backwards compatible).
 * - "require_independent_verifier": blocks when any signal is self-reported or simulator-generated.
 * - "require_external_source": blocks when any signal is not from integration_pull or signed_webhook.
 */
function evaluateEvidenceIndependencePolicy(mode, provenance) {
  const normalizedMode = normalizeEvidenceIndependenceMode(mode);
  if (normalizedMode === "off") {
    return {
      ok: true,
      mode: normalizedMode,
      blocked: false,
      code: null,
      reason: null,
      violating_signal_ids: []
    };
  }

  const verifiers = provenance?.verifiers && typeof provenance.verifiers === "object" ? provenance.verifiers : {};
  const summary = provenance?.summary || {};
  const violating = [];

  if (normalizedMode === "require_independent_verifier") {
    for (const [signalId, v] of Object.entries(verifiers)) {
      if (v?.self_reported || v?.verifier_type === "simulator") {
        violating.push(signalId);
      }
    }
    const blocked =
      violating.length > 0 ||
      Number(summary.self_reported_signals || 0) > 0 ||
      Number(summary.simulator_signals || 0) > 0;
    return {
      ok: !blocked,
      mode: normalizedMode,
      blocked,
      code: blocked ? "self_reported_evidence_blocked" : null,
      reason: blocked
        ? "Workspace policy requires independent verification; self-reported or simulator signals cannot satisfy the merge gate."
        : null,
      violating_signal_ids: violating.sort()
    };
  }

  // normalizedMode === "require_external_source"
  for (const [signalId, v] of Object.entries(verifiers)) {
    const vtype = v?.verifier_type || "unknown";
    if (vtype !== "integration_pull" && vtype !== "signed_webhook") {
      violating.push(signalId);
    }
  }
  const total = Number(summary.total_signals || 0);
  const verifiedExternal = Number(summary.verified_external_signals || 0);
  const blocked = violating.length > 0 || (total > 0 && verifiedExternal < total);
  return {
    ok: !blocked,
    mode: normalizedMode,
    blocked,
    code: blocked ? "external_verifier_required" : null,
    reason: blocked
      ? "Workspace policy requires verified external signal sources (integration pull or HMAC-signed CI/eval webhook)."
      : null,
    violating_signal_ids: violating.sort()
  };
}

module.exports = {
  AUTHOR_TYPES,
  VERIFIER_TYPES,
  EVIDENCE_INDEPENDENCE_MODES,
  normalizeEvidenceIndependenceMode,
  evaluateEvidenceIndependencePolicy,
  normalizeAuthorProvenance,
  deriveAuthorProvenanceFromAuth,
  deriveAuthorProvenanceFromGithubPr,
  parseReleaseAuthorProvenance,
  buildSignalProvenance,
  parseSignalProvenance,
  isSignalSelfReported,
  summarizeReleaseProvenance,
  sanitizeProvenanceForPublic
};

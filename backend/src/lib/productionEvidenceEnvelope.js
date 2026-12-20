"use strict";

/**
 * V2 production evidence envelope.
 *
 * Scoring must not import or read this module. The envelope is additive
 * identity / provenance / timing / consistency metadata around an observation.
 *
 * content_hash establishes consistency with the recorded envelope using
 * deterministic canonical serialisation. It is not independent authenticity,
 * tamper-proof provenance, or a third-party signature.
 */

const crypto = require("node:crypto");

const ENVELOPE_VERSION = 1;
const LEGACY_ENVELOPE_VERSION = 0;
const HASH_ALG = "sha256";

const ENVELOPE_STATUS = Object.freeze({
  OK: "ok",
  LEGACY: "legacy",
  HASH_MISMATCH: "hash_mismatch",
  UNSUPPORTED_VERSION: "unsupported_version",
  CORRUPT: "corrupt"
});

const RESERVED_HTTP_METADATA_KEYS = new Set([
  "envelope",
  "envelope_version",
  "envelope_status",
  "source",
  "attribution",
  "monitoring_start",
  "origin_class",
  "origin_verifiable",
  "content_hash",
  "content_hash_valid",
  "hash_alg",
  "signed",
  "submitter_kind",
  "actor_id",
  "actor_type",
  "actor_name",
  "agent_session_id",
  "submission_mechanism",
  "batch_id",
  "verdikt_authorship_verified",
  "provider_cryptographic_attestation",
  "integrity",
  "integrity_model",
  "provider",
  "observation_id",
  "links"
]);

const PRESENTATION_KEYS = new Set(["integrity", "observation_id", "links", "content_hash_valid", "envelope_status"]);

/**
 * Deterministic JSON: sorted object keys, arrays in given order, no spaces.
 * `undefined` object values are omitted. `null` is retained.
 * `-0` canonicalises as `0` (JSON number form).
 * Independent of audit-chain canonicalisation — do not reuse this for writeAudit.
 */
function canonicalizeForHash(value) {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "number") {
    if (!Number.isFinite(value)) throw new TypeError("canonical envelope values must be finite numbers");
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (type === "boolean") return value ? "true" : "false";
  if (type === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeForHash(item ?? null)).join(",")}]`;
  }
  if (type === "object") {
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
      throw new TypeError("canonical envelope objects must be plain objects");
    }
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    const parts = keys.map((key) => `${JSON.stringify(key)}:${canonicalizeForHash(value[key])}`);
    return `{${parts.join(",")}}`;
  }
  throw new TypeError(`unsupported canonical envelope type: ${type}`);
}

function hashCanonicalEnvelope(body) {
  const canonical = canonicalizeForHash(body);
  const digest = crypto.createHash(HASH_ALG).update(canonical, "utf8").digest("hex");
  return { canonical, digest, content_hash: `${HASH_ALG}:${digest}` };
}

function newObservationBatchId() {
  return `pobsb_${crypto.randomBytes(8).toString("hex")}`;
}

function stripReservedHttpMetadata(metadata) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return {};
  const out = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (RESERVED_HTTP_METADATA_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

function isoOrNull(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
}

function cleanStr(value, maxLen = 160) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;
  return s.slice(0, maxLen);
}

function provenanceFromHttpAuth(auth) {
  if (auth?.authType === "api_key") {
    return {
      source: "api_agent",
      submitter_kind: "agent_api_key",
      actor_type: "AGENT",
      actor_id: cleanStr(auth.apiKeyId, 160),
      actor_name: cleanStr(auth.apiKeyName, 160) || "agent_runtime",
      agent_session_id: cleanStr(auth.agentSessionId, 120),
      submission_mechanism: "http_post",
      origin_class: "self_reported",
      // HTTP metrics are caller-reported. Verdikt verified the authenticated
      // submitter, not the metric origin.
      verdikt_authorship_verified: false,
      provider_cryptographic_attestation: false,
      origin_verifiable: false
    };
  }
  return {
    source: "api_human",
    submitter_kind: "human_session",
    actor_type: "USER",
    actor_id: cleanStr(auth?.sub, 160),
    actor_name: cleanStr(auth?.email, 160) || "user",
    agent_session_id: null,
    submission_mechanism: "http_post",
    origin_class: "self_reported",
    verdikt_authorship_verified: false,
    provider_cryptographic_attestation: false,
    origin_verifiable: false
  };
}

function provenanceFromVcsMonitor(_opts = {}) {
  return {
    source: "vcs_inference",
    submitter_kind: "verdikt_vcs_monitor",
    actor_type: "SYSTEM",
    actor_id: "verdikt_vcs_monitor",
    actor_name: "verdikt_vcs_monitor",
    agent_session_id: null,
    submission_mechanism: "internal_monitor",
    origin_class: "system_generated",
    // Verdikt verified that its monitor wrote this row. This is not
    // cryptographic attestation from GitHub or GitLab.
    verdikt_authorship_verified: true,
    provider_cryptographic_attestation: false,
    origin_verifiable: false
  };
}

function identityFromRelease(release, { signalName, unit, commitSha } = {}) {
  return {
    workspace_id: cleanStr(release?.workspace_id, 160),
    release_id: cleanStr(release?.id, 160),
    commit_sha: cleanStr(commitSha || release?.commit_sha, 64),
    environment: cleanStr(release?.environment, 32),
    github_owner: cleanStr(release?.github_owner, 160),
    github_repo: cleanStr(release?.github_repo, 160),
    github_branch: cleanStr(release?.github_branch, 160),
    pr_number: Number.isInteger(release?.pr_number) ? release.pr_number : null,
    signal_name: cleanStr(signalName, 80),
    unit: cleanStr(unit, 32)
  };
}

function hashedEnvelopeBody({
  batchId,
  identity,
  value,
  provenance,
  observedAt,
  ingestedAt,
  verdictIssuedAt,
  timingValid,
  vcs = null
}) {
  const body = {
    envelope_version: ENVELOPE_VERSION,
    batch_id: batchId,
    identity,
    payload: { value },
    provenance,
    timing: {
      observed_at: isoOrNull(observedAt),
      ingested_at: isoOrNull(ingestedAt),
      verdict_issued_at: isoOrNull(verdictIssuedAt),
      timing_valid: timingValid === true
    }
  };
  if (vcs && typeof vcs === "object") {
    body.vcs = {
      provider: cleanStr(vcs.provider, 32),
      monitoring_start: isoOrNull(vcs.monitoring_start) || vcs.monitoring_start || null,
      attribution: vcs.attribution === "confirmed" ? "confirmed" : vcs.attribution ?? null,
      integrity_model: cleanStr(vcs.integrity_model, 32)
    };
  }
  return body;
}

function buildStoredEnvelope(input) {
  const body = hashedEnvelopeBody(input);
  const { content_hash } = hashCanonicalEnvelope(body);
  return {
    ...body,
    integrity: {
      content_hash,
      hash_alg: HASH_ALG,
      signed: false
    }
  };
}

function hashedBodyFromStoredEnvelope(stored) {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;
  const body = {};
  for (const [key, value] of Object.entries(stored)) {
    if (PRESENTATION_KEYS.has(key)) continue;
    body[key] = value;
  }
  return body;
}

function verifyStoredEnvelope(stored) {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
    return { content_hash_valid: false, envelope_status: ENVELOPE_STATUS.CORRUPT };
  }
  const version = stored.envelope_version;
  if (version !== ENVELOPE_VERSION) {
    return {
      content_hash_valid: false,
      envelope_status: version == null ? ENVELOPE_STATUS.CORRUPT : ENVELOPE_STATUS.UNSUPPORTED_VERSION
    };
  }
  const integrity = stored.integrity;
  const expected = integrity?.content_hash;
  const integrityMetaOk =
    integrity &&
    typeof integrity === "object" &&
    integrity.signed === false &&
    integrity.hash_alg === HASH_ALG &&
    typeof expected === "string" &&
    expected.startsWith(`${HASH_ALG}:`);
  if (!integrityMetaOk) {
    return { content_hash_valid: false, envelope_status: ENVELOPE_STATUS.HASH_MISMATCH };
  }
  try {
    const body = hashedBodyFromStoredEnvelope(stored);
    const actual = hashCanonicalEnvelope(body).content_hash;
    const valid = actual === expected;
    return {
      content_hash_valid: valid,
      envelope_status: valid ? ENVELOPE_STATUS.OK : ENVELOPE_STATUS.HASH_MISMATCH
    };
  } catch {
    return { content_hash_valid: false, envelope_status: ENVELOPE_STATUS.HASH_MISMATCH };
  }
}

function reconstructLegacyEnvelope(row) {
  const meta =
    row?.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
      ? row.metadata
      : null;
  const unit =
    meta?.units && typeof meta.units === "object"
      ? meta.units[row.signal_name] || null
      : null;
  return {
    envelope_version: LEGACY_ENVELOPE_VERSION,
    legacy: true,
    envelope_status: ENVELOPE_STATUS.LEGACY,
    batch_id: row?.batch_id || null,
    identity: {
      workspace_id: row?.workspace_id || null,
      release_id: row?.release_id || null,
      commit_sha: meta?.commit_sha || null,
      environment: null,
      github_owner: null,
      github_repo: null,
      github_branch: null,
      pr_number: null,
      signal_name: row?.signal_name || null,
      unit
    },
    payload: { value: row?.value },
    provenance: {
      source: row?.source || null,
      submitter_kind: null,
      origin_class: "legacy_unspecified",
      verdikt_authorship_verified: false,
      provider_cryptographic_attestation: false,
      origin_verifiable: false
    },
    timing: {
      observed_at: isoOrNull(row?.observed_at),
      ingested_at: isoOrNull(row?.created_at),
      verdict_issued_at: null,
      timing_valid: null
    },
    integrity: {
      content_hash: null,
      hash_alg: null,
      signed: false,
      content_hash_valid: null
    }
  };
}

function parseStoredEnvelope(row) {
  const raw = row?.envelope_json;
  // Only SQL NULL is a historical V0 row. Empty strings and malformed values
  // are corrupt, not legacy.
  if (raw == null) return { kind: "absent" };
  if (raw === "") return { kind: "corrupt" };
  if (typeof raw === "object" && !Array.isArray(raw)) return { kind: "parsed", stored: raw };
  if (typeof raw !== "string") return { kind: "corrupt" };
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { kind: "parsed", stored: parsed };
    }
    return { kind: "corrupt" };
  } catch {
    return { kind: "corrupt" };
  }
}

function observationIdString(id) {
  if (id == null || id === "") return null;
  return String(id);
}

function isRestrictedObservationReader(auth) {
  if (!auth) return true;
  if (auth.authType === "api_key") return true;
  if (auth.crossWorkspaceViewer === true) return true;
  return auth.role === "viewer" || auth.role === "engineer";
}

function looksLikeEmail(value) {
  return typeof value === "string" && value.includes("@");
}

/**
 * Redact caller-visible identity after hash verification.
 * Stored envelope_json keeps the authenticated identity.
 */
function redactEnvelopeForCaller(envelope, auth) {
  if (!envelope || typeof envelope !== "object") return envelope;
  const provenance = envelope.provenance && typeof envelope.provenance === "object" ? { ...envelope.provenance } : envelope.provenance;
  if (provenance && typeof provenance === "object") {
    if (looksLikeEmail(provenance.actor_name)) provenance.actor_name = null;
    if (isRestrictedObservationReader(auth)) {
      provenance.actor_id = null;
      provenance.actor_name = null;
      provenance.agent_session_id = null;
    }
  }
  return { ...envelope, provenance };
}

function presentCorruptEnvelope(row) {
  return {
    envelope_version: null,
    legacy: false,
    envelope_status: ENVELOPE_STATUS.CORRUPT,
    batch_id: row?.batch_id || null,
    identity: {
      workspace_id: row?.workspace_id || null,
      release_id: row?.release_id || null,
      signal_name: row?.signal_name || null
    },
    payload: { value: row?.value },
    provenance: {
      source: row?.source || null,
      origin_class: null,
      verdikt_authorship_verified: false,
      provider_cryptographic_attestation: false,
      origin_verifiable: false
    },
    integrity: {
      content_hash: null,
      hash_alg: null,
      signed: false,
      content_hash_valid: false
    }
  };
}

function presentEnvelope(row, { auth = null } = {}) {
  const parsed = parseStoredEnvelope(row);
  let envelope;
  if (parsed.kind === "absent") {
    envelope = reconstructLegacyEnvelope(row);
  } else if (parsed.kind === "corrupt") {
    envelope = presentCorruptEnvelope(row);
  } else {
    const stored = parsed.stored;
    const verified = verifyStoredEnvelope(stored);
    const storedIntegrity = stored.integrity && typeof stored.integrity === "object" ? stored.integrity : {};
    const verifiedOk = verified.envelope_status === ENVELOPE_STATUS.OK;
    envelope = {
      ...stored,
      envelope_status: verified.envelope_status,
      integrity: {
        content_hash: typeof storedIntegrity.content_hash === "string" ? storedIntegrity.content_hash : null,
        // Presentation never echoes tampered signing metadata. V2 envelopes are
        // unsigned SHA-256 consistency hashes, not signatures.
        hash_alg: verifiedOk ? HASH_ALG : null,
        signed: false,
        content_hash_valid: verified.content_hash_valid
      }
    };
  }
  const presented = {
    ...envelope,
    observation_id: observationIdString(row?.id ?? envelope.observation_id)
  };
  return redactEnvelopeForCaller(presented, auth);
}

function observationResponseLinks(releaseId) {
  const id = cleanStr(releaseId, 160);
  if (!id) return { release: null, observations: null };
  const encoded = encodeURIComponent(id);
  return {
    release: `/releases?release=${encoded}`,
    observations: `/api/releases/${encoded}/production-signals`
  };
}

module.exports = {
  ENVELOPE_VERSION,
  LEGACY_ENVELOPE_VERSION,
  HASH_ALG,
  ENVELOPE_STATUS,
  RESERVED_HTTP_METADATA_KEYS,
  canonicalizeForHash,
  hashCanonicalEnvelope,
  newObservationBatchId,
  stripReservedHttpMetadata,
  provenanceFromHttpAuth,
  provenanceFromVcsMonitor,
  identityFromRelease,
  buildStoredEnvelope,
  hashedBodyFromStoredEnvelope,
  verifyStoredEnvelope,
  reconstructLegacyEnvelope,
  presentEnvelope,
  redactEnvelopeForCaller,
  observationResponseLinks,
  observationIdString
};

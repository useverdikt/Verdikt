"use strict";

/**
 * Production observation ingest contract.
 *
 * HTTP callers submit runtime metrics only. Source is assigned from authenticated
 * server-side identity. Canonical names and units are required; aliases are
 * normalised at ingest.
 */

const { commitShaMatches, normalizeCommitSha } = require("./releaseIngestPick");
const { isProdEnvironment } = require("./releaseStatus");

const FUTURE_SKEW_MS = 5 * 60 * 1000;

const CANONICAL_RUNTIME_METRICS = Object.freeze({
  error_rate: { unit: "percent", aliases: Object.freeze(["errorRate"]) },
  p95latency: { unit: "ms", aliases: Object.freeze(["p95"]) },
  accuracy: { unit: "score_0_100", aliases: Object.freeze([]) },
  hallucination: { unit: "score_0_100", aliases: Object.freeze([]) },
  safety: { unit: "score_0_100", aliases: Object.freeze([]) }
});

const ALIAS_TO_CANONICAL = (() => {
  const map = new Map();
  for (const [canonical, spec] of Object.entries(CANONICAL_RUNTIME_METRICS)) {
    map.set(canonical, canonical);
    for (const alias of spec.aliases) map.set(alias, canonical);
  }
  return map;
})();

const HTTP_SOURCES = new Set(["api_human", "api_agent"]);
const VCS_SOURCE = "vcs_inference";

function canonicalizeProductionSignalName(name) {
  const raw = String(name || "").trim();
  if (!raw) return null;
  return ALIAS_TO_CANONICAL.get(raw) || null;
}

function expectedUnitForSignal(canonicalName) {
  return CANONICAL_RUNTIME_METRICS[canonicalName]?.unit || null;
}

function isVcsSignalName(name) {
  return String(name || "").startsWith("vcs_");
}

function productionSourceFromAuth(auth) {
  if (auth?.authType === "api_key") return "api_agent";
  if (auth?.authType === "session") return "api_human";
  return null;
}

function parseObservedAt(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return { iso: new Date(ms).toISOString(), ms };
}

function validateHttpProductionIngest(release, body = {}) {
  const errors = [];
  if (!release) {
    return { ok: false, status: 404, code: "release_not_found", message: "release not found" };
  }
  if (!isProdEnvironment(release.environment)) {
    return {
      ok: false,
      status: 422,
      code: "production_environment_required",
      message: "Production observations can only be ingested for a production release."
    };
  }

  const releaseSha = normalizeCommitSha(release.commit_sha);
  if (!releaseSha) {
    return {
      ok: false,
      status: 422,
      code: "commit_sha_required",
      message: "Production observations require the release commit_sha."
    };
  }

  const bodySha = normalizeCommitSha(body.commit_sha);
  if (!bodySha) {
    return {
      ok: false,
      status: 400,
      code: "commit_sha_required",
      message: "commit_sha is required and must match the release."
    };
  }
  if (!commitShaMatches(releaseSha, bodySha)) {
    return {
      ok: false,
      status: 409,
      code: "evidence_commit_mismatch",
      message: "Observation commit_sha does not match the release commit_sha.",
      details: { release_commit_sha: releaseSha, evidence_commit_sha: bodySha }
    };
  }

  const observed = parseObservedAt(body.observed_at);
  if (!observed) {
    return {
      ok: false,
      status: 400,
      code: "observed_at_required",
      message: "observed_at must be an ISO-8601 timestamp."
    };
  }
  const now = Date.now();
  if (observed.ms > now + FUTURE_SKEW_MS) {
    return {
      ok: false,
      status: 422,
      code: "observed_at_in_future",
      message: "observed_at cannot be more than 5 minutes in the future."
    };
  }
  const verdictMs = Date.parse(release.verdict_issued_at || "");
  if (!Number.isFinite(verdictMs)) {
    return {
      ok: false,
      status: 422,
      code: "verdict_required",
      message: "Production observations require a release with verdict_issued_at."
    };
  }
  if (observed.ms < verdictMs) {
    return {
      ok: false,
      status: 422,
      code: "observed_at_before_verdict",
      message: "observed_at cannot be earlier than the release verdict."
    };
  }

  const signals = body.signals;
  if (!signals || typeof signals !== "object" || Array.isArray(signals)) {
    return { ok: false, status: 400, code: "bad_request", message: "signals object is required" };
  }
  const units = body.units;
  if (!units || typeof units !== "object" || Array.isArray(units)) {
    return {
      ok: false,
      status: 400,
      code: "units_required",
      message: "units object is required and must declare the unit for each signal."
    };
  }

  const canonicalSignals = {};
  const canonicalUnits = {};
  for (const [rawName, value] of Object.entries(signals)) {
    if (isVcsSignalName(rawName)) {
      errors.push({ signal: rawName, error: "vcs_counters_not_accepted" });
      continue;
    }
    const canonical = canonicalizeProductionSignalName(rawName);
    if (!canonical) {
      errors.push({ signal: rawName, error: "unknown_production_signal" });
      continue;
    }
    if (typeof value !== "number" || !Number.isFinite(value)) {
      errors.push({ signal: rawName, error: "value_must_be_finite_number" });
      continue;
    }
    const inDomain =
      expectedUnitForSignal(canonical) === "percent" || expectedUnitForSignal(canonical) === "score_0_100"
        ? value >= 0 && value <= 100
        : value >= 0;
    if (!inDomain) {
      errors.push({ signal: rawName, error: "value_out_of_domain" });
      continue;
    }
    const expectedUnit = expectedUnitForSignal(canonical);
    const providedUnit = units[rawName] ?? units[canonical];
    if (providedUnit !== expectedUnit) {
      errors.push({
        signal: rawName,
        error: "unit_mismatch",
        expected_unit: expectedUnit,
        received_unit: providedUnit ?? null
      });
      continue;
    }
    if (canonicalSignals[canonical] != null) {
      errors.push({ signal: rawName, error: "duplicate_canonical_signal" });
      continue;
    }
    canonicalSignals[canonical] = value;
    canonicalUnits[canonical] = expectedUnit;
  }

  if (errors.length > 0) {
    const vcsRejected = errors.some((e) => e.error === "vcs_counters_not_accepted");
    return {
      ok: false,
      status: 400,
      code: vcsRejected ? "vcs_counters_not_accepted" : "invalid_production_signals",
      message: vcsRejected
        ? "Caller-supplied vcs_* counters are not accepted."
        : "One or more production signals are invalid.",
      details: { errors }
    };
  }
  if (Object.keys(canonicalSignals).length === 0) {
    return { ok: false, status: 400, code: "bad_request", message: "signals object is required" };
  }

  return {
    ok: true,
    commit_sha: releaseSha,
    observed_at: observed.iso,
    signals: canonicalSignals,
    units: canonicalUnits
  };
}

module.exports = {
  FUTURE_SKEW_MS,
  CANONICAL_RUNTIME_METRICS,
  HTTP_SOURCES,
  VCS_SOURCE,
  canonicalizeProductionSignalName,
  expectedUnitForSignal,
  isVcsSignalName,
  productionSourceFromAuth,
  validateHttpProductionIngest
};

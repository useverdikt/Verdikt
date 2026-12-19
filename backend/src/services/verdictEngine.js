"use strict";

/**
 * verdictEngine.js
 *
 * Pure verdict computation: signal ingestion utilities, threshold evaluation,
 * delta analysis integration. No side effects — returns a verdict object only.
 * Extracted from domain.js to separate the decision from its consequences.
 */

const { queryAll } = require("../database");
const sharedPkg = require("../lib/sharedPkg");
const { normaliseSignalKey } = sharedPkg;
const { analyzeReleaseDeltas } = require("./delta");
const { AI_SIGNAL_IDS, SECURITY_SIGNAL_IDS, SIGNAL_ALIAS_MAP } = require("../config");
const { mapSecurityContractPayload } = require("../lib/securityContractMappers");
const { getThresholdMap } = require("./workspaceConfig");
const {
  isSignalRequiredForRelease
} = require("./signalScope");
const { listWorkspaceDefinitions, filterThresholdMapForAdopted } = require("./signalDefinitions");
const { evaluateFrozenEvidence } = require("@useverdikt/shared/verdictEngine");

// ─── Signal value guard ───────────────────────────────────────────────────────

const SECURITY_SIGNAL_ID_SET = new Set(SECURITY_SIGNAL_IDS || []);

function isAllowedSignalValue(signalId, value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return false;
  if (AI_SIGNAL_IDS.includes(signalId)) return value >= 0 && value <= 100;
  const sid = String(signalId);
  if (SECURITY_SIGNAL_ID_SET.has(sid)) return Number.isInteger(value) && value >= 0 && value <= 1e9;
  if (sid.includes("latency") || sid === "startup" || sid === "screenload") return value >= 0 && value <= 1e9;
  return Math.abs(value) <= 1e15;
}

// ─── Signal loading ───────────────────────────────────────────────────────────

async function getLatestSignalMap(releaseId) {
  const rows = await queryAll("SELECT signal_id, value FROM signals WHERE release_id = $1 ORDER BY id ASC", [releaseId]);
  const latest = {};
  for (const row of rows) latest[row.signal_id] = row.value;
  return latest;
}

async function getMissingRequiredSignals(
  workspaceId,
  releaseId,
  preloadedLatest = null,
  _releaseRow = null,
  preloadedThresholdMap = null
) {
  const [definitions, thresholdsRaw] = await Promise.all([
    listWorkspaceDefinitions(workspaceId),
    preloadedThresholdMap && typeof preloadedThresholdMap === "object"
      ? Promise.resolve(preloadedThresholdMap)
      : getThresholdMap(workspaceId)
  ]);
  const adopted = new Set(definitions.map((d) => d.signal_id));
  const thresholds = filterThresholdMapForAdopted(thresholdsRaw, adopted);
  const latest =
    preloadedLatest && typeof preloadedLatest === "object" ? preloadedLatest : await getLatestSignalMap(releaseId);
  return Object.keys(thresholds).filter((signalId) => {
    if (!isSignalRequiredForRelease(signalId, { thresholdMap: thresholds })) return false;
    return latest[signalId] == null;
  });
}

// ─── Core verdict ─────────────────────────────────────────────────────────────

/**
 * Pure verdict computation — no DB writes, no side effects.
 * Evaluates all ingested signals against thresholds; missing checks are scoped separately.
 */
async function computeVerdict(
  workspaceId,
  releaseId,
  preloadedLatest = null,
  releaseRow = null,
  preloadedThresholdMap = null
) {
  const [definitions, thresholdsRaw] = await Promise.all([
    listWorkspaceDefinitions(workspaceId),
    preloadedThresholdMap && typeof preloadedThresholdMap === "object"
      ? Promise.resolve(preloadedThresholdMap)
      : getThresholdMap(workspaceId)
  ]);
  const adopted = new Set(definitions.map((d) => d.signal_id));
  const thresholds = filterThresholdMapForAdopted(thresholdsRaw, adopted);
  const latest =
    preloadedLatest && typeof preloadedLatest === "object"
      ? preloadedLatest
      : await getLatestSignalMap(releaseId);

  const frozen = evaluateFrozenEvidence(latest, thresholds);
  const failedSignals = [...frozen.failed_signals];

  let deltaAnalysis = null;
  if (releaseRow) {
    deltaAnalysis = await analyzeReleaseDeltas({
      workspaceId,
      releaseId,
      releaseRow,
      latest,
      thresholdMap: thresholds
    });
    failedSignals.push(...deltaAnalysis.failures);
  }

  return {
    status: failedSignals.length === 0 ? "CERTIFIED" : "UNCERTIFIED",
    failed_signals: failedSignals,
    deltaAnalysis
  };
}

// ─── Integration helpers ──────────────────────────────────────────────────────

function mapIntegrationSignals(provider, payload) {
  const out = {};
  const structured = mapSecurityContractPayload(provider, payload);
  if (structured?.invalid) {
    return {
      provider,
      signals: {},
      invalid: true,
      error: structured.error || "incomplete_scan",
      reason: structured.reason || "Scanner reported incomplete or failed execution.",
      mapper_meta: structured.meta || null
    };
  }
  if (structured?.signals) {
    for (const [signalId, value] of Object.entries(structured.signals)) {
      if (isAllowedSignalValue(signalId, value)) out[signalId] = value;
    }
  }
  const src = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  const candidates = [src.signals, src.metrics, src.scores, src.results, src];
  for (const obj of candidates) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
    for (const [rawKey, rawValue] of Object.entries(obj)) {
      if (typeof rawValue !== "number" || !Number.isFinite(rawValue)) continue;
      const mapped = SIGNAL_ALIAS_MAP[normaliseSignalKey(rawKey)];
      if (mapped && isAllowedSignalValue(mapped, rawValue)) out[mapped] = rawValue;
    }
  }
  return structured?.meta ? { provider, signals: out, mapper_meta: structured.meta } : { provider, signals: out };
}

const { resolveReleaseForWorkspaceIngest } = require("./releaseIdentity");
const { pickReleaseForIngestFromList } = require("../lib/releaseIngestPick");
const { isProdEnvironment } = require("../lib/releaseStatus");

function releaseVerdictLockedAgainstIngest(release) {
  if (!release) return false;
  const status = String(release.status || "").toUpperCase();
  if (
    release.verdict_issued_at &&
    (status === "CERTIFIED" || status === "CERTIFIED_WITH_OVERRIDE" || status === "CERTIFICATION_REVOKED")
  ) {
    return true;
  }
  return status === "UNCERTIFIED" && isProdEnvironment(release.environment);
}

function releaseIngestLockError(release) {
  const status = String(release?.status || "").toUpperCase();
  if (status === "UNCERTIFIED" && isProdEnvironment(release?.environment)) {
    return "release is uncertified and live in production; gate signal ingest is closed";
  }
  return "release verdict is locked after certification; further signal ingest is not accepted";
}

/** Column names used to match a CSV row to a release (`releases.version`). */
const VERSION_KEY_CANDIDATES = ["version", "release_version", "release", "build", "tag", "ver", "v", "release_ref"];

function buildVersionColumnExclusionSet() {
  const s = new Set();
  for (const k of VERSION_KEY_CANDIDATES) s.add(normaliseSignalKey(k));
  return s;
}
const VERSION_COLUMN_EXCLUSIONS = buildVersionColumnExclusionSet();

function extractVersionFromRow(row) {
  if (!row || typeof row !== "object") return null;
  for (const pref of VERSION_KEY_CANDIDATES) {
    const np = normaliseSignalKey(pref);
    for (const k of Object.keys(row)) {
      if (normaliseSignalKey(k) === np) {
        const v = String(row[k] ?? "").trim();
        if (v) return v;
      }
    }
  }
  for (const k of Object.keys(row)) {
    if (normaliseSignalKey(k).includes("version")) {
      const v = String(row[k] ?? "").trim();
      if (v) return v;
    }
  }
  return null;
}

/**
 * Map a flat CSV / spreadsheet row to canonical signal ids (same rules as integration payloads).
 * Omits version / release identifier columns so values like "1.2.3" are not coerced to numbers.
 */
function mapFlatRowToSignals(row) {
  const out = {};
  if (!row || typeof row !== "object") return out;
  for (const [rawKey, rawValue] of Object.entries(row)) {
    const nk = normaliseSignalKey(rawKey);
    if (VERSION_COLUMN_EXCLUSIONS.has(nk)) continue;
    if (nk.includes("version")) continue;
    let num = null;
    if (typeof rawValue === "number" && Number.isFinite(rawValue)) num = rawValue;
    else if (typeof rawValue === "string") {
      const t = rawValue.trim();
      if (t === "") continue;
      const p = Number.parseFloat(t);
      if (Number.isFinite(p)) num = p;
    }
    if (num == null) continue;
    const mapped = SIGNAL_ALIAS_MAP[nk];
    if (mapped && isAllowedSignalValue(mapped, num)) out[mapped] = num;
  }
  return out;
}

module.exports = {
  isAllowedSignalValue,
  getLatestSignalMap,
  getMissingRequiredSignals,
  computeVerdict,
  mapIntegrationSignals,
  resolveReleaseForWorkspaceIngest,
  pickReleaseForIngestFromList,
  releaseVerdictLockedAgainstIngest,
  releaseIngestLockError,
  extractVersionFromRow,
  mapFlatRowToSignals
};

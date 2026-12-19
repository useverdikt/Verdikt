"use strict";

/**
 * evidenceValidity.js
 *
 * Pure, deterministic evidence validity checks executed before signal ingest:
 *   1. Incomplete/failed scanner runs (e.g. SARIF executionSuccessful === false or empty runs) -> 422
 *   2. Commit SHA mismatch between evidence artefact (evaluated_commit_sha / SARIF revisionId) and release -> 409
 *   3. Stale evidence timestamps (evaluated_at / scanned_at > maxAgeMs old or > 1h before release open) -> 422
 *
 * Independence != Validity: even an HMAC-signed CI webhook must fail closed if the scanner crashed,
 * examined the wrong commit, or replayed an old scan.
 */

const { commitShaMatches } = require("./releaseIngestPick");

const DEFAULT_MAX_EVIDENCE_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
const PRE_RELEASE_GRACE_MS = 60 * 60 * 1000; // 1 hour before release open (allows CI jobs started just before label)

function cleanSha(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length >= 7 ? trimmed : null;
}

function collectDeclaredCommitShas({ body, mapperMeta }) {
  const candidates = [];
  const push = (val) => {
    const sha = cleanSha(val);
    if (sha && !candidates.includes(sha)) candidates.push(sha);
  };

  push(body?.evaluated_commit_sha);
  push(body?.payload?.evaluated_commit_sha);
  push(body?.payload?.commit_sha);
  push(body?.api_diff?.commit_sha);
  push(body?.dependency_audit?.commit_sha);

  if (Array.isArray(mapperMeta?.revision_ids)) {
    for (const rev of mapperMeta.revision_ids) push(rev);
  }
  return candidates;
}

function extractEvaluatedAt({ body, mapperMeta }) {
  const candidates = [
    body?.evaluated_at,
    body?.scanned_at,
    body?.payload?.evaluated_at,
    body?.payload?.scanned_at,
    body?.api_diff?.evaluated_at,
    body?.api_diff?.generated_at,
    body?.dependency_audit?.evaluated_at,
    body?.dependency_audit?.generated_at,
    mapperMeta?.evaluated_at
  ];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

/**
 * Validate evidence completeness, commit binding, and freshness before ingest.
 * @returns {{ ok: true, validityMeta: object } | { ok: false, statusCode: number, code: string, message: string, details?: object }}
 */
function validateSignalEvidence({
  release,
  body = {},
  mapperResult = null,
  nowMs = Date.now(),
  maxAgeMs = DEFAULT_MAX_EVIDENCE_AGE_MS
} = {}) {
  const mapperMeta = mapperResult?.mapper_meta || mapperResult?.meta || null;

  // 1. Incomplete / crashed scanner execution
  if (mapperResult?.invalid) {
    return {
      ok: false,
      statusCode: 422,
      code: mapperResult.error || "incomplete_scan",
      message: mapperResult.reason || "Scanner reported incomplete or failed execution; refusing to ingest.",
      details: mapperMeta ? { mapper_meta: mapperMeta } : undefined
    };
  }

  // 2. Commit SHA binding — fail closed if evidence declares a SHA that disagrees with release.commit_sha
  const declaredShas = collectDeclaredCommitShas({ body, mapperMeta });
  const releaseSha = cleanSha(release?.commit_sha);
  if (releaseSha && declaredShas.length > 0) {
    const mismatched = declaredShas.filter((sha) => !commitShaMatches(releaseSha, sha));
    if (mismatched.length > 0) {
      return {
        ok: false,
        statusCode: 409,
        code: "evidence_commit_mismatch",
        message: "Evidence commit SHA does not match the release commit_sha.",
        details: {
          release_commit_sha: releaseSha,
          evidence_commit_shas: mismatched
        }
      };
    }
  }

  // 3. Freshness — fail closed on unparseable or unmistakably stale evaluated_at timestamps
  const evaluatedAtRaw = extractEvaluatedAt({ body, mapperMeta });
  let evaluatedAtIso = null;
  if (evaluatedAtRaw) {
    const parsedMs = Date.parse(evaluatedAtRaw);
    if (!Number.isFinite(parsedMs)) {
      return {
        ok: false,
        statusCode: 400,
        code: "invalid_evaluated_at",
        message: "evaluated_at must be a valid ISO-8601 timestamp."
      };
    }
    evaluatedAtIso = new Date(parsedMs).toISOString();

    if (nowMs - parsedMs > maxAgeMs) {
      return {
        ok: false,
        statusCode: 422,
        code: "stale_evidence",
        message: "Evidence timestamp (evaluated_at) exceeds maximum allowed freshness age.",
        details: {
          evaluated_at: evaluatedAtIso,
          max_age_hours: Math.round(maxAgeMs / (60 * 60 * 1000))
        }
      };
    }

    const releaseCreatedMs = release?.created_at ? Date.parse(String(release.created_at)) : Number.NaN;
    if (Number.isFinite(releaseCreatedMs) && parsedMs < releaseCreatedMs - PRE_RELEASE_GRACE_MS) {
      return {
        ok: false,
        statusCode: 422,
        code: "stale_evidence",
        message: "Evidence timestamp (evaluated_at) predates the release creation window; refusing stale artefact.",
        details: {
          evaluated_at: evaluatedAtIso,
          release_created_at: release.created_at
        }
      };
    }
  }

  const suppressedResults =
    Number.isInteger(mapperMeta?.suppressed_results) && mapperMeta.suppressed_results > 0
      ? mapperMeta.suppressed_results
      : null;

  return {
    ok: true,
    validityMeta: {
      ...(declaredShas[0] ? { evaluated_commit_sha: declaredShas[0] } : {}),
      ...(evaluatedAtIso ? { evaluated_at: evaluatedAtIso } : {}),
      ...(suppressedResults != null ? { suppressed_results: suppressedResults } : {})
    }
  };
}

module.exports = {
  DEFAULT_MAX_EVIDENCE_AGE_MS,
  PRE_RELEASE_GRACE_MS,
  validateSignalEvidence
};

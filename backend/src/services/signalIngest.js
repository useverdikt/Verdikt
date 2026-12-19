"use strict";

const { nowIso } = require("../lib/time");
const { transaction } = require("../database");
const { writeAudit } = require("./audit");
const {
  evaluateReleaseAfterSignalIngest,
  releaseVerdictLockedAgainstIngest,
  releaseIngestLockError
} = require("./domain");
const {
  buildIngestReadResponse,
  extractIdempotencyKey,
  respondToDuplicateSignalIngest,
  replayDuplicateSignalIngestIfPresent
} = require("./signalIngestIdempotency");
const { buildSignalProvenance } = require("../lib/provenance");

// ON CONFLICT DO NOTHING ensures duplicate signal rows from concurrent
// requests with the same idempotency key are silently discarded at the DB level.
// RETURNING id lets us detect the race-loser (concurrent first-time requests
// that both passed the route-level pre-check) so we can short-circuit to a
// read-only replay and skip the downstream audit + verdict re-evaluation.

/**
 * Shared persistence and evaluation path for release signals. Route-specific
 * authentication, lock errors, payload shape, and response decoration remain
 * at the boundary.
 */
async function ingestReleaseSignals({
  release,
  signals,
  source,
  idempotencyKey = null,
  validateSignal = null,
  beforeEvaluate = null,
  provenance = null
}) {
  const entries = Object.entries(signals || {});
  const duplicateResponse = await replayDuplicateSignalIngestIfPresent(
    release,
    source,
    idempotencyKey
  );
  if (duplicateResponse) {
    return {
      kind: "duplicate",
      response: duplicateResponse,
      insertedCount: 0,
      acceptedSignalIds: [],
      rejectedSignalIds: []
    };
  }

  const acceptedEntries = [];
  const rejectedSignalIds = [];
  for (const [signalId, value] of entries) {
    if (validateSignal && !validateSignal(signalId, value)) {
      rejectedSignalIds.push(signalId);
    } else {
      acceptedEntries.push([signalId, value]);
    }
  }

  let insertedCount = 0;
  if (acceptedEntries.length > 0) {
    await transaction(async (tx) => {
      // Routes check the lock up front; this re-check under the row lock stops a
      // certification that commits in between from gaining post-verdict signals.
      const locked = await tx.queryOne(
        "SELECT status, environment, verdict_issued_at FROM releases WHERE id = $1 FOR SHARE",
        [release.id]
      );
      if (releaseVerdictLockedAgainstIngest(locked)) {
        const error = new Error(releaseIngestLockError(locked));
        error.status = 409;
        error.details = { status: locked.status, environment: locked.environment || null };
        throw error;
      }
      const ts = nowIso();
      const provenanceJson = JSON.stringify(
        provenance && typeof provenance === "object"
          ? provenance
          : buildSignalProvenance({ source })
      );
      const placeholders = [];
      const params = [];
      let p = 1;
      for (const [signalId, value] of acceptedEntries) {
        placeholders.push(`($${p}, $${p + 1}, $${p + 2}, $${p + 3}, $${p + 4}, $${p + 5}, $${p + 6})`);
        params.push(release.id, signalId, value, source, ts, idempotencyKey, provenanceJson);
        p += 7;
      }
      const result = await tx.query(
        `INSERT INTO signals (release_id, signal_id, value, source, created_at, idempotency_key, provenance_json)
         VALUES ${placeholders.join(", ")}
         ON CONFLICT DO NOTHING RETURNING id`,
        params
      );
      insertedCount = result.rows?.length || 0;
    });
  }

  if (entries.length > 0 && insertedCount === 0) {
    if (idempotencyKey && rejectedSignalIds.length < entries.length) {
      const response = await respondToDuplicateSignalIngest(
        release,
        release.id,
        source,
        idempotencyKey
      );
      return {
        kind: "duplicate",
        response,
        insertedCount: 0,
        acceptedSignalIds: acceptedEntries.map(([signalId]) => signalId),
        rejectedSignalIds
      };
    }
    return {
      kind: "no_valid_signals",
      response: null,
      insertedCount: 0,
      acceptedSignalIds: [],
      rejectedSignalIds
    };
  }

  const acceptedSignalIds = acceptedEntries.map(([signalId]) => signalId);
  if (beforeEvaluate) {
    await beforeEvaluate({
      acceptedSignalIds,
      rejectedSignalIds,
      insertedCount
    });
  }
  const evaluated = await evaluateReleaseAfterSignalIngest(
    release,
    release.id,
    source,
    insertedCount
  );
  const response =
    evaluated ?? { ...(await buildIngestReadResponse(release, release.id)), evaluation_skipped: true };
  if (idempotencyKey) response.idempotency_key = idempotencyKey;
  return {
    kind: "ingested",
    response,
    insertedCount,
    acceptedSignalIds,
    rejectedSignalIds
  };
}

async function ingestIntegrationSignals({
  release,
  mappedSignals,
  source,
  idempotencyKey = null,
  auditDetails = {},
  provenance = null
}) {
  const signalIds = Object.keys(mappedSignals || {});
  if (!signalIds.length) {
    throw new Error("no supported numeric signals found in payload");
  }

  const result = await ingestReleaseSignals({
    release,
    signals: mappedSignals,
    source,
    idempotencyKey,
    provenance,
    beforeEvaluate: async () => {
      await writeAudit({
        workspaceId: release.workspace_id,
        releaseId: release.id,
        eventType: "INTEGRATION_SIGNALS_MAPPED",
        actorType: "SYSTEM",
        actorName: source,
        details: {
          mapped_signal_ids: signalIds,
          ...auditDetails
        }
      });
    }
  });
  return {
    ...result.response,
    inserted_count: result.kind === "duplicate" ? 0 : signalIds.length,
    ...(result.kind === "duplicate" ? { duplicate: true } : {})
  };
}

function resolveIntegrationIdempotencyKey(req, fallbackKeys = []) {
  return extractIdempotencyKey(req, fallbackKeys);
}

module.exports = {
  ingestReleaseSignals,
  ingestIntegrationSignals,
  resolveIntegrationIdempotencyKey
};

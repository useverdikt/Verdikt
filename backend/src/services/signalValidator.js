"use strict";

/**
 * signalValidator.js
 * Schema validation for incoming signal payloads.
 */

const sharedPkg = require("../lib/sharedPkg");
const { queryAll, transaction } = require("../database");
const { nowIso } = require("../lib/time");

const KNOWN_SIGNAL_IDS = new Set([
  ...Object.keys(sharedPkg.signalAliasMap),
  ...Object.values(sharedPkg.signalAliasMap),
  ...(sharedPkg.aiSignalIds || []),
  ...(sharedPkg.securitySignalIds || [])
]);

function validateSignalPayload(rawSignals) {
  const accepted = {};
  const rejected = [];
  const warnings = [];

  if (!rawSignals || typeof rawSignals !== "object" || Array.isArray(rawSignals)) {
    return { valid: false, accepted, rejected: [{ key: null, reason: "payload must be a plain object" }], warnings };
  }

  for (const [rawKey, rawValue] of Object.entries(rawSignals)) {
    if (rawValue === null || rawValue === undefined) continue;

    if (typeof rawValue !== "number" || !Number.isFinite(rawValue)) {
      rejected.push({ key: rawKey, value: rawValue, reason: "value must be a finite number" });
      continue;
    }

    const normalised = sharedPkg.normaliseSignalKey
      ? sharedPkg.normaliseSignalKey(rawKey)
      : rawKey.toLowerCase().replace(/[^a-z0-9_]/g, "_");
    const mapped = sharedPkg.signalAliasMap[normalised];

    if (!mapped && !KNOWN_SIGNAL_IDS.has(normalised)) {
      warnings.push({
        key: rawKey,
        normalised,
        reason: "unrecognised_signal_name",
        hint: `'${rawKey}' did not match any known signal ID or alias. Check your pipeline signal names against the Verdikt signal schema.`
      });
      continue;
    }

    const finalId = mapped || normalised;
    accepted[finalId] = rawValue;
  }

  return {
    valid: rejected.length === 0,
    accepted,
    rejected,
    warnings
  };
}

async function ensureSignalSchema(workspaceId) {
  const existingRows = await queryAll("SELECT signal_id FROM signal_schema WHERE workspace_id = $1", [workspaceId]);
  const existing = new Set(existingRows.map((r) => r.signal_id));
  const now = nowIso();
  const toInsert = [...KNOWN_SIGNAL_IDS].filter((id) => !existing.has(id));
  if (!toInsert.length) return;

  const placeholders = [];
  const params = [];
  let p = 1;
  for (const id of toInsert) {
    placeholders.push(`($${p}, $${p + 1}, $${p + 2}, $${p + 3}, $${p + 4})`);
    params.push(workspaceId, id, "[]", 0, now);
    p += 5;
  }
  await transaction(async (tx) => {
    await tx.run(
      `INSERT INTO signal_schema (workspace_id, signal_id, aliases_json, required, created_at)
       VALUES ${placeholders.join(", ")}
       ON CONFLICT(workspace_id, signal_id) DO NOTHING`,
      params
    );
  });
}

module.exports = { validateSignalPayload, ensureSignalSchema };

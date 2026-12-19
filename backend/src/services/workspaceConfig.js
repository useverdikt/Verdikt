"use strict";

/**
 * Workspace-level configuration: threshold seeding, threshold map loading,
 * workspace policy. Uses PostgreSQL via the unified async DB API.
 */

const { queryOne, queryAll, run, transaction } = require("../database");
const sharedPkg = require("../lib/sharedPkg");
const { nowIso } = require("../lib/time");
const { ensureInboundWebhookSecret } = require("./inboundWebhookSecrets");
const { ensureWorkspaceSignalDefinitions } = require("./signalDefinitions");

const workspaceSeedDone = new Set();
const defaultRequiredIds = new Set(sharedPkg.defaultRequiredSignalIds || []);

function normalizePolicyRow(row) {
  if (!row) return row;
  const out = { ...row };
  if (typeof out.require_ai_eval === "boolean") {
    out.require_ai_eval = out.require_ai_eval ? 1 : 0;
  }
  if (!out.gate_mode) out.gate_mode = "default";
  if (out.escalation_sla_hours == null) out.escalation_sla_hours = 24;
  if (!out.calibration_mode || !["suggest_only", "auto_apply"].includes(out.calibration_mode)) {
    out.calibration_mode = "suggest_only";
  }
  if (
    !out.evidence_independence_mode ||
    !["off", "require_independent_verifier", "require_external_source"].includes(out.evidence_independence_mode)
  ) {
    out.evidence_independence_mode = "off";
  }
  if (
    !out.risk_adaptive_signals_mode ||
    !["off", "advisory", "enforce"].includes(out.risk_adaptive_signals_mode)
  ) {
    out.risk_adaptive_signals_mode = "off";
  }
  return out;
}

function isDefaultRequiredSignal(signalId) {
  return defaultRequiredIds.has(String(signalId || ""));
}

async function ensureWorkspaceSeeded(workspaceId) {
  if (workspaceSeedDone.has(workspaceId)) return;
  await Promise.all([
    seedWorkspacePolicy(workspaceId),
    ensureInboundWebhookSecret(workspaceId),
    ensureWorkspaceSignalDefinitions(workspaceId)
  ]);
  workspaceSeedDone.add(workspaceId);
}

async function seedWorkspacePolicy(workspaceId) {
  const existing = await queryOne("SELECT workspace_id FROM workspace_policies WHERE workspace_id = $1", [
    workspaceId
  ]);
  if (existing) return;
  const now = nowIso();
  await run(
    `INSERT INTO workspace_policies (workspace_id, require_ai_eval, ai_missing_policy, created_at, updated_at)
     VALUES ($1, 1, $2, $3::timestamptz, $4::timestamptz)
     ON CONFLICT (workspace_id) DO NOTHING`,
    [workspaceId, "block_uncertified", now, now]
  );
}

async function getThresholdMap(workspaceId) {
  await ensureWorkspaceSeeded(workspaceId);
  const [rows, defRows] = await Promise.all([
    queryAll(
      "SELECT signal_id, min_value, max_value, required_for_certification FROM thresholds WHERE workspace_id = $1",
      [workspaceId]
    ),
    queryAll(
      "SELECT signal_id, direction FROM workspace_signal_definitions WHERE workspace_id = $1 AND detached_at IS NULL",
      [workspaceId]
    ).catch(() => [])
  ]);

  // Seed any missing default threshold rows for adopted definitions only when needed
  // (avoids redundant table scans and empty transactions on the hot path).
  if (defRows.length > 0) {
    const defSet = new Set(defRows.map((d) => d.signal_id));
    const existing = new Map(rows.map((r) => [r.signal_id, r]));
    const defaults = sharedPkg.getDefaultThresholdSeedRows();
    const toInsert = [];
    const toUpdate = [];
    for (const [signalId, min, max] of defaults) {
      if (!defSet.has(signalId)) continue;
      const cur = existing.get(signalId);
      const required = isDefaultRequiredSignal(signalId) ? 1 : 0;
      if (!cur) {
        toInsert.push([workspaceId, signalId, min, max, required]);
      } else if (cur.min_value == null && cur.max_value == null && (min != null || max != null)) {
        toUpdate.push([min, max, workspaceId, signalId, cur]);
      }
    }
    if (toInsert.length > 0 || toUpdate.length > 0) {
      await transaction(async (tx) => {
        if (toInsert.length > 0) {
          const placeholders = [];
          const params = [];
          let p = 1;
          for (const item of toInsert) {
            placeholders.push(`($${p}, $${p + 1}, $${p + 2}, $${p + 3}, $${p + 4})`);
            params.push(...item);
            p += 5;
          }
          await tx.run(
            `INSERT INTO thresholds (workspace_id, signal_id, min_value, max_value, required_for_certification)
             VALUES ${placeholders.join(", ")}
             ON CONFLICT (workspace_id, signal_id) DO NOTHING`,
            params
          );
        }
        for (const [min, max, wsId, signalId] of toUpdate) {
          await tx.run(
            "UPDATE thresholds SET min_value = $1, max_value = $2 WHERE workspace_id = $3 AND signal_id = $4",
            [min, max, wsId, signalId]
          );
        }
      });
      for (const [, signalId, min, max, required] of toInsert) {
        rows.push({ signal_id: signalId, min_value: min, max_value: max, required_for_certification: required });
      }
      for (const [min, max, , , cur] of toUpdate) {
        cur.min_value = min;
        cur.max_value = max;
      }
    }
  }

  const directionBySignal = Object.fromEntries(
    (defRows || []).map((r) => [r.signal_id, r.direction || "min"])
  );
  const map = {};
  for (const r of rows) {
    const direction =
      directionBySignal[r.signal_id] || sharedPkg.getSignalThresholdDirection(r.signal_id);
    const normalized =
      direction === "max"
        ? {
            min: null,
            max: r.max_value != null ? r.max_value : r.min_value
          }
        : sharedPkg.normalizeThresholdBounds(r.signal_id, r.min_value, r.max_value);
    map[r.signal_id] = {
      ...normalized,
      required_for_certification: !!r.required_for_certification
    };
  }
  return map;
}

async function getWorkspacePolicy(workspaceId) {
  await ensureWorkspaceSeeded(workspaceId);
  const row = await queryOne("SELECT * FROM workspace_policies WHERE workspace_id = $1", [workspaceId]);
  return normalizePolicyRow(row);
}

module.exports = {
  ensureWorkspaceSeeded,
  getThresholdMap,
  getWorkspacePolicy
};

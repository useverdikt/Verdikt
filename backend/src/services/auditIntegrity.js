"use strict";

/**
 * auditIntegrity.js
 * Append-only audit log with per-workspace hash chain / DAG verification.
 *
 * Write path (`computeAuditChainFields`) remains Node-only and serialised per
 * workspace via `pg_advisory_xact_lock(hashtext(workspace_id))`.
 *
 * Read path (`verifyAuditIntegrity`) delegates directly to `@useverdikt/shared/auditChain`
 * so server verification and offline verification behave identically.
 */

const { queryAll, transaction } = require("../database");
const {
  GENESIS,
  HASH_FORMAT_NODE,
  HASH_FORMAT_POSTGRES,
  canonicalAuditPayload,
  computeAuditRowHash,
  canonicalAuditPayloadPostgres,
  computeAuditRowHashPostgres,
  verifyAuditExportChain
} = require("@useverdikt/shared/auditChain");

/**
 * Compute chain fields for a new audit row before INSERT.
 *
 * Pass a transaction client (`tx`) so the advisory lock and the subsequent
 * INSERT share the same transaction — preventing concurrent writers from
 * forking the hash chain even when no prior rows exist (genesis case).
 *
 * pg_advisory_xact_lock(hashtext(workspace_id)) serialises all concurrent
 * audit writes for a given workspace within the transaction.  SELECT FOR
 * UPDATE alone is insufficient when the table has no rows yet.
 *
 * When `tx` is omitted a standalone transaction is opened internally.
 */
async function computeAuditChainFields(workspaceId, row, tx = null) {
  const doCompute = async (client) => {
    // Acquire an exclusive advisory lock scoped to this workspace for the
    // duration of the transaction, serialising concurrent writers.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [workspaceId]);
    const last = await client.queryOne(
      `SELECT row_hash FROM audit_events
       WHERE workspace_id = $1 AND row_hash IS NOT NULL
       ORDER BY id DESC LIMIT 1`,
      [workspaceId]
    );
    const prevHash = last?.row_hash || GENESIS;
    const rowHash = computeAuditRowHash(row, prevHash);
    return { prev_hash: prevHash, row_hash: rowHash };
  };

  if (tx) return doCompute(tx);

  let result;
  await transaction(async (innerTx) => {
    result = await doCompute(innerTx);
  });
  return result;
}

/**
 * Read-only integrity verification. Never mutates rows.
 * Uses the shared cryptographic DAG verifier so server and offline CLI agree.
 */
async function verifyAuditIntegrity(workspaceId = null) {
  if (workspaceId != null) {
    const rows = await queryAll(
      "SELECT * FROM audit_events WHERE workspace_id = $1 ORDER BY id ASC",
      [workspaceId]
    );
    return verifyAuditExportChain(rows, { expectedWorkspaceId: workspaceId });
  }

  const rows = await queryAll(
    "SELECT * FROM audit_events ORDER BY workspace_id ASC, id ASC"
  );
  const byWorkspace = new Map();
  for (const row of rows) {
    const ws = row.workspace_id || "__unknown__";
    if (!byWorkspace.has(ws)) byWorkspace.set(ws, []);
    byWorkspace.get(ws).push(row);
  }

  const workspaces = [];
  const tampered = [];
  const missing_hash = [];
  const broken_chain = [];
  const duplicate_hashes = [];
  const forks = [];
  const off_canonical_path_ids = [];
  const hash_formats = {
    [HASH_FORMAT_POSTGRES]: 0,
    [HASH_FORMAT_NODE]: 0
  };
  let total = 0;
  let ok = 0;
  let hashes_valid = true;
  let dag_valid = true;
  let linear_chain = true;

  for (const [ws, wsRows] of byWorkspace.entries()) {
    const res = verifyAuditExportChain(wsRows, { expectedWorkspaceId: ws });
    workspaces.push({ workspace_id: ws, ...res });
    total += res.total;
    ok += res.ok;
    tampered.push(...res.tampered);
    missing_hash.push(...res.missing_hash);
    broken_chain.push(...res.broken_chain);
    duplicate_hashes.push(...res.duplicate_hashes);
    forks.push(...res.forks);
    for (const id of res.off_canonical_path_ids) {
      off_canonical_path_ids.push(id);
    }
    hash_formats[HASH_FORMAT_POSTGRES] += res.hash_formats[HASH_FORMAT_POSTGRES] || 0;
    hash_formats[HASH_FORMAT_NODE] += res.hash_formats[HASH_FORMAT_NODE] || 0;
    if (!res.hashes_valid) hashes_valid = false;
    if (!res.dag_valid) dag_valid = false;
    if (!res.linear_chain) linear_chain = false;
  }

  const valid = hashes_valid && dag_valid;
  return {
    valid,
    hashes_valid,
    dag_valid,
    linear_chain,
    total,
    ok,
    tampered,
    missing_hash,
    broken_chain,
    duplicate_hashes,
    forks,
    off_canonical_path_ids,
    hash_formats,
    workspaces
  };
}

module.exports = {
  GENESIS,
  HASH_FORMAT_NODE,
  HASH_FORMAT_POSTGRES,
  computeAuditRowHash,
  computeAuditRowHashPostgres,
  computeAuditChainFields,
  verifyAuditIntegrity,
  canonicalAuditPayload,
  canonicalAuditPayloadPostgres
};

"use strict";

/**
 * Hash-chain and DAG verification helpers for audit logs and exports.
 * Must stay in sync with auditChain.mjs.
 * No database access.
 *
 * Historical note:
 * - Runtime writes (and all new writes) hash `canonicalAuditPayload` (Node JSON.stringify).
 * - Pre-migration rows backfilled by migration 028 were hashed in PostgreSQL using
 *   `json_build_object(...)::text`, which formats `"key" : value` with spaces and
 *   PostgreSQL JSON string escaping.
 * - Pre-lock concurrent writes (prior to PR #195) produced hash-DAG forks where multiple
 *   children share a parent `prev_hash`.
 *
 * This module verifies original stored evidence without rewriting history.
 */

const crypto = require("node:crypto");

const GENESIS = "GENESIS";
const ANCHOR_SCHEMA = "verdikt.anchor.v1";
const HASH_FORMAT_NODE = "node_json_stringify";
const HASH_FORMAT_POSTGRES = "postgres_json_text";

function canonicalAuditPayload(row, prevHash = GENESIS) {
  return JSON.stringify({
    workspace_id: row.workspace_id,
    release_id: row.release_id || null,
    event_type: row.event_type,
    actor_type: row.actor_type,
    actor_name: row.actor_name,
    details_json: row.details_json || null,
    created_at: row.created_at,
    prev_hash: prevHash
  });
}

function computeAuditRowHash(row, prevHash = GENESIS) {
  return crypto.createHash("sha256").update(canonicalAuditPayload(row, prevHash)).digest("hex");
}

/**
 * Reproduce PostgreSQL `escape_json()` from src/backend/utils/adt/json.c.
 * Escapes control chars (< 0x20), `"`, and `\`, leaving `/` and UTF-8 verbatim.
 */
function escapePostgresJsonString(value) {
  const str = String(value);
  let out = '"';
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    const code = str.charCodeAt(i);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return `${out}"`;
}

function serializePostgresJsonValue(value) {
  if (value === null || value === undefined) return "null";
  return escapePostgresJsonString(value);
}

/**
 * Reproduce PostgreSQL migration 028 canonical text:
 *   json_build_object(
 *     'workspace_id', workspace_id,
 *     'release_id', release_id,
 *     'event_type', event_type,
 *     'actor_type', actor_type,
 *     'actor_name', actor_name,
 *     'details_json', COALESCE(details_json, NULL),
 *     'created_at', created_at,
 *     'prev_hash', prev_hash
 *   )::text
 */
function canonicalAuditPayloadPostgres(row, prevHash = GENESIS) {
  const fields = [
    ["workspace_id", row.workspace_id],
    ["release_id", row.release_id ?? null],
    ["event_type", row.event_type],
    ["actor_type", row.actor_type],
    ["actor_name", row.actor_name],
    ["details_json", row.details_json ?? null],
    ["created_at", row.created_at],
    ["prev_hash", prevHash]
  ];
  return `{${fields
    .map(([k, v]) => `${escapePostgresJsonString(k)} : ${serializePostgresJsonValue(v)}`)
    .join(", ")}}`;
}

function computeAuditRowHashPostgres(row, prevHash = GENESIS) {
  return crypto.createHash("sha256").update(canonicalAuditPayloadPostgres(row, prevHash)).digest("hex");
}

function normalizeExportEvent(event, expectedWorkspaceId = null) {
  const detailsJson =
    event.details_json != null
      ? event.details_json
      : event.details != null
        ? typeof event.details === "string"
          ? event.details
          : JSON.stringify(event.details)
        : null;
  const createdAt =
    event.created_at instanceof Date ? event.created_at.toISOString() : event.created_at;
  return {
    id: event.id,
    workspace_id: event.workspace_id || expectedWorkspaceId || null,
    release_id: event.release_id ?? null,
    event_type: event.event_type,
    actor_type: event.actor_type,
    actor_name: event.actor_name,
    details_json: detailsJson,
    created_at: createdAt,
    prev_hash: event.prev_hash ?? null,
    row_hash: event.row_hash ?? null
  };
}

function parseSortableId(id) {
  if (id === null || id === undefined || id === "") return null;
  if (typeof id === "bigint") return id;
  if (typeof id === "number" && Number.isInteger(id)) return BigInt(id);
  if (typeof id === "string" && /^-?\d+$/.test(id.trim())) {
    try {
      return BigInt(id.trim());
    } catch {
      return null;
    }
  }
  return null;
}

function verifyAuditExportChain(events, { expectedWorkspaceId = null } = {}) {
  const rows = Array.isArray(events)
    ? events.map((event) => normalizeExportEvent(event, expectedWorkspaceId))
    : [];

  const tampered = [];
  const broken_chain = [];
  const missing_hash = [];
  const duplicate_hashes = [];
  const hash_formats = {
    [HASH_FORMAT_POSTGRES]: 0,
    [HASH_FORMAT_NODE]: 0
  };

  const seenByHash = new Map();
  const seenIds = new Set();
  const childrenByParentHash = new Map();

  let ok = 0;
  let seenNodeFormat = false;
  let firstValidRowIndex = -1;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];

    if (expectedWorkspaceId && row.workspace_id && row.workspace_id !== expectedWorkspaceId) {
      broken_chain.push({
        id: row.id,
        workspace_id: row.workspace_id,
        event_type: row.event_type,
        created_at: row.created_at,
        expected_workspace_id: expectedWorkspaceId,
        reason: "workspace_mismatch"
      });
      continue;
    }

    if (row.id !== null && row.id !== undefined) {
      const idKey = String(row.id);
      if (seenIds.has(idKey)) {
        broken_chain.push({
          id: row.id,
          workspace_id: row.workspace_id,
          event_type: row.event_type,
          created_at: row.created_at,
          reason: "duplicate_event_id"
        });
      } else {
        seenIds.add(idKey);
      }
    }

    if (!row.row_hash) {
      missing_hash.push({
        id: row.id,
        workspace_id: row.workspace_id,
        event_type: row.event_type,
        created_at: row.created_at,
        reason: "missing_row_hash"
      });
      continue;
    }

    if (firstValidRowIndex === -1) firstValidRowIndex = i;

    const prevHash = row.prev_hash;
    let pointerValid = true;
    let parentEntry = null;

    if (!prevHash) {
      pointerValid = false;
      broken_chain.push({
        id: row.id,
        workspace_id: row.workspace_id,
        event_type: row.event_type,
        created_at: row.created_at,
        actual_prev_hash: prevHash,
        reason: "missing_prev_hash"
      });
    } else if (prevHash === GENESIS) {
      if (i !== firstValidRowIndex) {
        pointerValid = false;
        broken_chain.push({
          id: row.id,
          workspace_id: row.workspace_id,
          event_type: row.event_type,
          created_at: row.created_at,
          actual_prev_hash: prevHash,
          reason: "unexpected_genesis"
        });
      }
    } else {
      parentEntry = seenByHash.get(prevHash) || null;
      if (!parentEntry) {
        pointerValid = false;
        broken_chain.push({
          id: row.id,
          workspace_id: row.workspace_id,
          event_type: row.event_type,
          created_at: row.created_at,
          actual_prev_hash: prevHash,
          reason: "unresolved_prev_hash"
        });
      } else {
        const curNumId = parseSortableId(row.id);
        const parentNumId = parentEntry.sortableId;
        if (curNumId !== null && parentNumId !== null && curNumId <= parentNumId) {
          pointerValid = false;
          broken_chain.push({
            id: row.id,
            workspace_id: row.workspace_id,
            event_type: row.event_type,
            created_at: row.created_at,
            parent_id: parentEntry.row.id,
            actual_prev_hash: prevHash,
            reason: "non_monotonic_parent_id"
          });
        }
      }
    }

    if (prevHash) {
      const nodeHash = computeAuditRowHash(row, prevHash);
      const postgresHash = computeAuditRowHashPostgres(row, prevHash);
      const matchesNode = nodeHash === row.row_hash;
      const matchesPostgres = postgresHash === row.row_hash;

      if (matchesNode && matchesPostgres) {
        tampered.push({
          id: row.id,
          workspace_id: row.workspace_id,
          release_id: row.release_id,
          event_type: row.event_type,
          created_at: row.created_at,
          reason: "ambiguous_hash_format"
        });
      } else if (matchesNode) {
        seenNodeFormat = true;
        hash_formats[HASH_FORMAT_NODE] += 1;
        ok += 1;
      } else if (matchesPostgres) {
        if (seenNodeFormat) {
          tampered.push({
            id: row.id,
            workspace_id: row.workspace_id,
            release_id: row.release_id,
            event_type: row.event_type,
            created_at: row.created_at,
            reason: "unexpected_hash_format"
          });
        } else {
          hash_formats[HASH_FORMAT_POSTGRES] += 1;
          ok += 1;
        }
      } else {
        tampered.push({
          id: row.id,
          workspace_id: row.workspace_id,
          release_id: row.release_id,
          event_type: row.event_type,
          created_at: row.created_at,
          reason: "hash_mismatch"
        });
      }
    } else {
      tampered.push({
        id: row.id,
        workspace_id: row.workspace_id,
        release_id: row.release_id,
        event_type: row.event_type,
        created_at: row.created_at,
        reason: "missing_prev_hash"
      });
    }

    if (pointerValid && parentEntry) {
      if (!childrenByParentHash.has(prevHash)) {
        childrenByParentHash.set(prevHash, []);
      }
      childrenByParentHash.get(prevHash).push(row);
    }

    if (seenByHash.has(row.row_hash)) {
      const existing = seenByHash.get(row.row_hash);
      duplicate_hashes.push({
        id: row.id,
        workspace_id: row.workspace_id,
        event_type: row.event_type,
        created_at: row.created_at,
        duplicate_of_id: existing.row.id,
        row_hash: row.row_hash,
        reason: "duplicate_row_hash"
      });
    } else {
      seenByHash.set(row.row_hash, {
        row,
        index: i,
        sortableId: parseSortableId(row.id)
      });
    }
  }

  // Canonical tip: highest-id (last) row with a non-null row_hash in workspace order.
  let tip = null;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (expectedWorkspaceId && row.workspace_id && row.workspace_id !== expectedWorkspaceId) continue;
    if (row.row_hash) {
      tip = row;
      break;
    }
  }

  // Walk canonical path backward from tip to GENESIS.
  const canonicalPathRows = [];
  const canonicalPathIdSet = new Set();
  const visitedHashes = new Set();
  let canonicalPathReachesGenesis = rows.length === 0;

  if (tip) {
    let cursor = tip;
    while (cursor) {
      if (!cursor.row_hash || visitedHashes.has(cursor.row_hash)) {
        canonicalPathReachesGenesis = false;
        break;
      }
      visitedHashes.add(cursor.row_hash);
      canonicalPathRows.push(cursor);
      if (cursor.id !== null && cursor.id !== undefined) {
        canonicalPathIdSet.add(String(cursor.id));
      }
      if (cursor.prev_hash === GENESIS) {
        canonicalPathReachesGenesis = true;
        break;
      }
      const parent = cursor.prev_hash ? seenByHash.get(cursor.prev_hash) : null;
      if (!parent) {
        canonicalPathReachesGenesis = false;
        break;
      }
      cursor = parent.row;
    }
  }

  const off_canonical_path_ids = [];
  if (canonicalPathReachesGenesis && tip) {
    for (const row of rows) {
      if (expectedWorkspaceId && row.workspace_id && row.workspace_id !== expectedWorkspaceId) continue;
      if (!row.row_hash) continue;
      const key = row.id !== null && row.id !== undefined ? String(row.id) : null;
      if (key !== null && !canonicalPathIdSet.has(key)) {
        off_canonical_path_ids.push(key);
      }
    }
  }

  const forks = [];
  for (const [parentHash, childRows] of childrenByParentHash.entries()) {
    if (childRows.length <= 1) continue;
    const parentEntry = seenByHash.get(parentHash);
    const parentRow = parentEntry ? parentEntry.row : null;
    const childIds = childRows.map((c) => String(c.id));
    const onPath = childRows.filter((c) => canonicalPathIdSet.has(String(c.id)));
    const continuationChildId =
      onPath.length === 1 ? String(onPath[0].id) : String(childRows[childRows.length - 1].id);
    const offPathChildIds = childIds.filter((id) => id !== continuationChildId);
    forks.push({
      workspace_id: parentRow?.workspace_id || expectedWorkspaceId || null,
      parent_id: parentRow ? String(parentRow.id) : null,
      parent_hash: parentHash,
      child_ids: childIds,
      continuation_child_id: continuationChildId,
      off_path_child_ids: offPathChildIds
    });
  }

  const hashes_valid = missing_hash.length === 0 && tampered.length === 0;
  const dag_valid =
    missing_hash.length === 0 &&
    duplicate_hashes.length === 0 &&
    broken_chain.length === 0 &&
    canonicalPathReachesGenesis;
  const linear_chain = dag_valid && forks.length === 0 && off_canonical_path_ids.length === 0;
  const valid = hashes_valid && dag_valid;

  return {
    valid,
    hashes_valid,
    dag_valid,
    linear_chain,
    total: rows.length,
    ok,
    tampered,
    broken_chain,
    missing_hash,
    duplicate_hashes,
    forks,
    off_canonical_path_ids,
    hash_formats,
    canonical_path_length: canonicalPathRows.length,
    canonical_tip: tip ? { id: tip.id, row_hash: tip.row_hash } : null,
    tip_row_hash: tip?.row_hash || GENESIS,
    tip_event_id: tip?.id ?? null
  };
}

function buildAnchorPayload({ workspaceId, tipEventId, tipRowHash, eventCount, anchoredAt }) {
  const fields = {
    schema: ANCHOR_SCHEMA,
    workspace_id: workspaceId,
    tip_event_id: tipEventId,
    tip_row_hash: tipRowHash,
    event_count: eventCount,
    anchored_at: anchoredAt instanceof Date ? anchoredAt.toISOString() : anchoredAt
  };
  return JSON.stringify(fields, Object.keys(fields).sort());
}

module.exports = {
  GENESIS,
  ANCHOR_SCHEMA,
  HASH_FORMAT_NODE,
  HASH_FORMAT_POSTGRES,
  canonicalAuditPayload,
  computeAuditRowHash,
  canonicalAuditPayloadPostgres,
  computeAuditRowHashPostgres,
  normalizeExportEvent,
  verifyAuditExportChain,
  buildAnchorPayload
};

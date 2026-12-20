"use strict";

/**
 * Read-only monitoring baseline of historical pre-lock concurrent-write audit forks.
 *
 * These 10 fork points (11 off-canonical-path sibling events) occurred on
 * `ws_8df7f530003040bb` between 2026-06-17 and 2026-06-28 before PR #195
 * introduced `pg_advisory_xact_lock` serialisation in `computeAuditChainFields`.
 *
 * IMPORTANT:
 * - This baseline is used ONLY by scheduled monitoring / alerting so known
 *   historical forks do not drown out new regressions, while any new fork
 *   (new parent, extra/missing child, or any fork in another workspace) fails
 *   monitoring immediately.
 * - The cryptographic verifier (`@useverdikt/shared/auditChain` and
 *   `verifyAuditIntegrity`) is completely independent of this baseline and
 *   always reports every fork transparently.
 */

const HISTORICAL_AUDIT_FORK_BASELINE = Object.freeze({
  ws_8df7f530003040bb: Object.freeze([
    Object.freeze({ parent_id: "893", child_ids: Object.freeze(["894", "895"]) }),
    Object.freeze({ parent_id: "939", child_ids: Object.freeze(["940", "941"]) }),
    Object.freeze({ parent_id: "948", child_ids: Object.freeze(["949", "950", "951"]) }),
    Object.freeze({ parent_id: "972", child_ids: Object.freeze(["973", "974"]) }),
    Object.freeze({ parent_id: "976", child_ids: Object.freeze(["977", "978"]) }),
    Object.freeze({ parent_id: "978", child_ids: Object.freeze(["979", "980"]) }),
    Object.freeze({ parent_id: "1022", child_ids: Object.freeze(["1023", "1024"]) }),
    Object.freeze({ parent_id: "1033", child_ids: Object.freeze(["1034", "1035"]) }),
    Object.freeze({ parent_id: "1099", child_ids: Object.freeze(["1100", "1101"]) }),
    Object.freeze({ parent_id: "1101", child_ids: Object.freeze(["1102", "1103"]) })
  ])
});

function canonicalChildIds(ids) {
  if (!Array.isArray(ids)) return [];
  return ids.map((id) => String(id)).sort((a, b) => {
    const aNum = /^-?\d+$/.test(a);
    const bNum = /^-?\d+$/.test(b);
    if (aNum && bNum) {
      const diff = BigInt(a) - BigInt(b);
      return diff < 0n ? -1 : diff > 0n ? 1 : 0;
    }
    return a.localeCompare(b);
  });
}

function matchesBaselineEntry(fork, entry) {
  if (!entry || String(fork.parent_id) !== String(entry.parent_id)) return false;
  const actualChildren = canonicalChildIds(fork.child_ids);
  const expectedChildren = canonicalChildIds(entry.child_ids);
  if (actualChildren.length !== expectedChildren.length) return false;
  return actualChildren.every((id, idx) => id === expectedChildren[idx]);
}

function classifyForksAgainstBaseline(
  forks,
  { workspaceId = null, baseline = HISTORICAL_AUDIT_FORK_BASELINE } = {}
) {
  const known_forks = [];
  const unexpected_forks = [];
  const list = Array.isArray(forks) ? forks : [];

  for (const fork of list) {
    const ws = fork?.workspace_id || workspaceId || null;
    const wsBaseline = ws && baseline && Object.prototype.hasOwnProperty.call(baseline, ws)
      ? baseline[ws]
      : null;
    const matched = Array.isArray(wsBaseline) && wsBaseline.some((entry) => matchesBaselineEntry(fork, entry));
    if (matched) {
      known_forks.push(fork);
    } else {
      unexpected_forks.push({
        ...fork,
        workspace_id: ws,
        reason: "unexpected_fork"
      });
    }
  }

  return { known_forks, unexpected_forks };
}

module.exports = {
  HISTORICAL_AUDIT_FORK_BASELINE,
  classifyForksAgainstBaseline
};

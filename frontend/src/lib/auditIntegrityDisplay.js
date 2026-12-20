/**
 * Shared display summary for `/api/workspaces/:workspaceId/audit/integrity`.
 *
 * Explicitly separates cryptographic hash validity, DAG structure validity,
 * and linear-chain continuity so forked historical DAGs are never presented
 * as either tampered evidence or a single linear chain.
 */

export function summarizeAuditIntegrity(result) {
  if (!result || typeof result !== "object") return null;

  const tamperedCount = result.tampered?.length || 0;
  const brokenCount = result.broken_chain?.length || 0;
  const missingCount = result.missing_hash?.length || 0;
  const duplicateCount = result.duplicate_hashes?.length || 0;
  const issueCount = tamperedCount + brokenCount + missingCount + duplicateCount;

  const total = Number(result.total || 0);
  const okCount = Number(result.ok || 0);
  const forkCount = result.forks?.length || 0;
  const offPathCount = result.off_canonical_path_ids?.length || 0;

  const hashesValid =
    result.hashes_valid !== undefined
      ? result.hashes_valid === true
      : result.valid !== false && tamperedCount === 0 && missingCount === 0;
  const dagValid =
    result.dag_valid !== undefined
      ? result.dag_valid === true
      : result.valid !== false && brokenCount === 0 && duplicateCount === 0 && missingCount === 0;
  const valid = result.valid !== undefined ? result.valid === true : hashesValid && dagValid && issueCount === 0;
  const linearChain =
    result.linear_chain !== undefined ? result.linear_chain === true : dagValid && forkCount === 0;

  const hashFormats = {
    postgres_json_text: Number(result.hash_formats?.postgres_json_text || 0),
    node_json_stringify: Number(result.hash_formats?.node_json_stringify || 0)
  };

  let tone = "invalid";
  let badgeText = `Integrity alert — ${issueCount} issue${issueCount === 1 ? "" : "s"}`;
  let summaryHeading = `${issueCount} integrity issue(s) detected`;
  let summaryDetail = `${okCount}/${total} rows hash-verified • ${issueCount} failed`;

  if (valid && issueCount === 0) {
    if (linearChain) {
      tone = "valid_linear";
      badgeText = `Audit integrity verified (${okCount} events)`;
      summaryHeading = "All records verified (linear chain)";
      summaryDetail = `${okCount}/${total} rows verified • hashes valid • linear chain`;
    } else {
      tone = "valid_dag_forked";
      const forkLabel = `${forkCount} historical fork${forkCount === 1 ? "" : "s"}`;
      badgeText = `Audit DAG verified (${okCount} events • ${forkLabel}, non-linear)`;
      summaryHeading = "Hashes & DAG verified (non-linear historical forks)";
      summaryDetail = `${okCount}/${total} rows verified • ${forkLabel} • ${offPathCount} off-canonical-path event${offPathCount === 1 ? "" : "s"}`;
    }
  }

  return {
    tone,
    valid,
    hashesValid,
    dagValid,
    linearChain,
    total,
    okCount,
    issueCount,
    tamperedCount,
    brokenCount,
    missingCount,
    duplicateCount,
    forkCount,
    offPathCount,
    hashFormats,
    badgeText,
    summaryHeading,
    summaryDetail
  };
}

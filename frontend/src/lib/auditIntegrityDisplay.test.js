import { describe, expect, it } from "vitest";
import { summarizeAuditIntegrity } from "./auditIntegrityDisplay.js";

describe("summarizeAuditIntegrity", () => {
  it("reports valid_linear when hashes, DAG, and linear continuity all pass", () => {
    const summary = summarizeAuditIntegrity({
      valid: true,
      hashes_valid: true,
      dag_valid: true,
      linear_chain: true,
      total: 12,
      ok: 12,
      tampered: [],
      broken_chain: [],
      missing_hash: [],
      duplicate_hashes: [],
      forks: [],
      off_canonical_path_ids: [],
      hash_formats: { postgres_json_text: 0, node_json_stringify: 12 }
    });
    expect(summary.tone).toBe("valid_linear");
    expect(summary.valid).toBe(true);
    expect(summary.linearChain).toBe(true);
    expect(summary.badgeText).toContain("12 events");
  });

  it("distinguishes valid_dag_forked from both tampered and linear chains", () => {
    const summary = summarizeAuditIntegrity({
      valid: true,
      hashes_valid: true,
      dag_valid: true,
      linear_chain: false,
      total: 2073,
      ok: 2073,
      tampered: [],
      broken_chain: [],
      missing_hash: [],
      duplicate_hashes: [],
      forks: Array.from({ length: 10 }, (_, i) => ({ parent_id: String(i), child_ids: ["a", "b"] })),
      off_canonical_path_ids: Array.from({ length: 11 }, (_, i) => String(i)),
      hash_formats: { postgres_json_text: 839, node_json_stringify: 1234 }
    });
    expect(summary.tone).toBe("valid_dag_forked");
    expect(summary.valid).toBe(true);
    expect(summary.hashesValid).toBe(true);
    expect(summary.dagValid).toBe(true);
    expect(summary.linearChain).toBe(false);
    expect(summary.forkCount).toBe(10);
    expect(summary.offPathCount).toBe(11);
    expect(summary.badgeText).toContain("10 historical forks");
    expect(summary.badgeText).toContain("non-linear");
  });

  it("reports invalid on duplicate hashes or tampered rows", () => {
    const summary = summarizeAuditIntegrity({
      valid: false,
      hashes_valid: true,
      dag_valid: false,
      linear_chain: false,
      total: 5,
      ok: 5,
      tampered: [],
      broken_chain: [],
      missing_hash: [],
      duplicate_hashes: [{ id: "5", reason: "duplicate_row_hash" }],
      forks: [],
      off_canonical_path_ids: []
    });
    expect(summary.tone).toBe("invalid");
    expect(summary.dagValid).toBe(false);
    expect(summary.issueCount).toBe(1);
    expect(summary.badgeText).toContain("1 issue");
  });
});

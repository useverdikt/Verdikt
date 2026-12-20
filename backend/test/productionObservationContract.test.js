"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  productionSourceFromAuth,
  validateHttpProductionIngest,
  canonicalizeProductionSignalName
} = require("../src/lib/productionObservationContract");

const release = {
  environment: "prod",
  commit_sha: "abcdef1234567890abcdef1234567890abcdef12",
  verdict_issued_at: "2026-12-20T12:00:00.000Z"
};

function validBody(overrides = {}) {
  return {
    commit_sha: release.commit_sha,
    observed_at: "2026-12-20T13:00:00.000Z",
    signals: { errorRate: 0.4, p95: 220 },
    units: { errorRate: "percent", p95: "ms" },
    ...overrides
  };
}

describe("production observation ingest contract", () => {
  it("assigns api_human and api_agent from authenticated identity", () => {
    assert.equal(productionSourceFromAuth({ authType: "session" }), "api_human");
    assert.equal(productionSourceFromAuth({ authType: "api_key" }), "api_agent");
    assert.equal(productionSourceFromAuth({ authType: "session", source: "vcs_inference" }), "api_human");
    assert.equal(productionSourceFromAuth({}), null);
  });

  it("normalises aliases to canonical stored names", () => {
    assert.equal(canonicalizeProductionSignalName("errorRate"), "error_rate");
    assert.equal(canonicalizeProductionSignalName("p95"), "p95latency");
    const result = validateHttpProductionIngest(release, validBody());
    assert.equal(result.ok, true);
    assert.deepEqual(result.signals, { error_rate: 0.4, p95latency: 220 });
    assert.deepEqual(result.units, { error_rate: "percent", p95latency: "ms" });
  });

  it("rejects caller-supplied vcs counters and unknown names", () => {
    const vcs = validateHttpProductionIngest(
      release,
      validBody({ signals: { vcs_reverts: 1 }, units: { vcs_reverts: "count" } })
    );
    assert.equal(vcs.ok, false);
    assert.equal(vcs.code, "vcs_counters_not_accepted");

    const unknown = validateHttpProductionIngest(
      release,
      validBody({ signals: { errorrate: 0.4 }, units: { errorrate: "percent" } })
    );
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, "invalid_production_signals");
  });

  it("requires production environment, matching SHA, units, and verdict-to-now timing", () => {
    assert.equal(validateHttpProductionIngest({ ...release, environment: "staging" }, validBody()).code, "production_environment_required");
    assert.equal(
      validateHttpProductionIngest(release, validBody({ commit_sha: "ffffffffffffffffffffffffffffffffffffffff" })).code,
      "evidence_commit_mismatch"
    );
    assert.equal(validateHttpProductionIngest(release, validBody({ units: { errorRate: "ratio", p95: "ms" } })).ok, false);
    assert.equal(
      validateHttpProductionIngest(release, validBody({ observed_at: "2026-12-20T11:00:00.000Z" })).code,
      "observed_at_before_verdict"
    );
    const future = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    assert.equal(validateHttpProductionIngest(release, validBody({ observed_at: future })).code, "observed_at_in_future");
  });
});

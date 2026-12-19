"use strict";

/**
 * invariants.formal.test.js
 *
 * Exhaustive finite-state formal verification (model checking) of Verdikt's
 * core governance invariants. Unlike sampling tests, each proof enumerates
 * 100% of the reachable discrete state space and asserts zero counterexamples.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  BACKEND_RELEASE_STATUSES,
  isCertLikeStatus,
  isProdEnvironment
} = require("@useverdikt/shared/releaseStatus");
const {
  SEVERITY_LEVELS,
  severityToIndex,
  showstopperLabelToMaxWorstIndex,
  passesShowstopperGate
} = require("@useverdikt/shared/severity");
const { recordedStatusAgrees } = require("@useverdikt/shared/verdictEngine");
const { computeGateAllowance } = require("../src/services/gateAllowance");
const { computeGateAction, COLLECTION_GRACE_MS } = require("../src/services/releaseIdentity");
const { evaluationSkipReason } = require("../src/services/domain");
const { releaseVerdictLockedAgainstIngest } = require("../src/services/verdictEngine");
const { overrideRejection } = require("../src/services/releaseOverride");
const { revokeRejection } = require("../src/services/releaseRevoke");

const CANONICAL_GATE_ACTIONS = new Set([
  "merge",
  "collecting",
  "self_heal",
  "escalate",
  "recover_certification",
  "revoked"
]);

describe("Formal Proof 1: Exhaustive Gate Allowance & Gate Action State Space (7,680 states)", () => {
  const modes = ["default", "strict"];
  const bools = [false, true];
  const ages = [0, COLLECTION_GRACE_MS - 1, COLLECTION_GRACE_MS];
  const envs = ["pre-prod", "prod"];

  it("proves Theorems G1–G8 across 100% of the 7,680 discrete gate configurations", () => {
    let checked = 0;

    for (const status of BACKEND_RELEASE_STATUSES) {
      for (const mode of modes) {
        for (const isEmergencyRelease of bools) {
          for (const incidentCorroborated of bools) {
            for (const remediationDebtActive of bools) {
              for (const snapshotMissing of bools) {
                for (const evidenceIndependenceBlocked of bools) {
                  const {
                    gateAllowed,
                    strictBlocked,
                    blockedByRemediationDebt,
                    blockedByEvidenceIndependence
                  } = computeGateAllowance({
                    status,
                    mode,
                    isEmergencyRelease,
                    incidentCorroborated,
                    remediationDebtActive,
                    snapshotMissing,
                    evidenceIndependenceBlocked
                  });

                  for (const hasBlocking of bools) {
                    for (const hasMissing of bools) {
                      for (const collectionAgeMs of ages) {
                        for (const environment of envs) {
                          const release = {
                            status,
                            environment,
                            verdict_issued_at: status === "COLLECTING" ? null : "2026-01-01T00:00:00.000Z"
                          };
                          const prodLocked = status === "UNCERTIFIED" && isProdEnvironment(environment);
                          const action = computeGateAction({
                            status,
                            gateAllowed,
                            blockingSignals: hasBlocking ? ["accuracy"] : [],
                            missingRequiredSignals: hasMissing ? ["safety"] : [],
                            collectionAgeMs,
                            blockedByRemediationDebt,
                            snapshotMissing,
                            strictBlocked,
                            prodLocked,
                            blockedByEvidenceIndependence
                          });
                          checked += 1;

                          const ctx = JSON.stringify({
                            status, mode, isEmergencyRelease, incidentCorroborated,
                            remediationDebtActive, snapshotMissing, evidenceIndependenceBlocked,
                            hasBlocking, hasMissing, collectionAgeMs, environment, gateAllowed, action
                          });

                          // Theorem G7 (Action Totality): action is always a canonical verb.
                          assert.ok(CANONICAL_GATE_ACTIONS.has(action), `G7 violated: ${ctx}`);

                          // Theorem G1 (Merge Equivalence): action === "merge" ⇔ gateAllowed.
                          assert.equal(action === "merge", gateAllowed, `G1 violated: ${ctx}`);

                          // Theorem G2 (Revoked Dominance): CERTIFICATION_REVOKED always yields revoked & !gateAllowed.
                          if (status === "CERTIFICATION_REVOKED") {
                            assert.equal(gateAllowed, false, `G2(a) violated: ${ctx}`);
                            assert.equal(action, "revoked", `G2(b) violated: ${ctx}`);
                          }

                          // Theorem G3 (No Impossible Self-Heal): self_heal is NEVER returned when ingest is locked.
                          if (action === "self_heal") {
                            assert.equal(
                              releaseVerdictLockedAgainstIngest(release),
                              false,
                              `G3 violated (self_heal on locked release): ${ctx}`
                            );
                          }

                          // Theorem G4 (Collecting Priority over Debt): COLLECTING stays collecting/self_heal.
                          if (status === "COLLECTING") {
                            assert.equal(gateAllowed, false, `G4(a) violated: ${ctx}`);
                            assert.ok(
                              action === "collecting" || action === "self_heal",
                              `G4(b) violated: ${ctx}`
                            );
                          }

                          // Theorem G5 (Frozen Snapshot Required): cert-like without snapshot never merges.
                          if (snapshotMissing) {
                            assert.equal(gateAllowed, false, `G5(a) violated: ${ctx}`);
                            if (isCertLikeStatus(status)) {
                              assert.equal(action, "recover_certification", `G5(b) violated: ${ctx}`);
                            }
                          }

                          // Theorem G6 (Strict Mode Safety): strict blocks uncorroborated override and never self-heals.
                          if (
                            mode === "strict" &&
                            status === "CERTIFIED_WITH_OVERRIDE" &&
                            !(isEmergencyRelease && incidentCorroborated)
                          ) {
                            assert.equal(gateAllowed, false, `G6(a) violated: ${ctx}`);
                            assert.notEqual(action, "self_heal", `G6(b) violated: ${ctx}`);
                          }

                          // Theorem G8 (Evidence Independence Enforcement): CERTIFIED violating independence never merges or self-heals.
                          if (status === "CERTIFIED" && evidenceIndependenceBlocked) {
                            assert.equal(gateAllowed, false, `G8(a) violated: ${ctx}`);
                            assert.equal(action, "recover_certification", `G8(b) violated: ${ctx}`);
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    assert.equal(checked, 5 * 2 * 2 * 2 * 2 * 2 * 2 * 2 * 2 * 3 * 2);
  });
});

describe("Formal Proof 2: Release Verdict State Machine Transition Matrix & Reachability", () => {
  const envs = ["pre-prod", "staging", "prod", "production", "main", "master"];

  it("proves Theorems R2, R3, R-Lock, and Reachability across all (status × env) pairs", () => {
    for (const status of BACKEND_RELEASE_STATUSES) {
      for (const environment of envs) {
        const isProd = isProdEnvironment(environment);
        const row = {
          status,
          environment,
          verdict_issued_at: status === "COLLECTING" ? null : "2026-01-01T00:00:00.000Z"
        };

        // Theorem R2 (Engine Write Eligibility):
        // evaluationSkipReason === null ⇔ COLLECTING ∨ (UNCERTIFIED ∧ !isProd)
        const expectedEngineAllowed = status === "COLLECTING" || (status === "UNCERTIFIED" && !isProd);
        assert.equal(
          evaluationSkipReason(row) === null,
          expectedEngineAllowed,
          `R2 violated for status=${status}, env=${environment}`
        );

        // Theorem R-Lock (Ingest Lock Equivalence for verdicted states):
        // For every verdicted row, ingest is locked ⇔ engine write is forbidden.
        if (row.verdict_issued_at) {
          assert.equal(
            releaseVerdictLockedAgainstIngest(row),
            evaluationSkipReason(row) !== null,
            `R-Lock violated for status=${status}, env=${environment}`
          );
        } else {
          assert.equal(releaseVerdictLockedAgainstIngest(row), false);
        }

        // Theorem R3 (CERTIFICATION_REVOKED is strictly absorbing):
        if (status === "CERTIFICATION_REVOKED") {
          assert.notEqual(evaluationSkipReason(row), null, "R3(engine) violated");
          assert.equal(overrideRejection(status)?.statusCode, 409, "R3(override) violated");
          assert.equal(revokeRejection(status)?.statusCode, 400, "R3(revoke) violated");
        }

        // Override eligibility: allowed iff COLLECTING or UNCERTIFIED
        const expectedOverrideAllowed = status === "COLLECTING" || status === "UNCERTIFIED";
        assert.equal(
          overrideRejection(status) === null,
          expectedOverrideAllowed,
          `Override guard violated for status=${status}`
        );

        // Revoke eligibility: allowed iff CERTIFIED or CERTIFIED_WITH_OVERRIDE
        assert.equal(
          revokeRejection(status) === null,
          isCertLikeStatus(status),
          `Revoke guard violated for status=${status}`
        );
      }
    }
  });

  it("proves BFS reachability closure: all transitions stay within BACKEND_RELEASE_STATUSES and REVOKED has out-degree 0", () => {
    const validSet = new Set(BACKEND_RELEASE_STATUSES);
    const transitionsFrom = (status, environment) => {
      const next = new Set();
      const row = { status, environment };
      if (evaluationSkipReason(row) === null) {
        next.add("COLLECTING");
        next.add("CERTIFIED");
        next.add("UNCERTIFIED");
      }
      if (overrideRejection(status) === null) {
        next.add("CERTIFIED_WITH_OVERRIDE");
      }
      if (revokeRejection(status) === null) {
        next.add("CERTIFICATION_REVOKED");
      }
      return [...next];
    };

    for (const env of ["pre-prod", "prod"]) {
      const visited = new Set(["COLLECTING"]);
      const queue = ["COLLECTING"];
      while (queue.length > 0) {
        const cur = queue.shift();
        for (const nxt of transitionsFrom(cur, env)) {
          assert.ok(validSet.has(nxt), `Unregistered status reachable: ${nxt}`);
          if (!visited.has(nxt)) {
            visited.add(nxt);
            queue.push(nxt);
          }
        }
      }
      assert.deepEqual([...visited].sort(), [...validSet].sort(), `Every status should be reachable in ${env}`);
      assert.deepEqual(transitionsFrom("CERTIFICATION_REVOKED", env), [], `REVOKED must have out-degree 0 in ${env}`);
    }
  });
});

describe("Formal Proof 3: Recorded Status Agreement & Severity Lattice Exhaustive Proofs", () => {
  it("proves recordedStatusAgrees across all (recordedStatus × engineStatus) combinations", () => {
    const engineStatuses = ["CERTIFIED", "UNCERTIFIED"];
    for (const rec of BACKEND_RELEASE_STATUSES) {
      for (const eng of engineStatuses) {
        const agrees = recordedStatusAgrees(rec, eng);
        if (rec === "COLLECTING") assert.equal(agrees, false);
        else if (rec === "CERTIFIED") assert.equal(agrees, eng === "CERTIFIED");
        else if (rec === "UNCERTIFIED") assert.equal(agrees, eng === "UNCERTIFIED");
        else if (rec === "CERTIFIED_WITH_OVERRIDE") assert.equal(agrees, eng === "UNCERTIFIED");
        else if (rec === "CERTIFICATION_REVOKED") assert.equal(agrees, true);
      }
    }
  });

  it("proves severity showstopper gate is monotone across all SEVERITY_LEVELS × SEVERITY_LEVELS pairs", () => {
    const indices = SEVERITY_LEVELS.map((lvl) => ({ lvl, idx: severityToIndex(lvl) }));
    for (let i = 1; i < indices.length; i++) {
      assert.ok(indices[i].idx > indices[i - 1].idx, "severityToIndex must be strictly increasing");
    }
    for (const showstopper of SEVERITY_LEVELS) {
      const maxWorst = showstopperLabelToMaxWorstIndex(showstopper);
      for (const observed of SEVERITY_LEVELS) {
        const obsIdx = severityToIndex(observed);
        const pass = passesShowstopperGate(obsIdx, maxWorst);
        // Any bug at or more severe than the showstopper (smaller index = more severe) must fail
        // unless showstopper is "none".
        if (observed === showstopper && showstopper !== "none") {
          assert.equal(pass, false, `Observed ${observed} should fail ${showstopper} showstopper`);
        }
        // Monotonicity: larger index = more severe. If observed fails, every MORE severe level must also fail.
        if (!pass) {
          for (const moreSevere of SEVERITY_LEVELS) {
            if (severityToIndex(moreSevere) >= obsIdx) {
              assert.equal(
                passesShowstopperGate(severityToIndex(moreSevere), maxWorst),
                false,
                `Monotonicity violated: ${moreSevere} passed while less-severe ${observed} failed for ${showstopper}`
              );
            }
          }
        }
      }
    }
  });
});

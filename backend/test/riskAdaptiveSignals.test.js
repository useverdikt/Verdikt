"use strict";

require("./helpers/backendFixtures");

const crypto = require("crypto");
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const { queryOne } = require("../src/database");
const { createApp } = require("./helpers/backendFixtures");
const {
  matchesPathPattern,
  buildReleaseRiskProfile,
  applyRiskAdaptiveRequirements
} = require("../src/lib/riskAdaptiveSignals");
const { verifyIndependentBundle } = require("@useverdikt/shared/independentVerify");

describe("riskAdaptiveSignals — unit", () => {
  it("matches glob patterns accurately and linearly without ReDoS", () => {
    assert.equal(matchesPathPattern("backend/src/auth/jwt.js", "**/auth/**"), true);
    assert.equal(matchesPathPattern("auth/login.ts", "**/auth/**"), true);
    assert.equal(matchesPathPattern("backend/migrations/postgres/053_test.sql", "**/*.sql"), true);
    assert.equal(matchesPathPattern("package-lock.json", "**/package-lock.json"), true);
    assert.equal(matchesPathPattern("services/api/openapi.yaml", "**/openapi.*"), true);
    assert.equal(matchesPathPattern("README.md", "**/auth/**"), false);

    // Adversarial long path should finish instantaneously
    const t0 = Date.now();
    const longPath = `${"a/".repeat(60)}${"x".repeat(120)}.txt`;
    assert.equal(matchesPathPattern(longPath, "**/a/**/b/**"), false);
    assert.ok(Date.now() - t0 < 50);
  });

  it("classifies low-risk vs high-risk diffs and custom rules deterministically", () => {
    const low = buildReleaseRiskProfile({
      changedFiles: ["README.md", "frontend/src/App.css"],
      releaseType: "model_update"
    });
    assert.equal(low.risk_level, "low");
    assert.deepEqual(low.matched_domains, []);
    assert.deepEqual(low.recommended_signals, []);

    const high = buildReleaseRiskProfile({
      changedFiles: ["backend/src/auth/jwt.js", "package-lock.json", "docs/openapi.yaml"],
      releaseType: "model_update"
    });
    assert.equal(high.risk_level, "high");
    assert.deepEqual(high.matched_domains, ["security", "dependencies", "api_contract"]);
    assert.ok(high.recommended_signals.includes("security_critical"));
    assert.ok(high.recommended_signals.includes("dependency_critical"));
    assert.ok(high.recommended_signals.includes("breaking_api_changes"));

    const custom = buildReleaseRiskProfile({
      changedFiles: ["src/payments/stripe.js"],
      customRules: [
        { id: "payments", name: "payments", risk_level: "high", path_patterns: ["src/payments/**"], signal_ids: ["breaking_api_changes"] }
      ]
    });
    assert.equal(custom.risk_level, "high");
    assert.deepEqual(custom.matched_domains, ["payments"]);
    assert.deepEqual(custom.recommended_signals, ["breaking_api_changes"]);
  });

  it("elevates only adopted signals under enforce mode, never mutates base thresholds, and preserves snapshot shape", () => {
    const baseThresholds = {
      accuracy: { min: 85, max: null, required_for_certification: true },
      security_critical: { min: null, max: 0, required_for_certification: false }
    };
    const profile = buildReleaseRiskProfile({
      changedFiles: ["backend/src/auth/jwt.js", "package-lock.json"]
    });

    const offRes = applyRiskAdaptiveRequirements({ thresholdMap: baseThresholds, riskProfile: profile, mode: "off" });
    assert.equal(offRes.effectiveThresholdMap.security_critical.required_for_certification, false);
    assert.deepEqual(offRes.summary.elevated_signals, []);

    const advRes = applyRiskAdaptiveRequirements({ thresholdMap: baseThresholds, riskProfile: profile, mode: "advisory" });
    assert.equal(advRes.effectiveThresholdMap.security_critical.required_for_certification, false);
    assert.deepEqual(advRes.summary.elevated_signals, []);
    assert.ok(advRes.summary.recommended_signals.includes("security_critical"));
    assert.ok(advRes.summary.unadopted_recommended_signals.includes("dependency_critical"));

    const enfRes = applyRiskAdaptiveRequirements({ thresholdMap: baseThresholds, riskProfile: profile, mode: "enforce" });
    // Base thresholdMap was NOT mutated
    assert.equal(baseThresholds.security_critical.required_for_certification, false);
    // Adopted optional signal was elevated with exact canonical keys
    assert.deepEqual(enfRes.effectiveThresholdMap.security_critical, {
      min: null,
      max: 0,
      required_for_certification: true
    });
    assert.deepEqual(enfRes.summary.elevated_signals, ["security_critical"]);
    assert.ok(enfRes.summary.unadopted_recommended_signals.includes("dependency_critical"));
  });
});

describe("Risk-Adaptive Required Signals — HTTP end-to-end", () => {
  const app = createApp();

  async function signVerdiktWebhook(workspaceId, body) {
    const { getPlaintextInboundSecret } = require("../src/services/inboundWebhookSecrets");
    const secret = (await getPlaintextInboundSecret(workspaceId)) || process.env.WEBHOOK_SECRET;
    const raw = JSON.stringify(body);
    const sig = crypto.createHmac("sha256", secret).update(raw).digest("hex");
    return { raw, signature: `sha256=${sig}` };
  }

  async function setupWorkspace(prefix) {
    const email = `${prefix}_${crypto.randomBytes(4).toString("hex")}@test.local`;
    const human = request.agent(app);
    await human.post("/api/auth/register").send({ email, password: "password123", name: prefix }).expect(200);
    await human.post("/api/auth/login").send({ email, password: "password123" }).expect(200);
    const me = await human.get("/api/auth/me").expect(200);
    const ws = me.body.user.workspace_id;
    await human
      .post(`/api/workspaces/${ws}/signal-definitions/adopt`)
      .send({ signal_id: "accuracy", required_for_certification: true })
      .expect(200);
    await human
      .post(`/api/workspaces/${ws}/signal-definitions/adopt`)
      .send({ signal_id: "security_critical", required_for_certification: false })
      .expect(200);
    await human
      .post(`/api/workspaces/${ws}/signal-definitions/adopt`)
      .send({ signal_id: "dependency_critical", required_for_certification: false })
      .expect(200);
    await human
      .post(`/api/workspaces/${ws}/signal-definitions/adopt`)
      .send({ signal_id: "breaking_api_changes", required_for_certification: false })
      .expect(200);
    return { human, ws };
  }

  it("defaults to off, enforces human-only control plane & validation, and supports advisory mode without blocking", async () => {
    const { human, ws } = await setupWorkspace("risk_rbac");
    const init = await human.get(`/api/workspaces/${ws}/policies`).expect(200);
    assert.equal(init.body.policies.risk_adaptive_signals_mode, "off");
    assert.deepEqual(init.body.policies.risk_rules, []);

    const key = (await human.post(`/api/workspaces/${ws}/api-keys`).send({ name: "agent-1" }).expect(201)).body.api_key;
    await request(app)
      .post(`/api/workspaces/${ws}/policies`)
      .set("Authorization", `Bearer ${key}`)
      .send({ risk_adaptive_signals_mode: "enforce" })
      .expect(403);

    await human
      .post(`/api/workspaces/${ws}/policies`)
      .send({ risk_adaptive_signals_mode: "invalid_mode" })
      .expect(400);

    // Reject non-array changed_files
    await human
      .post(`/api/workspaces/${ws}/releases`)
      .send({ version: "bad-files", release_type: "model_update", changed_files: "auth/jwt.js" })
      .expect(400);

    // Advisory mode: surfaces risk_profile without elevating required signals
    await human
      .post(`/api/workspaces/${ws}/policies`)
      .send({ risk_adaptive_signals_mode: "advisory" })
      .expect(200);

    const rel = (
      await human
        .post(`/api/workspaces/${ws}/releases`)
        .send({ version: "adv-auth-v1", release_type: "model_update", changed_files: ["backend/src/auth/jwt.js"] })
        .expect(201)
    ).body;
    assert.equal(rel.risk_profile.risk_level, "high");
    assert.deepEqual(rel.risk_profile.matched_domains, ["security"]);

    await human
      .post(`/api/releases/${rel.id}/signals`)
      .send({ source: "manual", signals: { accuracy: 95 } })
      .expect(200);

    const gate = (await human.get(`/api/releases/${rel.id}/gate`).expect(200)).body;
    assert.equal(gate.status, "CERTIFIED");
    assert.equal(gate.action, "merge");
    assert.equal(gate.risk_profile.mode, "advisory");
    assert.deepEqual(gate.risk_profile.elevated_signals, []);
  });

  it("enforces risk-adaptive required signals on sensitive diffs, lets routine diffs certify fast, and passes offline verifyIndependentBundle", async () => {
    const { human, ws } = await setupWorkspace("risk_enforce");
    await human
      .post(`/api/workspaces/${ws}/policies`)
      .send({ risk_adaptive_signals_mode: "enforce" })
      .expect(200);

    // 1. Low-risk docs/CSS PR certifies immediately with only accuracy
    const lowRel = (
      await human
        .post(`/api/workspaces/${ws}/releases`)
        .send({ version: "docs-v1", release_type: "model_update", changed_files: ["README.md", "frontend/src/App.css"] })
        .expect(201)
    ).body;
    await human
      .post(`/api/releases/${lowRel.id}/signals`)
      .send({ source: "manual", signals: { accuracy: 95 } })
      .expect(200);
    const lowGate = (await human.get(`/api/releases/${lowRel.id}/gate`).expect(200)).body;
    assert.equal(lowGate.status, "CERTIFIED");
    assert.equal(lowGate.action, "merge");
    assert.deepEqual(lowGate.risk_profile.elevated_signals, []);

    // 2. High-risk auth PR stays COLLECTING until security_critical arrives
    const highSha = crypto.randomBytes(20).toString("hex");
    const highRel = (
      await human
        .post(`/api/workspaces/${ws}/releases`)
        .send({
          version: "auth-v1",
          release_type: "model_update",
          commit_sha: highSha,
          changed_files: ["backend/src/auth/jwt.js"]
        })
        .expect(201)
    ).body;

    const partial = (
      await human
        .post(`/api/releases/${highRel.id}/signals`)
        .send({ source: "manual", signals: { accuracy: 95 } })
        .expect(200)
    ).body;
    assert.equal(partial.status, "COLLECTING");
    assert.ok(partial.missing_required_signals.includes("security_critical"));

    const collectingGate = (await human.get(`/api/releases/${highRel.id}/gate`).expect(200)).body;
    assert.equal(collectingGate.can_merge, false);
    assert.deepEqual(collectingGate.risk_profile.elevated_signals, ["security_critical"]);
    const missingBlocker = collectingGate.blockers.find(
      (b) => b.type === "missing_signal" && b.signal_id === "security_critical"
    );
    assert.ok(missingBlocker, "should expose risk-elevated missing_signal blocker");
    assert.equal(missingBlocker.risk_elevated, true);

    // 3. Submit clean SARIF via CI webhook -> security_critical: 0 -> CERTIFIED & passes verifyIndependentBundle!
    const ciBody = {
      commit_sha: highSha,
      sarif: {
        version: "2.1.0",
        runs: [{ tool: { driver: { name: "semgrep", rules: [] } }, results: [] }]
      }
    };
    const signed = await signVerdiktWebhook(ws, ciBody);
    await request(app)
      .post(`/api/workspaces/${ws}/integrations/ci`)
      .set("Content-Type", "application/json")
      .set("x-verdikt-signature", signed.signature)
      .send(signed.raw)
      .expect(200);

    const certGate = (await human.get(`/api/releases/${highRel.id}/gate`).expect(200)).body;
    assert.equal(certGate.status, "CERTIFIED");
    assert.equal(certGate.action, "merge");

    // Verify frozen snapshot recorded security_critical as required_for_certification = true
    const snap = await queryOne(
      "SELECT threshold_snapshot_json FROM certification_snapshots WHERE release_id = $1",
      [highRel.id]
    );
    const snapThresholds = JSON.parse(snap.threshold_snapshot_json);
    assert.equal(snapThresholds.security_critical.required_for_certification, true);

    // Sign and verify offline independent cert bundle
    const { signCertificationRecord } = require("../src/services/certSigner");
    const { getReleaseIntelligence } = require("../src/services/intelligenceBuilder");
    const releaseRow = await queryOne("SELECT * FROM releases WHERE id = $1", [highRel.id]);
    const intel = await getReleaseIntelligence(highRel.id);
    await signCertificationRecord(releaseRow, intel?.verdict || {});

    const bundleRes = await request(app).get(`/api/releases/${highRel.id}/cert/bundle`).expect(200);
    const verified = verifyIndependentBundle(bundleRes.body);
    assert.equal(verified.ok, true);
    assert.equal(verified.checks.payload_binds, true);
    assert.equal(verified.checks.evidence_hash, true);

    // 4. High-risk auth PR with critical finding fails UNCERTIFIED
    const badRel = (
      await human
        .post(`/api/workspaces/${ws}/releases`)
        .send({ version: "auth-bad-v1", release_type: "model_update", changed_files: ["backend/src/auth/jwt.js"] })
        .expect(201)
    ).body;
    await human
      .post(`/api/releases/${badRel.id}/signals`)
      .send({ source: "manual", signals: { accuracy: 96, security_critical: 2 } })
      .expect(200);
    const badGate = (await human.get(`/api/releases/${badRel.id}/gate`).expect(200)).body;
    assert.equal(badGate.status, "UNCERTIFIED");
    assert.equal(badGate.can_merge, false);
    assert.ok(badGate.blocking_signals.includes("security_critical"));
  });

  it("supports custom workspace risk_rules and CI webhook changed_files enrichment while collecting", async () => {
    const { human, ws } = await setupWorkspace("risk_custom");
    await human
      .post(`/api/workspaces/${ws}/policies`)
      .send({
        risk_adaptive_signals_mode: "enforce",
        risk_rules: [
          {
            id: "payments",
            name: "payments",
            risk_level: "high",
            path_patterns: ["src/payments/**"],
            signal_ids: ["breaking_api_changes"]
          }
        ]
      })
      .expect(200);

    // Custom rule triggers on src/payments/checkout.js
    const payRel = (
      await human
        .post(`/api/workspaces/${ws}/releases`)
        .send({ version: "pay-v1", release_type: "model_update", changed_files: ["src/payments/checkout.js"] })
        .expect(201)
    ).body;
    const payIngest = (
      await human
        .post(`/api/releases/${payRel.id}/signals`)
        .send({ source: "manual", signals: { accuracy: 95 } })
        .expect(200)
    ).body;
    assert.equal(payIngest.status, "COLLECTING");
    assert.ok(payIngest.missing_required_signals.includes("breaking_api_changes"));

    // CI webhook enriches changed_files on a COLLECTING release
    const sha = crypto.randomBytes(20).toString("hex");
    const ciRel = (
      await human
        .post(`/api/workspaces/${ws}/releases`)
        .send({ version: "ci-enrich-v1", release_type: "model_update", commit_sha: sha })
        .expect(201)
    ).body;
    const ciBody = {
      commit_sha: sha,
      changed_files: ["package-lock.json"],
      signals: { accuracy: 95 }
    };
    const signed = await signVerdiktWebhook(ws, ciBody);
    const ciRes = (
      await request(app)
        .post(`/api/workspaces/${ws}/integrations/ci`)
        .set("Content-Type", "application/json")
        .set("x-verdikt-signature", signed.signature)
        .send(signed.raw)
        .expect(200)
    ).body;
    assert.equal(ciRes.status, "COLLECTING");
    assert.ok(ciRes.missing_required_signals.includes("dependency_critical"));
  });
});

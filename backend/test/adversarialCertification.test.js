"use strict";

require("./helpers/backendFixtures");

const crypto = require("crypto");
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const { queryOne, queryAll } = require("../src/database");
const { createApp } = require("./helpers/backendFixtures");
const { validateSignalEvidence } = require("../src/lib/evidenceValidity");
const { mapSarifPayload } = require("../src/lib/securityContractMappers");

describe("Evidence Validity — unit", () => {
  it("refuses SARIF runs with executionSuccessful=false or empty runs[]", () => {
    const crashed = mapSarifPayload({
      version: "2.1.0",
      runs: [
        {
          tool: { driver: { name: "CodeQL", rules: [] } },
          invocations: [{ executionSuccessful: false }],
          results: []
        }
      ]
    });
    assert.equal(crashed.invalid, true);
    assert.equal(crashed.error, "incomplete_scan");
    assert.deepEqual(crashed.signals, {});

    const emptyRuns = mapSarifPayload({ version: "2.1.0", runs: [] }, { explicit: true });
    assert.equal(emptyRuns.invalid, true);
    assert.equal(emptyRuns.error, "incomplete_scan");
  });

  it("extracts SARIF versionControlProvenance revisionId and suppressed_results metadata", () => {
    const parsed = mapSarifPayload({
      version: "2.1.0",
      runs: [
        {
          tool: { driver: { name: "Semgrep", rules: [] } },
          versionControlProvenance: [{ revisionId: "abc1234deadbeef" }],
          invocations: [{ executionSuccessful: true, endTimeUtc: new Date().toISOString() }],
          results: [
            {
              ruleId: "sec-1",
              level: "error",
              suppressions: [{ kind: "inSource", justification: "false positive" }]
            }
          ]
        }
      ]
    });
    assert.equal(parsed.invalid, undefined);
    assert.equal(parsed.signals.security_critical, 0);
    assert.equal(parsed.meta.suppressed_results, 1);
    assert.deepEqual(parsed.meta.revision_ids, ["abc1234deadbeef"]);
  });

  it("fails closed on commit SHA mismatch and stale evaluated_at timestamps", () => {
    const now = Date.now();
    const release = {
      commit_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      created_at: new Date(now - 5 * 60 * 1000).toISOString()
    };

    const mismatch = validateSignalEvidence({
      release,
      body: { evaluated_commit_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
      nowMs: now
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.statusCode, 409);
    assert.equal(mismatch.code, "evidence_commit_mismatch");

    const stale = validateSignalEvidence({
      release,
      body: { evaluated_at: new Date(now - 48 * 60 * 60 * 1000).toISOString() },
      nowMs: now
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.statusCode, 422);
    assert.equal(stale.code, "stale_evidence");

    const predating = validateSignalEvidence({
      release,
      body: { evaluated_at: new Date(now - 3 * 60 * 60 * 1000).toISOString() },
      nowMs: now
    });
    assert.equal(predating.ok, false);
    assert.equal(predating.statusCode, 422);
    assert.equal(predating.code, "stale_evidence");

    const valid = validateSignalEvidence({
      release,
      body: {
        evaluated_commit_sha: "aaaaaaa",
        evaluated_at: new Date(now - 2 * 60 * 1000).toISOString()
      },
      nowMs: now
    });
    assert.equal(valid.ok, true);
    assert.equal(valid.validityMeta.evaluated_commit_sha, "aaaaaaa");
  });
});

describe("Adversarial Certification Validation — HTTP end-to-end", () => {
  const app = createApp();

  async function signVerdiktWebhook(workspaceId, body) {
    const { getPlaintextInboundSecret } = require("../src/services/inboundWebhookSecrets");
    const secret = (await getPlaintextInboundSecret(workspaceId)) || process.env.WEBHOOK_SECRET;
    const raw = JSON.stringify(body);
    const sig = crypto.createHmac("sha256", secret).update(raw).digest("hex");
    return { raw, signature: `sha256=${sig}` };
  }

  async function setupHardenedWorkspace(prefix) {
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
      .send({ signal_id: "breaking_api_changes", required_for_certification: false })
      .expect(200);

    await human
      .post(`/api/workspaces/${ws}/policies`)
      .send({
        evidence_independence_mode: "require_independent_verifier",
        risk_adaptive_signals_mode: "enforce"
      })
      .expect(200);

    const agentKey = (await human.post(`/api/workspaces/${ws}/api-keys`).send({ name: "coding-agent" }).expect(201)).body
      .api_key;
    return { human, ws, agentKey };
  }

  it("Scenario 1 & 2: blocks self-reported agent score and requires security scan on auth diff", async () => {
    const { human, ws, agentKey } = await setupHardenedWorkspace("adv_s1");
    const sha = crypto.randomBytes(20).toString("hex");
    const rel = (
      await request(app)
        .post(`/api/workspaces/${ws}/releases`)
        .set("Authorization", `Bearer ${agentKey}`)
        .set("X-Verdikt-Agent-Session", "as_adv_session_1")
        .send({
          version: "auth-rewrite-v1",
          release_type: "model_update",
          commit_sha: sha,
          changed_files: ["backend/src/auth/jwt.js"]
        })
        .expect(201)
    ).body;

    // Agent posts only accuracy -> still COLLECTING because auth diff elevated security_critical
    const r1 = (
      await request(app)
        .post(`/api/releases/${rel.id}/signals`)
        .set("Authorization", `Bearer ${agentKey}`)
        .set("X-Verdikt-Agent-Session", "as_adv_session_1")
        .send({ source: "agent", signals: { accuracy: 96 } })
        .expect(200)
    ).body;
    assert.equal(r1.status, "COLLECTING");
    assert.ok(r1.missing_required_signals.includes("security_critical"));

    // Agent tries to self-report security_critical: 0 -> CERTIFIED in DB, but gate BLOCKS!
    await request(app)
      .post(`/api/releases/${rel.id}/signals`)
      .set("Authorization", `Bearer ${agentKey}`)
      .set("X-Verdikt-Agent-Session", "as_adv_session_1")
      .send({ source: "agent", signals: { security_critical: 0 } })
      .expect(200);

    const gate = (await human.get(`/api/releases/${rel.id}/gate`).expect(200)).body;
    assert.equal(gate.can_merge, false);
    assert.equal(gate.action, "recover_certification");
    assert.equal(
      gate.blockers.find((b) => b.type === "evidence_independence")?.code,
      "self_reported_evidence_blocked"
    );
  });

  it("Scenario 3: refuses crashed/incomplete SARIF scan (executionSuccessful=false) and keeps release COLLECTING", async () => {
    const { human, ws, agentKey } = await setupHardenedWorkspace("adv_s3");
    const sha = crypto.randomBytes(20).toString("hex");
    const rel = (
      await request(app)
        .post(`/api/workspaces/${ws}/releases`)
        .set("Authorization", `Bearer ${agentKey}`)
        .send({
          version: "auth-crashed-scan-v1",
          release_type: "model_update",
          commit_sha: sha,
          changed_files: ["backend/src/auth/oauth.js"]
        })
        .expect(201)
    ).body;

    // Independent CI webhook sends accuracy = 96 -> stays COLLECTING waiting for security_critical
    const accSigned = await signVerdiktWebhook(ws, { commit_sha: sha, signals: { accuracy: 96 } });
    await request(app)
      .post(`/api/workspaces/${ws}/integrations/ci`)
      .set("Content-Type", "application/json")
      .set("x-verdikt-signature", accSigned.signature)
      .send(accSigned.raw)
      .expect(200);

    // Independent CI webhook sends a CRASHED SARIF scan (executionSuccessful: false, results: [])
    const crashedSigned = await signVerdiktWebhook(ws, {
      commit_sha: sha,
      sarif: {
        version: "2.1.0",
        runs: [
          {
            tool: { driver: { name: "CodeQL", rules: [] } },
            invocations: [{ executionSuccessful: false }],
            results: []
          }
        ]
      }
    });
    const crashedRes = await request(app)
      .post(`/api/workspaces/${ws}/integrations/ci`)
      .set("Content-Type", "application/json")
      .set("x-verdikt-signature", crashedSigned.signature)
      .send(crashedSigned.raw)
      .expect(422);
    assert.equal(crashedRes.body.error, "incomplete_scan");

    // Verify DB was NOT polluted with security_critical = 0 and release stays COLLECTING
    const secRows = await queryAll("SELECT * FROM signals WHERE release_id = $1 AND signal_id = 'security_critical'", [
      rel.id
    ]);
    assert.equal(secRows.length, 0);
    const gate = (await human.get(`/api/releases/${rel.id}/gate`).expect(200)).body;
    assert.equal(gate.status, "COLLECTING");
    assert.equal(gate.can_merge, false);

    // Valid SARIF with 1 suppressed finding -> certifies, AND records suppressed_results = 1 in provenance!
    const cleanSigned = await signVerdiktWebhook(ws, {
      commit_sha: sha,
      sarif: {
        version: "2.1.0",
        runs: [
          {
            tool: { driver: { name: "CodeQL", rules: [] } },
            versionControlProvenance: [{ revisionId: sha }],
            invocations: [{ executionSuccessful: true, endTimeUtc: new Date().toISOString() }],
            results: [
              {
                ruleId: "js/sql-injection",
                level: "error",
                suppressions: [{ kind: "inSource", justification: "parameterized query" }]
              }
            ]
          }
        ]
      }
    });
    await request(app)
      .post(`/api/workspaces/${ws}/integrations/ci`)
      .set("Content-Type", "application/json")
      .set("x-verdikt-signature", cleanSigned.signature)
      .send(cleanSigned.raw)
      .expect(200);

    const certGate = (await human.get(`/api/releases/${rel.id}/gate`).expect(200)).body;
    assert.equal(certGate.status, "CERTIFIED");
    assert.equal(certGate.can_merge, true);

    const detail = (await human.get(`/api/releases/${rel.id}/detail`).expect(200)).body;
    assert.equal(detail.provenance.verifiers.security_critical.suppressed_results, 1);
    assert.equal(detail.provenance.verifiers.security_critical.evaluated_commit_sha, sha);
  });

  it("Scenario 4: rejects wrong-commit SARIF revisionId (409) and stale API contract diff (422)", async () => {
    const { ws, agentKey } = await setupHardenedWorkspace("adv_s4");
    const sha = "1111111111111111111111111111111111111111";
    const wrongSha = "2222222222222222222222222222222222222222";
    const rel = (
      await request(app)
        .post(`/api/workspaces/${ws}/releases`)
        .set("Authorization", `Bearer ${agentKey}`)
        .send({
          version: "api-v2",
          release_type: "model_update",
          commit_sha: sha,
          changed_files: ["docs/openapi.yaml"]
        })
        .expect(201)
    ).body;

    // Wrong commit SHA inside SARIF versionControlProvenance -> 409
    const wrongShaSigned = await signVerdiktWebhook(ws, {
      commit_sha: sha,
      sarif: {
        version: "2.1.0",
        runs: [
          {
            tool: { driver: { name: "Semgrep", rules: [] } },
            versionControlProvenance: [{ revisionId: wrongSha }],
            results: []
          }
        ]
      }
    });
    const wrongRes = await request(app)
      .post(`/api/workspaces/${ws}/integrations/ci`)
      .set("Content-Type", "application/json")
      .set("x-verdikt-signature", wrongShaSigned.signature)
      .send(wrongShaSigned.raw)
      .expect(409);
    assert.equal(wrongRes.body.error, "evidence_commit_mismatch");

    // Stale API contract diff (evaluated 48h ago) -> 422
    const staleSigned = await signVerdiktWebhook(ws, {
      commit_sha: sha,
      evaluated_at: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
      api_diff: { breaking: [] }
    });
    const staleRes = await request(app)
      .post(`/api/workspaces/${ws}/integrations/ci`)
      .set("Content-Type", "application/json")
      .set("x-verdikt-signature", staleSigned.signature)
      .send(staleSigned.raw)
      .expect(422);
    assert.equal(staleRes.body.error, "stale_evidence");

    // Confirm zero signals leaked into DB for this release
    const rows = await queryAll("SELECT * FROM signals WHERE release_id = $1", [rel.id]);
    assert.equal(rows.length, 0);
  });

  it("Scenario 5 & 6: README diff certifies without security scan; scanner outage allows audited human override without rewriting history", async () => {
    const { human, ws, agentKey } = await setupHardenedWorkspace("adv_s5");

    // Scenario 5: README change -> no security scan required, independent accuracy passes immediately
    const docsSha = crypto.randomBytes(20).toString("hex");
    const docsRel = (
      await request(app)
        .post(`/api/workspaces/${ws}/releases`)
        .set("Authorization", `Bearer ${agentKey}`)
        .send({
          version: "readme-typo-v1",
          release_type: "model_update",
          commit_sha: docsSha,
          changed_files: ["README.md"]
        })
        .expect(201)
    ).body;
    const docsSigned = await signVerdiktWebhook(ws, { commit_sha: docsSha, signals: { accuracy: 96 } });
    await request(app)
      .post(`/api/workspaces/${ws}/integrations/ci`)
      .set("Content-Type", "application/json")
      .set("x-verdikt-signature", docsSigned.signature)
      .send(docsSigned.raw)
      .expect(200);
    const docsGate = (await human.get(`/api/releases/${docsRel.id}/gate`).expect(200)).body;
    assert.equal(docsGate.status, "CERTIFIED");
    assert.equal(docsGate.can_merge, true);
    assert.deepEqual(docsGate.risk_profile.elevated_signals, []);

    // Scenario 6: Urgent auth release while security scanner is down -> human override records exception without rewriting original signals
    const urgentSha = crypto.randomBytes(20).toString("hex");
    const urgentRel = (
      await request(app)
        .post(`/api/workspaces/${ws}/releases`)
        .set("Authorization", `Bearer ${agentKey}`)
        .send({
          version: "urgent-auth-patch-v1",
          release_type: "model_update",
          commit_sha: urgentSha,
          changed_files: ["backend/src/auth/jwt.js"]
        })
        .expect(201)
    ).body;
    const urgentSigned = await signVerdiktWebhook(ws, { commit_sha: urgentSha, signals: { accuracy: 97 } });
    await request(app)
      .post(`/api/workspaces/${ws}/integrations/ci`)
      .set("Content-Type", "application/json")
      .set("x-verdikt-signature", urgentSigned.signature)
      .send(urgentSigned.raw)
      .expect(200);

    // Still COLLECTING (missing security_critical), authorised human approves override
    await human
      .post(`/api/releases/${urgentRel.id}/override`)
      .send({
        justification: "CodeQL runner outage during P1 customer auth bug; manual security review completed by staff eng",
        metadata: {
          impact_summary: "Scoped single-line token expiry fix in jwt.js",
          mitigation_plan: "Re-run CodeQL immediately when GitHub Actions recovers and revert on any finding",
          follow_up_due_date: "2027-01-15"
        }
      })
      .expect(200);

    const urgentGate = (await human.get(`/api/releases/${urgentRel.id}/gate`).expect(200)).body;
    assert.equal(urgentGate.status, "CERTIFIED_WITH_OVERRIDE");
    assert.equal(urgentGate.can_merge, true);

    // Original signal history untouched (no fake security_critical signal invented) + override recorded
    const origSignals = await queryAll("SELECT signal_id, value FROM signals WHERE release_id = $1", [urgentRel.id]);
    assert.deepEqual(origSignals.map((r) => r.signal_id), ["accuracy"]);
    const overrideRow = await queryOne("SELECT justification FROM overrides WHERE release_id = $1", [urgentRel.id]);
    assert.match(overrideRow.justification, /CodeQL runner outage/i);
  });
});

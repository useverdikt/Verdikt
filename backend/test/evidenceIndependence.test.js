"use strict";

require("./helpers/backendFixtures");

const crypto = require("crypto");
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const { queryOne } = require("../src/database");
const { createApp, signGithubPayload } = require("./helpers/backendFixtures");
const {
  evaluateEvidenceIndependencePolicy,
  buildSignalProvenance,
  summarizeReleaseProvenance
} = require("../src/lib/provenance");

describe("evaluateEvidenceIndependencePolicy — unit", () => {
  const agentAuthor = { author_type: "agent", actor_id: "key_author", agent_session_id: "as_author_1" };

  function makeProv(entries) {
    return summarizeReleaseProvenance(
      agentAuthor,
      entries.map(([signal_id, prov], idx) => ({
        id: idx + 1,
        signal_id,
        value: 95,
        source: prov.source,
        provenance_json: JSON.stringify(prov)
      }))
    );
  }

  it("never blocks when mode is off", () => {
    const selfProv = makeProv([
      ["accuracy", buildSignalProvenance({ source: "agent", auth: { authType: "api_key", apiKeyId: "key_author", agentSessionId: "as_author_1" } })]
    ]);
    const res = evaluateEvidenceIndependencePolicy("off", selfProv);
    assert.equal(res.blocked, false);
    assert.equal(res.ok, true);
  });

  it("blocks self-reported and simulator signals under require_independent_verifier while allowing separate verifiers and external sources", () => {
    const selfProv = makeProv([
      ["accuracy", buildSignalProvenance({ source: "agent", auth: { authType: "api_key", apiKeyId: "key_author", agentSessionId: "as_author_1" } })]
    ]);
    const resSelf = evaluateEvidenceIndependencePolicy("require_independent_verifier", selfProv);
    assert.equal(resSelf.blocked, true);
    assert.equal(resSelf.code, "self_reported_evidence_blocked");
    assert.deepEqual(resSelf.violating_signal_ids, ["accuracy"]);

    const simProv = makeProv([["accuracy", buildSignalProvenance({ source: "simulator:braintrust" })]]);
    const resSim = evaluateEvidenceIndependencePolicy("require_independent_verifier", simProv);
    assert.equal(resSim.blocked, true);
    assert.deepEqual(resSim.violating_signal_ids, ["accuracy"]);

    const separateKeyProv = makeProv([
      ["accuracy", buildSignalProvenance({ source: "agent", auth: { authType: "api_key", apiKeyId: "key_verifier", agentSessionId: "as_verify_2" } })]
    ]);
    const resSep = evaluateEvidenceIndependencePolicy("require_independent_verifier", separateKeyProv);
    assert.equal(resSep.blocked, false);

    const externalProv = makeProv([
      ["accuracy", buildSignalProvenance({ source: "pulled:braintrust", verifierType: "integration_pull", provider: "braintrust" })]
    ]);
    const resExt = evaluateEvidenceIndependencePolicy("require_independent_verifier", externalProv);
    assert.equal(resExt.blocked, false);
  });

  it("requires integration_pull or signed_webhook under require_external_source", () => {
    const separateKeyProv = makeProv([
      ["accuracy", buildSignalProvenance({ source: "agent", auth: { authType: "api_key", apiKeyId: "key_verifier", agentSessionId: "as_verify_2" } })]
    ]);
    const resSep = evaluateEvidenceIndependencePolicy("require_external_source", separateKeyProv);
    assert.equal(resSep.blocked, true);
    assert.equal(resSep.code, "external_verifier_required");
    assert.deepEqual(resSep.violating_signal_ids, ["accuracy"]);

    const webhookProv = makeProv([
      ["accuracy", buildSignalProvenance({ source: "ci_webhook", verifierType: "signed_webhook", provider: "ci" })]
    ]);
    const resWh = evaluateEvidenceIndependencePolicy("require_external_source", webhookProv);
    assert.equal(resWh.blocked, false);
  });
});

describe("Enforceable Evidence Independence Policy — HTTP end-to-end", () => {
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
    return { human, ws };
  }

  it("keeps evidence_independence_mode off by default and enforces human-only control plane + validation", async () => {
    const { human, ws } = await setupWorkspace("indep_rbac");
    const init = await human.get(`/api/workspaces/${ws}/policies`).expect(200);
    assert.equal(init.body.policies.evidence_independence_mode, "off");

    // Agent API key cannot mutate evidence_independence_mode
    const keyRes = await human.post(`/api/workspaces/${ws}/api-keys`).send({ name: "rogue-agent" }).expect(201);
    await request(app)
      .post(`/api/workspaces/${ws}/policies`)
      .set("Authorization", `Bearer ${keyRes.body.api_key}`)
      .send({ evidence_independence_mode: "off" })
      .expect(403);

    // Invalid mode value rejected with 400
    await human
      .post(`/api/workspaces/${ws}/policies`)
      .send({ evidence_independence_mode: "invalid_mode" })
      .expect(400);

    // Human can enable require_independent_verifier
    const updated = await human
      .post(`/api/workspaces/${ws}/policies`)
      .send({ evidence_independence_mode: "require_independent_verifier" })
      .expect(200);
    assert.equal(updated.body.policies.evidence_independence_mode, "require_independent_verifier");
  });

  it("blocks self-reported agent certification under require_independent_verifier while allowing separate verifier key and signed CI webhook", async () => {
    const { human, ws } = await setupWorkspace("indep_enforce");
    await human
      .post(`/api/workspaces/${ws}/policies`)
      .send({ evidence_independence_mode: "require_independent_verifier" })
      .expect(200);

    const builderKey = (await human.post(`/api/workspaces/${ws}/api-keys`).send({ name: "builder" }).expect(201)).body.api_key;
    const verifierKey = (await human.post(`/api/workspaces/${ws}/api-keys`).send({ name: "verifier" }).expect(201)).body.api_key;

    // 1. Agent self-reports passing accuracy -> CERTIFIED in DB, but gate BLOCKS with recover_certification!
    const selfRel = (
      await request(app)
        .post(`/api/workspaces/${ws}/releases`)
        .set("Authorization", `Bearer ${builderKey}`)
        .set("X-Verdikt-Agent-Session", "as_builder_session_1")
        .send({ version: "self-cert-v1", release_type: "model_update" })
        .expect(201)
    ).body;

    await request(app)
      .post(`/api/releases/${selfRel.id}/signals`)
      .set("Authorization", `Bearer ${builderKey}`)
      .set("X-Verdikt-Agent-Session", "as_builder_session_1")
      .send({ source: "agent", signals: { accuracy: 96 } })
      .expect(200);

    const blockedGate = (await human.get(`/api/releases/${selfRel.id}/gate`).expect(200)).body;
    assert.equal(blockedGate.status, "CERTIFIED");
    assert.equal(blockedGate.can_merge, false);
    assert.equal(blockedGate.gate.exit_code, 1);
    assert.equal(blockedGate.action, "recover_certification");
    assert.equal(blockedGate.provenance.policy_mode, "require_independent_verifier");
    assert.equal(blockedGate.provenance.policy_satisfied, false);
    assert.deepEqual(blockedGate.provenance.violating_signal_ids, ["accuracy"]);
    const blocker = blockedGate.blockers.find((b) => b.type === "evidence_independence");
    assert.ok(blocker, "should include evidence_independence blocker");
    assert.equal(blocker.code, "self_reported_evidence_blocked");
    assert.match(blockedGate.governance_brief.agent_note, /independence/i);
    assert.equal(/remediation debt/i.test(blockedGate.governance_brief.agent_note), false);

    // 2. Separate verifier key passes require_independent_verifier
    const sepRel = (
      await request(app)
        .post(`/api/workspaces/${ws}/releases`)
        .set("Authorization", `Bearer ${builderKey}`)
        .set("X-Verdikt-Agent-Session", "as_builder_session_2")
        .send({ version: "sep-verifier-v1", release_type: "model_update" })
        .expect(201)
    ).body;

    await request(app)
      .post(`/api/releases/${sepRel.id}/signals`)
      .set("Authorization", `Bearer ${verifierKey}`)
      .set("X-Verdikt-Agent-Session", "as_verifier_session_2")
      .send({ source: "agent", signals: { accuracy: 96 } })
      .expect(200);

    const sepGate = (await human.get(`/api/releases/${sepRel.id}/gate`).expect(200)).body;
    assert.equal(sepGate.can_merge, true);
    assert.equal(sepGate.action, "merge");
    assert.equal(sepGate.provenance.policy_satisfied, true);

    // 3. Upgrade policy to require_external_source -> separate verifier key is now BLOCKED, signed CI webhook PASSES!
    await human
      .post(`/api/workspaces/${ws}/policies`)
      .send({ evidence_independence_mode: "require_external_source" })
      .expect(200);

    const sepGateStrict = (await human.get(`/api/releases/${sepRel.id}/gate`).expect(200)).body;
    assert.equal(sepGateStrict.can_merge, false);
    assert.equal(sepGateStrict.action, "recover_certification");
    assert.equal(
      sepGateStrict.blockers.find((b) => b.type === "evidence_independence")?.code,
      "external_verifier_required"
    );

    const sha = crypto.randomBytes(20).toString("hex");
    const ciRel = (
      await request(app)
        .post(`/api/workspaces/${ws}/releases`)
        .set("Authorization", `Bearer ${builderKey}`)
        .send({ version: "ci-ext-v1", release_type: "model_update", commit_sha: sha })
        .expect(201)
    ).body;

    const ciBody = { commit_sha: sha, signals: { accuracy: 97 } };
    const signed = await signVerdiktWebhook(ws, ciBody);
    await request(app)
      .post(`/api/workspaces/${ws}/integrations/ci`)
      .set("Content-Type", "application/json")
      .set("x-verdikt-signature", signed.signature)
      .send(signed.raw)
      .expect(200);

    const ciGate = (await human.get(`/api/releases/${ciRel.id}/gate`).expect(200)).body;
    assert.equal(ciGate.can_merge, true);
    assert.equal(ciGate.action, "merge");
    assert.equal(ciGate.provenance.policy_satisfied, true);
  });

  it("flags merge-time bypass (shipped_without_certification = 1) when a self-reported release merges against require_independent_verifier", async () => {
    const { human, ws } = await setupWorkspace("indep_bypass");
    const repo = `IndepBypass${crypto.randomBytes(3).toString("hex")}`;
    await human
      .put(`/api/workspaces/${ws}/vcs-integration`)
      .send({ provider: "github", access_token: "ghp_test_token", owner: "useverdikt", repo })
      .expect(200);
    await human
      .post(`/api/workspaces/${ws}/policies`)
      .send({ evidence_independence_mode: "require_independent_verifier" })
      .expect(200);

    const key = (await human.post(`/api/workspaces/${ws}/api-keys`).send({ name: "self-merger" }).expect(201)).body.api_key;
    const sha = crypto.randomBytes(20).toString("hex");
    const rel = (
      await request(app)
        .post(`/api/workspaces/${ws}/releases`)
        .set("Authorization", `Bearer ${key}`)
        .send({
          version: "bypass-indep-v1",
          release_type: "model_update",
          commit_sha: sha,
          pr_number: 808,
          github_owner: "useverdikt",
          github_repo: repo
        })
        .expect(201)
    ).body;

    // Self-report passing accuracy -> CERTIFIED in DB, but policy blocks merge
    await request(app)
      .post(`/api/releases/${rel.id}/signals`)
      .set("Authorization", `Bearer ${key}`)
      .send({ source: "agent", signals: { accuracy: 96 } })
      .expect(200);

    // GitHub PR merged webhook arrives anyway -> must be flagged shipped_without_certification = 1!
    const mergePayload = {
      action: "closed",
      repository: { owner: { login: "useverdikt" }, name: repo },
      pull_request: {
        number: 808,
        merged: true,
        head: { sha, ref: "feat/self-cert" },
        base: { ref: "main" }
      }
    };
    const signed = signGithubPayload(mergePayload);
    await request(app)
      .post("/api/hooks/github")
      .set("Content-Type", "application/json")
      .set("x-github-event", "pull_request")
      .set("x-github-delivery", `merge-${crypto.randomBytes(6).toString("hex")}`)
      .set("x-hub-signature-256", signed.sig)
      .send(signed.raw)
      .expect(200);

    const updated = await queryOne("SELECT shipped_without_certification, environment FROM releases WHERE id = $1", [rel.id]);
    assert.equal(updated.environment, "prod");
    assert.equal(Number(updated.shipped_without_certification), 1);
  });
});

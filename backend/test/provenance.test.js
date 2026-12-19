"use strict";

require("./helpers/backendFixtures");

const crypto = require("crypto");
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const { queryOne } = require("../src/database");
const { createApp, signGithubPayload } = require("./helpers/backendFixtures");
const {
  deriveAuthorProvenanceFromAuth,
  deriveAuthorProvenanceFromGithubPr,
  buildSignalProvenance,
  isSignalSelfReported,
  summarizeReleaseProvenance,
  sanitizeProvenanceForPublic
} = require("../src/lib/provenance");
const { verifyIndependentBundle } = require("@useverdikt/shared/independentVerify");

describe("provenance helpers — unit", () => {
  it("prevents agent API keys from claiming author_type = human while preserving agent metadata", () => {
    const prov = deriveAuthorProvenanceFromAuth(
      {
        authType: "api_key",
        apiKeyId: "key_abc123",
        apiKeyName: "cursor-builder",
        agentSessionId: "as_session123456"
      },
      { author_type: "human", agent_name: "cursor", agent_model: "claude-sonnet" }
    );
    assert.equal(prov.author_type, "agent");
    assert.equal(prov.actor_id, "key_abc123");
    assert.equal(prov.agent_session_id, "as_session123456");
    assert.equal(prov.agent_name, "cursor");
    assert.equal(prov.agent_model, "claude-sonnet");
  });

  it("classifies GitHub PR authors into human, bot, and agent", () => {
    const human = deriveAuthorProvenanceFromGithubPr({
      pull_request: { user: { login: "octocat", type: "User" } }
    });
    assert.equal(human.author_type, "human");
    assert.equal(human.actor_id, "github:octocat");

    const bot = deriveAuthorProvenanceFromGithubPr({
      pull_request: { user: { login: "dependabot[bot]", type: "Bot" } }
    });
    assert.equal(bot.author_type, "bot");

    const agent = deriveAuthorProvenanceFromGithubPr({
      pull_request: { user: { login: "devin-ai-integration[bot]", type: "Bot" } }
    });
    assert.equal(agent.author_type, "agent");
    assert.equal(agent.agent_name, "devin-ai-integration[bot]");
  });

  it("distinguishes independent external verifiers from self-reported and simulator signals", () => {
    const agentAuthor = {
      author_type: "agent",
      actor_id: "key_builder",
      agent_session_id: "as_build_session_1"
    };

    const pulled = buildSignalProvenance({ source: "pulled:braintrust", verifierType: "integration_pull", provider: "braintrust" });
    const webhook = buildSignalProvenance({ source: "ci_webhook", verifierType: "signed_webhook", provider: "ci" });
    const simulator = buildSignalProvenance({ source: "simulator:braintrust" });
    const sameSession = buildSignalProvenance({
      source: "agent",
      auth: { authType: "api_key", apiKeyId: "key_other", apiKeyName: "other", agentSessionId: "as_build_session_1" }
    });
    const sameKey = buildSignalProvenance({
      source: "agent",
      auth: { authType: "api_key", apiKeyId: "key_builder", apiKeyName: "builder", agentSessionId: "as_different_999" }
    });
    const separateVerifierKey = buildSignalProvenance({
      source: "agent",
      auth: { authType: "api_key", apiKeyId: "key_verifier", apiKeyName: "verifier", agentSessionId: "as_verify_session_2" }
    });

    assert.equal(isSignalSelfReported(agentAuthor, pulled), false);
    assert.equal(isSignalSelfReported(agentAuthor, webhook), false);
    assert.equal(isSignalSelfReported(agentAuthor, simulator), true);
    assert.equal(isSignalSelfReported(agentAuthor, sameSession), true);
    assert.equal(isSignalSelfReported(agentAuthor, sameKey), true);
    assert.equal(isSignalSelfReported(agentAuthor, separateVerifierKey), false);
  });

  it("sanitizes private actor emails and key IDs for public cert records", () => {
    const summary = summarizeReleaseProvenance(
      {
        author_type: "human",
        actor_id: "user_secret_1",
        actor_name: "alice@private-company.com",
        source: "manual"
      },
      [
        {
          id: 1,
          signal_id: "accuracy",
          value: 92,
          source: "pulled:braintrust",
          provenance_json: JSON.stringify(
            buildSignalProvenance({ source: "pulled:braintrust", verifierType: "integration_pull", provider: "braintrust" })
          )
        }
      ]
    );
    const pub = sanitizeProvenanceForPublic(summary);
    assert.equal(pub.author.author_type, "human");
    assert.equal("actor_id" in pub.author, false);
    assert.equal("actor_name" in pub.author, false);
    assert.equal(pub.verifiers.accuracy.verifier_type, "integration_pull");
    assert.equal(pub.verifiers.accuracy.independent, true);
    assert.equal(pub.summary.independence_status, "independent");
  });
});

describe("Author vs. Verifier Provenance — HTTP end-to-end", () => {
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
    return { human, ws, email };
  }

  it("records self-reported agent provenance into snapshot, gate, detail, and cert bundle without breaking verifyIndependentBundle", async () => {
    const { human, ws } = await setupWorkspace("prov_self");
    const keyRes = await human.post(`/api/workspaces/${ws}/api-keys`).send({ name: "builder-agent" }).expect(201);
    const apiKey = keyRes.body.api_key;
    const sessionId = `as_${crypto.randomBytes(8).toString("hex")}`;

    // Reject non-object author_provenance
    await request(app)
      .post(`/api/workspaces/${ws}/releases`)
      .set("Authorization", `Bearer ${apiKey}`)
      .send({ version: "bad-prov", release_type: "model_update", author_provenance: ["invalid"] })
      .expect(400);

    const created = await request(app)
      .post(`/api/workspaces/${ws}/releases`)
      .set("Authorization", `Bearer ${apiKey}`)
      .set("X-Verdikt-Agent-Session", sessionId)
      .send({
        version: "agent-self-v1",
        release_type: "model_update",
        author_provenance: { agent_name: "cursor", agent_model: "claude-sonnet" }
      })
      .expect(201);

    assert.equal(created.body.author_provenance.author_type, "agent");
    assert.equal(created.body.author_provenance.agent_name, "cursor");
    assert.equal(created.body.author_provenance.agent_session_id, sessionId);

    const releaseId = created.body.id;

    // Same agent key & session posts signals -> self_reported
    await request(app)
      .post(`/api/releases/${releaseId}/signals`)
      .set("Authorization", `Bearer ${apiKey}`)
      .set("X-Verdikt-Agent-Session", sessionId)
      .send({ source: "agent", signals: { accuracy: 95 } })
      .expect(200);

    const gate = await human.get(`/api/releases/${releaseId}/gate`).expect(200);
    assert.equal(gate.body.status, "CERTIFIED");
    assert.equal(gate.body.action, "merge");
    assert.equal(gate.body.provenance.author_type, "agent");
    assert.equal(gate.body.provenance.agent_name, "cursor");
    assert.equal(gate.body.provenance.independence_status, "self_reported");
    assert.equal(gate.body.provenance.self_reported_signals, 1);

    const detail = await human.get(`/api/releases/${releaseId}/detail`).expect(200);
    assert.equal(detail.body.release.author_provenance.agent_name, "cursor");
    assert.equal(detail.body.provenance.verifiers.accuracy.self_reported, true);
    assert.equal(detail.body.provenance.verifiers.accuracy.verifier_type, "agent_api_key");

    // Wait briefly for post-verdict cert signing if needed, or fetch bundle after ensuring signature exists
    const { signCertificationRecord } = require("../src/services/certSigner");
    const { getReleaseIntelligence } = require("../src/services/intelligenceBuilder");
    const releaseRow = await queryOne("SELECT * FROM releases WHERE id = $1", [releaseId]);
    const intel = await getReleaseIntelligence(releaseId);
    await signCertificationRecord(releaseRow, intel?.verdict || {});

    const bundleRes = await request(app).get(`/api/releases/${releaseId}/cert/bundle`).expect(200);
    assert.equal(bundleRes.body.provenance.author.author_type, "agent");
    assert.equal(bundleRes.body.provenance.summary.independence_status, "self_reported");

    // Invariant: offline independent verify still succeeds (HMAC canonical payload untouched!)
    const verified = verifyIndependentBundle(bundleRes.body);
    assert.equal(verified.ok, true);
    assert.equal(verified.checks.payload_binds, true);
    assert.equal(verified.checks.evidence_hash, true);
  });

  it("marks signed CI webhook signals as independent verifiers and sanitizes public cert records", async () => {
    const { human, ws, email } = await setupWorkspace("prov_indep");
    const keyRes = await human.post(`/api/workspaces/${ws}/api-keys`).send({ name: "agent-author" }).expect(201);
    const sha = crypto.randomBytes(20).toString("hex");

    const created = await request(app)
      .post(`/api/workspaces/${ws}/releases`)
      .set("Authorization", `Bearer ${keyRes.body.api_key}`)
      .send({
        version: "indep-v1",
        release_type: "model_update",
        commit_sha: sha,
        author_provenance: { agent_name: "claude-code" }
      })
      .expect(201);
    const releaseId = created.body.id;

    // Independent HMAC-signed CI webhook submits signals
    const ciBody = { commit_sha: sha, signals: { accuracy: 96 } };
    const signed = await signVerdiktWebhook(ws, ciBody);
    await request(app)
      .post(`/api/workspaces/${ws}/integrations/ci`)
      .set("Content-Type", "application/json")
      .set("x-verdikt-signature", signed.signature)
      .send(signed.raw)
      .expect(200);

    const gate = await human.get(`/api/releases/${releaseId}/gate`).expect(200);
    assert.equal(gate.body.status, "CERTIFIED");
    assert.equal(gate.body.provenance.author_type, "agent");
    assert.equal(gate.body.provenance.independence_status, "independent");
    assert.equal(gate.body.provenance.verified_external_signals, 1);
    assert.equal(gate.body.provenance.self_reported_signals, 0);

    // Public cert record exposes sanitized provenance (no emails or key IDs)
    const pubRes = await request(app).get(`/api/public/cert/id/${releaseId}`).expect(200);
    assert.equal(pubRes.body.provenance.author.author_type, "agent");
    assert.equal(pubRes.body.provenance.author.agent_name, "claude-code");
    assert.equal(pubRes.body.provenance.summary.independence_status, "independent");
    assert.equal(pubRes.body.provenance.verifiers.accuracy.verifier_type, "signed_webhook");
    assert.equal(JSON.stringify(pubRes.body.provenance).includes(email), false);
    assert.equal("actor_id" in pubRes.body.provenance.author, false);
  });

  it("captures GitHub PR author provenance on verdikt:rc label webhook", async () => {
    const { human, ws } = await setupWorkspace("prov_gh");
    const repo = `ProvRepo${crypto.randomBytes(3).toString("hex")}`;
    await human
      .put(`/api/workspaces/${ws}/vcs-integration`)
      .send({ provider: "github", access_token: "ghp_test_token", owner: "useverdikt", repo })
      .expect(200);
    await human
      .put(`/api/workspaces/${ws}/github-label-trigger`)
      .send({ enabled: true, label_name: "verdikt:rc" })
      .expect(200);

    const sha = crypto.randomBytes(20).toString("hex");
    const payload = {
      action: "labeled",
      label: { name: "verdikt:rc" },
      repository: { owner: { login: "useverdikt" }, name: repo },
      pull_request: {
        number: 707,
        title: "Agent refactor",
        html_url: `https://github.com/useverdikt/${repo}/pull/707`,
        user: { login: "cursor[bot]", type: "Bot" },
        head: { sha, ref: "feat/agent-refactor" },
        labels: [{ name: "verdikt:rc" }]
      }
    };
    const signed = signGithubPayload(payload);

    const res = await request(app)
      .post("/api/hooks/github")
      .set("Content-Type", "application/json")
      .set("x-github-event", "pull_request")
      .set("x-github-delivery", `test-${crypto.randomBytes(6).toString("hex")}`)
      .set("x-hub-signature-256", signed.sig)
      .send(signed.raw)
      .expect(201);

    const detail = await human.get(`/api/releases/${res.body.release_id}/detail`).expect(200);
    assert.equal(detail.body.release.author_provenance.author_type, "agent");
    assert.equal(detail.body.release.author_provenance.actor_id, "github:cursor[bot]");
    assert.equal(detail.body.release.author_provenance.source, "github_label");
  });

  it("freezes provenance_snapshot_json on human override of a blocked release", async () => {
    const { human, ws } = await setupWorkspace("prov_override");
    await human
      .post(`/api/workspaces/${ws}/thresholds`)
      .send({ thresholds: { accuracy: { min: 85, required_for_certification: true } } })
      .expect(200);

    const keyRes = await human.post(`/api/workspaces/${ws}/api-keys`).send({ name: "override-agent" }).expect(201);
    const created = await request(app)
      .post(`/api/workspaces/${ws}/releases`)
      .set("Authorization", `Bearer ${keyRes.body.api_key}`)
      .send({ version: "override-v1", release_type: "model_update", author_provenance: { agent_name: "cursor" } })
      .expect(201);
    const releaseId = created.body.id;

    // Submit failing accuracy signal from the same agent key -> BLOCKED
    await request(app)
      .post(`/api/releases/${releaseId}/signals`)
      .set("Authorization", `Bearer ${keyRes.body.api_key}`)
      .send({ source: "agent", signals: { accuracy: 40 } })
      .expect(200);

    // Human overrides the blocked release
    const ov = await human
      .post(`/api/releases/${releaseId}/override`)
      .send({
        justification: "Verified manually in staging for emergency patch after review",
        metadata: {
          impact_summary: "Low-traffic internal tool only",
          mitigation_plan: "Rollback immediately if error rate exceeds 1%",
          follow_up_due_date: "2027-01-15"
        }
      });
    assert.equal(ov.status, 200, JSON.stringify(ov.body));

    const snap = await queryOne(
      "SELECT provenance_snapshot_json FROM certification_snapshots WHERE release_id = $1",
      [releaseId]
    );
    assert.ok(snap?.provenance_snapshot_json, "override should persist provenance_snapshot_json");
    const parsed = JSON.parse(snap.provenance_snapshot_json);
    assert.equal(parsed.author.author_type, "agent");
    assert.equal(parsed.author.agent_name, "cursor");
    assert.equal(parsed.summary.independence_status, "self_reported");
  });
});

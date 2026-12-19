"use strict";

require("./helpers/backendFixtures");

const crypto = require("crypto");
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const { queryOne } = require("../src/database");
const { createApp } = require("./helpers/backendFixtures");
const {
  mapSarifPayload,
  mapDependencyAuditPayload,
  mapApiContractDiffPayload,
  mapSecurityContractPayload
} = require("../src/lib/securityContractMappers");
const {
  isAllowedSignalValue,
  mapIntegrationSignals
} = require("../src/services/verdictEngine");
const { validateSignalPayload } = require("../src/services/signalValidator");

describe("securityContractMappers — unit", () => {
  it("maps SARIF 2.1.0 CVSS security-severity, rule properties, level fallback, and skips suppressed/non-fail results", () => {
    const sarif = {
      $schema: "https://json.schemastore.org/sarif-2.1.0.json",
      version: "2.1.0",
      runs: [
        {
          tool: {
            driver: {
              name: "CodeQL",
              rules: [
                { id: "js/sql-injection", properties: { "security-severity": "9.8" } },
                { id: "js/xss", properties: { "security-severity": "7.5" } },
                { id: "js/info-leak", properties: { "security-severity": "4.2" } },
                { id: "custom/high-rule", defaultConfiguration: { level: "error" } }
              ]
            }
          },
          results: [
            { ruleId: "js/sql-injection", message: { text: "SQLi" } },
            { ruleId: "js/sql-injection", suppressions: [{ kind: "inSource" }], message: { text: "Suppressed SQLi" } },
            { ruleId: "js/xss", message: { text: "XSS" } },
            { ruleId: "js/info-leak", message: { text: "Medium finding" } },
            { ruleIndex: 3, message: { text: "Fallback level error -> high" } },
            { ruleId: "js/sql-injection", kind: "pass", message: { text: "Passing check" } },
            {
              ruleId: "semgrep.critical",
              properties: { severity: "critical" },
              message: { text: "Semgrep critical" }
            }
          ]
        }
      ]
    };

    const mapped = mapSarifPayload(sarif, { explicit: true });
    assert.ok(mapped);
    assert.deepEqual(mapped.signals, { security_critical: 2, security_high: 2 });
    assert.equal(mapped.meta.format, "sarif");
    assert.deepEqual(mapped.meta.tool_names, ["CodeQL"]);
    assert.equal(mapped.meta.suppressed_results, 1);
  });

  it("maps clean SARIF scan with zero findings to { security_critical: 0, security_high: 0 }", () => {
    const cleanSarif = {
      version: "2.1.0",
      runs: [{ tool: { driver: { name: "Semgrep", rules: [] } }, results: [] }]
    };
    const mapped = mapIntegrationSignals("sarif", cleanSarif);
    assert.deepEqual(mapped.signals, { security_critical: 0, security_high: 0 });
    assert.equal(mapped.mapper_meta.format, "sarif");
  });

  it("maps npm audit v7+, Snyk (deduped), Trivy, and OSV-Scanner dependency audits", () => {
    const npmAudit = {
      auditReportVersion: 2,
      metadata: { vulnerabilities: { info: 0, low: 1, moderate: 2, high: 1, critical: 3, total: 7 } }
    };
    assert.deepEqual(mapDependencyAuditPayload(npmAudit)?.signals, { dependency_critical: 3 });

    const cleanNpmAudit = {
      metadata: { vulnerabilities: { critical: 0, high: 0 } }
    };
    assert.deepEqual(mapDependencyAuditPayload(cleanNpmAudit)?.signals, { dependency_critical: 0 });

    const snyk = {
      vulnerabilities: [
        { id: "SNYK-JS-FOO-1", packageName: "foo", severity: "critical" },
        { id: "SNYK-JS-FOO-1", packageName: "foo", severity: "critical" }, // duplicate path
        { id: "SNYK-JS-BAR-2", packageName: "bar", severity: "critical" },
        { id: "SNYK-JS-BAZ-3", packageName: "baz", severity: "high" }
      ]
    };
    assert.deepEqual(mapDependencyAuditPayload(snyk, { explicit: true })?.signals, { dependency_critical: 2 });

    const trivy = {
      SchemaVersion: 2,
      Results: [
        {
          Target: "package-lock.json",
          Vulnerabilities: [
            { VulnerabilityID: "CVE-2026-0001", Severity: "CRITICAL" },
            { VulnerabilityID: "CVE-2026-0002", Severity: "HIGH" }
          ]
        }
      ]
    };
    assert.deepEqual(mapDependencyAuditPayload(trivy)?.signals, { dependency_critical: 1 });

    const osv = {
      results: [
        {
          packages: [
            {
              vulnerabilities: [
                { id: "GHSA-1", database_specific: { severity: "CRITICAL" } },
                { id: "GHSA-2", database_specific: { severity: "MODERATE" } }
              ]
            }
          ]
        }
      ]
    };
    assert.deepEqual(mapDependencyAuditPayload(osv)?.signals, { dependency_critical: 1 });
  });

  it("maps oasdiff, buf breaking, graphql-inspector, and generic breaking lists", () => {
    const oasdiff = [
      { id: "endpoint-removed", level: "ERR", text: "removed GET /v1/users" },
      { id: "description-changed", level: "INFO", text: "updated docs" }
    ];
    assert.deepEqual(mapApiContractDiffPayload(oasdiff, { explicit: true })?.signals, {
      breaking_api_changes: 1
    });

    const cleanOasdiff = [];
    assert.deepEqual(mapApiContractDiffPayload(cleanOasdiff, { explicit: true })?.signals, {
      breaking_api_changes: 0
    });

    const bufBreaking = [
      { path: "api/v1/release.proto", type: "FIELD_NO_DELETE", message: "Field 2 was deleted" }
    ];
    assert.deepEqual(mapSecurityContractPayload("buf", bufBreaking)?.signals, {
      breaking_api_changes: 1
    });

    const graphqlInspector = {
      changes: [
        { type: "FIELD_REMOVED", criticality: { level: "BREAKING" } },
        { type: "FIELD_ADDED", criticality: { level: "NON_BREAKING" } },
        { type: "TYPE_REMOVED", criticality: { level: "BREAKING" } }
      ]
    };
    assert.deepEqual(mapApiContractDiffPayload(graphqlInspector)?.signals, {
      breaking_api_changes: 2
    });

    assert.deepEqual(mapApiContractDiffPayload({ breakingChanges: [{ path: "/x" }] })?.signals, {
      breaking_api_changes: 1
    });
  });

  it("enforces non-negative integers for security/contract signals and accepts aliases without warnings", () => {
    assert.equal(isAllowedSignalValue("security_critical", 0), true);
    assert.equal(isAllowedSignalValue("security_critical", 3), true);
    assert.equal(isAllowedSignalValue("security_critical", -1), false);
    assert.equal(isAllowedSignalValue("security_critical", 1.5), false);
    assert.equal(isAllowedSignalValue("breaking_api_changes", -2), false);

    const validated = validateSignalPayload({
      codeql_critical: 0,
      semgrep_high: 1,
      npm_audit_critical: 0,
      oasdiff_breaking: 0
    });
    assert.equal(validated.valid, true);
    assert.deepEqual(validated.warnings, []);
    assert.deepEqual(validated.accepted, {
      security_critical: 0,
      security_high: 1,
      dependency_critical: 0,
      breaking_api_changes: 0
    });
  });
});

describe("Security & Contract Signals — HTTP end-to-end", () => {
  const app = createApp();

  async function signVerdiktWebhook(workspaceId, body) {
    const { getPlaintextInboundSecret } = require("../src/services/inboundWebhookSecrets");
    const secret = (await getPlaintextInboundSecret(workspaceId)) || process.env.WEBHOOK_SECRET;
    const raw = JSON.stringify(body);
    const sig = crypto.createHmac("sha256", secret).update(raw).digest("hex");
    return { raw, signature: `sha256=${sig}` };
  }

  async function registerWorkspace(prefix) {
    const email = `${prefix}_${crypto.randomBytes(4).toString("hex")}@test.local`;
    const human = request.agent(app);
    await human.post("/api/auth/register").send({ email, password: "password123", name: prefix }).expect(200);
    await human.post("/api/auth/login").send({ email, password: "password123" }).expect(200);
    const me = await human.get("/api/auth/me").expect(200);
    return { human, ws: me.body.user.workspace_id };
  }

  it("exposes security & contract signals in library catalog and /api/signal-definitions with max: 0 default", async () => {
    const { human, ws } = await registerWorkspace("sec_catalog");

    const defs = await human.get("/api/signal-definitions").expect(200);
    assert.ok(defs.body.security_signals?.security_critical);
    assert.ok(defs.body.security_signals?.breaking_api_changes);

    const catalog = await human.get(`/api/workspaces/${ws}/signal-definitions`).expect(200);
    const byId = Object.fromEntries(catalog.body.library.map((row) => [row.signal_id, row]));
    for (const id of ["security_critical", "security_high", "dependency_critical", "breaking_api_changes"]) {
      assert.ok(byId[id], `expected ${id} in signal library`);
      assert.equal(byId[id].direction, "max");
      assert.deepEqual(byId[id].suggested_threshold, { max: 0 });
    }
    assert.equal(byId.security_critical.category, "security");
    assert.equal(byId.breaking_api_changes.category, "contracts");

    const adopted = await human
      .post(`/api/workspaces/${ws}/signal-definitions/adopt`)
      .send({ signal_id: "security_critical", required_for_certification: true })
      .expect(200);
    assert.equal(adopted.body.thresholds.security_critical.max, 0);
    assert.equal(adopted.body.thresholds.security_critical.required_for_certification, true);
  });

  it("certifies on clean SARIF CI webhook and blocks when SARIF contains a critical finding", async () => {
    const { human, ws } = await registerWorkspace("sec_sarif_gate");
    await human
      .post(`/api/workspaces/${ws}/signal-definitions/adopt`)
      .send({ signal_id: "security_critical", required_for_certification: true })
      .expect(200);

    // 1. Clean SARIF -> CERTIFIED -> gate action: merge
    const cleanSha = crypto.randomBytes(20).toString("hex");
    const cleanBody = {
      commit_sha: cleanSha,
      repo_owner: "acme",
      repo_name: "api",
      provider: "sarif",
      payload: {
        version: "2.1.0",
        runs: [{ tool: { driver: { name: "CodeQL", rules: [] } }, results: [] }]
      }
    };
    const signedClean = await signVerdiktWebhook(ws, cleanBody);
    const cleanRes = await request(app)
      .post(`/api/workspaces/${ws}/integrations/ci`)
      .set("Content-Type", "application/json")
      .set("x-verdikt-signature", signedClean.signature)
      .send(signedClean.raw)
      .expect(200);

    assert.equal(cleanRes.body.integration.mapper_meta.format, "sarif");
    assert.ok(cleanRes.body.integration.mapped_signal_ids.includes("security_critical"));

    const cleanGate = await human.get(`/api/releases/${cleanRes.body.release_id}/gate`).expect(200);
    assert.equal(cleanGate.body.status, "CERTIFIED");
    assert.equal(cleanGate.body.action, "merge");

    // 2. SARIF with CVSS 9.8 finding -> UNCERTIFIED -> gate blocks merge
    const badSha = crypto.randomBytes(20).toString("hex");
    const badBody = {
      commit_sha: badSha,
      repo_owner: "acme",
      repo_name: "api",
      sarif: {
        version: "2.1.0",
        runs: [
          {
            tool: {
              driver: {
                name: "CodeQL",
                rules: [{ id: "js/ssrf", properties: { "security-severity": "9.8" } }]
              }
            },
            results: [{ ruleId: "js/ssrf", message: { text: "SSRF vulnerability" } }]
          }
        ]
      }
    };
    const signedBad = await signVerdiktWebhook(ws, badBody);
    const badRes = await request(app)
      .post(`/api/workspaces/${ws}/integrations/ci`)
      .set("Content-Type", "application/json")
      .set("x-verdikt-signature", signedBad.signature)
      .send(signedBad.raw)
      .expect(200);

    const badGate = await human.get(`/api/releases/${badRes.body.release_id}/gate`).expect(200);
    assert.equal(badGate.body.status, "UNCERTIFIED");
    assert.notEqual(badGate.body.action, "merge");
    const blockerSignals = (badGate.body.blockers || []).map((b) => b.signal_id).filter(Boolean);
    assert.ok(blockerSignals.includes("security_critical"));

    const badRelease = await human.get(`/api/releases/${badRes.body.release_id}`).expect(200);
    const failedIds = (badRelease.body.intelligence?.verdict?.failed_signals || []).map((f) => f.signal_id);
    assert.ok(failedIds.includes("security_critical"));
  });

  it("supports multi-format CI webhook (SARIF + dependency_audit + api_diff) with idempotency replay after lock", async () => {
    const { human, ws } = await registerWorkspace("sec_multi_ci");
    for (const id of ["security_critical", "dependency_critical", "breaking_api_changes"]) {
      await human
        .post(`/api/workspaces/${ws}/signal-definitions/adopt`)
        .send({ signal_id: id, required_for_certification: true })
        .expect(200);
    }

    const sha = crypto.randomBytes(20).toString("hex");
    const body = {
      commit_sha: sha,
      idempotency_key: `multi-${sha.slice(0, 12)}`,
      sarif: {
        version: "2.1.0",
        runs: [{ tool: { driver: { name: "Semgrep", rules: [] } }, results: [] }]
      },
      dependency_audit: {
        metadata: { vulnerabilities: { critical: 0, high: 0 } }
      },
      api_diff: []
    };
    const signed = await signVerdiktWebhook(ws, body);

    const first = await request(app)
      .post(`/api/workspaces/${ws}/integrations/ci`)
      .set("Content-Type", "application/json")
      .set("x-verdikt-signature", signed.signature)
      .send(signed.raw)
      .expect(200);

    assert.equal(first.body.integration.mapper_meta.format, "multi");
    const gate = await human.get(`/api/releases/${first.body.release_id}/gate`).expect(200);
    assert.equal(gate.body.status, "CERTIFIED");

    // Replay after certification lock returns duplicate read-only 200
    const replay = await request(app)
      .post(`/api/workspaces/${ws}/integrations/ci`)
      .set("Content-Type", "application/json")
      .set("x-verdikt-signature", signed.signature)
      .send(signed.raw)
      .expect(200);
    assert.equal(replay.body.duplicate, true);
    assert.equal(replay.body.inserted_count, 0);
  });

  it("ingests npm_audit and graphql_inspector payloads via evals webhook and release integrations route, and rejects negative counts", async () => {
    const { human, ws } = await registerWorkspace("sec_evals_and_agent");
    await human
      .post(`/api/workspaces/${ws}/signal-definitions/adopt`)
      .send({ signal_id: "dependency_critical", required_for_certification: true })
      .expect(200);
    await human
      .post(`/api/workspaces/${ws}/signal-definitions/adopt`)
      .send({ signal_id: "breaking_api_changes", required_for_certification: true })
      .expect(200);

    const created = await human
      .post(`/api/workspaces/${ws}/releases`)
      .send({ version: "sec-evals-v1", release_type: "model_update" })
      .expect(201);
    const releaseId = created.body.id;

    // 1. Negative count rejected on /signals
    await human
      .post(`/api/releases/${releaseId}/signals`)
      .send({ source: "ci", signals: { security_critical: -1 } })
      .expect(400);

    // 2. Eval webhook with npm_audit
    const evalBody = {
      release_id: releaseId,
      provider: "npm_audit",
      payload: { metadata: { vulnerabilities: { critical: 0 } } }
    };
    const signedEval = await signVerdiktWebhook(ws, evalBody);
    const evalRes = await request(app)
      .post(`/api/workspaces/${ws}/integrations/evals`)
      .set("Content-Type", "application/json")
      .set("x-verdikt-signature", signedEval.signature)
      .send(signedEval.raw)
      .expect(200);
    assert.deepEqual(evalRes.body.integration.mapped_signal_ids, ["dependency_critical"]);

    // 3. Agent API key posts graphql_inspector diff to /signals/integrations -> completes certification
    const keyRes = await human
      .post(`/api/workspaces/${ws}/api-keys`)
      .send({ name: "ci-security-agent" })
      .expect(201);
    const apiKey = keyRes.body.api_key;

    const intRes = await request(app)
      .post(`/api/releases/${releaseId}/signals/integrations`)
      .set("Authorization", `Bearer ${apiKey}`)
      .send({
        provider: "graphql_inspector",
        payload: { changes: [{ type: "FIELD_ADDED", criticality: { level: "NON_BREAKING" } }] }
      })
      .expect(200);

    assert.deepEqual(intRes.body.integration.mapped_signal_ids, ["breaking_api_changes"]);
    assert.equal(intRes.body.integration.mapper_meta.format, "graphql_inspector");

    const detail = await human.get(`/api/releases/${releaseId}/detail`).expect(200);
    assert.equal(detail.body.release.status, "CERTIFIED");
    assert.equal(detail.body.release.evidence_quality, "PROGRAMMATIC_BACKED");

    // Clean up sanity check: ensure release row didn't leave stray mutation
    const sigCount = await queryOne("SELECT COUNT(*) AS c FROM signals WHERE release_id = $1", [releaseId]);
    assert.equal(Number(sigCount.c), 2);
  });
});

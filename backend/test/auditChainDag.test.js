"use strict";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || "postgresql://127.0.0.1:5432/verdikt_test";

const { describe, it, before, after, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { initDatabase, queryOne, run, closePool } = require("../src/database");
const { writeAudit } = require("../src/services/audit");
const { verifyAuditIntegrity } = require("../src/services/auditIntegrity");
const { buildWorkspaceAuditExport, EXPORT_VERSION } = require("../src/services/auditExport");
const {
  HISTORICAL_AUDIT_FORK_BASELINE,
  classifyForksAgainstBaseline,
  evaluateAuditMonitoring,
  reportAuditIntegrity
} = require("../src/jobs/auditIntegrityCheck");
const opsAlert = require("../src/lib/opsAlert");

const auditChainCjs = require("@useverdikt/shared/auditChain");
const verifyCjs = require("@useverdikt/shared/independentVerify");

const CLI = path.join(__dirname, "../../scripts/verdikt-verify.js");

function ed25519Pair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicPem: publicKey.export({ type: "spki", format: "pem" }).toString()
  };
}

/**
 * Build a synthetic production-shaped audit DAG with:
 * - SQL-era prefix (`postgres_json_text` hashes)
 * - Node-era suffix (`node_json_stringify` hashes)
 * - All 10 historical fork structures (11 off-canonical-path siblings),
 *   including the 3-child fork at 948 and chained forks at 976/978 and 1099/1101.
 * Uses purely synthetic payloads — never real production data.
 */
function buildProductionShapedFixture({
  workspaceId = "ws_8df7f530003040bb",
  extraForkAt = null
} = {}) {
  const events = [];
  const byId = new Map();

  // Map child_id -> explicit parent_id for the 10 historical fork structures.
  // Normal (non-fork) rows continue from the immediately preceding row by id.
  const explicitParentByChildId = new Map([
    [894, 893],
    [895, 893],
    [940, 939],
    [941, 939],
    [949, 948],
    [950, 948],
    [951, 948],
    [973, 972],
    [974, 972],
    [977, 976],
    [978, 976],
    [979, 978],
    [980, 978],
    [1023, 1022],
    [1024, 1022],
    [1034, 1033],
    [1035, 1033],
    [1100, 1099],
    [1101, 1099],
    [1102, 1101],
    [1103, 1101]
  ]);

  if (extraForkAt) {
    explicitParentByChildId.set(extraForkAt.childA, extraForkAt.parent);
    explicitParentByChildId.set(extraForkAt.childB, extraForkAt.parent);
  }

  // Representative subset of IDs spanning SQL-era (2..889) and all 10 Node-era forks (890..1120).
  const ids = [
    2, 3, 4, 888, 889, // 5 SQL-era rows
    890, 892, 893, 894, 895, 896,
    938, 939, 940, 941, 942,
    947, 948, 949, 950, 951, 952,
    971, 972, 973, 974, 975, 976, 977, 978, 979, 980, 981,
    1021, 1022, 1023, 1024, 1025,
    1032, 1033, 1034, 1035, 1036,
    1098, 1099, 1100, 1101, 1102, 1103, 1104,
    1110, 1111, 1112
  ];
  if (extraForkAt) {
    for (const id of [extraForkAt.parent, extraForkAt.childA, extraForkAt.childB, extraForkAt.after]) {
      if (id != null && !ids.includes(id)) ids.push(id);
    }
    ids.sort((a, b) => a - b);
  }

  let lastRow = null;
  for (let idx = 0; idx < ids.length; idx += 1) {
    const id = ids[idx];
    const isSqlEra = id <= 889;
    let prevHash = auditChainCjs.GENESIS;
    if (idx > 0) {
      const explicitParentId = explicitParentByChildId.get(id);
      const parentRow = explicitParentId != null ? byId.get(explicitParentId) : lastRow;
      assert.ok(parentRow, `missing parent row for id ${id}`);
      prevHash = parentRow.row_hash;
    }

    const row = {
      id: String(id),
      workspace_id: workspaceId,
      release_id: id % 2 === 0 ? null : `rel_synth_${id}`,
      event_type: isSqlEra ? "SYNTH_SQL_EVENT" : "SYNTH_NODE_EVENT",
      actor_type: isSqlEra ? "USER" : "SYSTEM",
      actor_name: isSqlEra ? "synth@example.test" : "verdikt-worker",
      details_json:
        id === 3
          ? JSON.stringify({ note: "café — 東京", nested: { a: "x:y,z", quote: 'a"b\\c' } })
          : id === 4
            ? null
            : JSON.stringify({ seq: id, label: "synthetic:fixture,check" }),
      created_at: new Date(Date.UTC(2026, 5, 17, 9, 0, 0) + idx * 1000).toISOString(),
      prev_hash: prevHash
    };
    row.row_hash = isSqlEra
      ? auditChainCjs.computeAuditRowHashPostgres(row, prevHash)
      : auditChainCjs.computeAuditRowHash(row, prevHash);

    events.push(row);
    byId.set(id, row);
    lastRow = row;
  }

  return events;
}

describe("audit chain dual-format canonicalisers & DAG verifier", () => {
  before(async () => {
    await initDatabase();
  });

  afterEach(() => {
    mock.restoreAll();
  });

  after(async () => {
    await closePool();
  });

  it("PostgreSQL canonicaliser matches live PostgreSQL json_build_object(...)::text byte-for-byte", async () => {
    const samples = [
      {
        workspace_id: "ws_pg_test",
        release_id: null,
        event_type: "AUTH_LOGIN_SUCCEEDED",
        actor_type: "USER",
        actor_name: "ada@example.test",
        details_json: JSON.stringify({ a: 1, b: "x : y, z" }),
        created_at: "2026-06-05T12:04:02.033Z",
        prev_hash: auditChainCjs.GENESIS
      },
      {
        workspace_id: "ws_pg_test",
        release_id: "rel_123",
        event_type: "SIGNALS_INGESTED",
        actor_type: "AGENT",
        actor_name: 'agent "quoted" \\ slash/ok',
        details_json: JSON.stringify({
          unicode: "café — naïve — 日本語 — ✓",
          controls: "line1\nline2\ttab\rret\b\f\u0007",
          nested: { colon: "a:b", comma: "c,d" }
        }),
        created_at: "2026-06-16T23:59:59.999Z",
        prev_hash: "a".repeat(64)
      },
      {
        workspace_id: "ws_pg_test",
        release_id: null,
        event_type: "NULL_DETAILS",
        actor_type: "SYSTEM",
        actor_name: "system",
        details_json: null,
        created_at: "2026-06-17T09:07:50.249Z",
        prev_hash: "b".repeat(64)
      }
    ];

    const auditChainEsm = await import("@useverdikt/shared/auditChain");

    for (const row of samples) {
      const pgRes = await queryOne(
        `SELECT
           json_build_object(
             'workspace_id', $1::text,
             'release_id', $2::text,
             'event_type', $3::text,
             'actor_type', $4::text,
             'actor_name', $5::text,
             'details_json', COALESCE($6::text, NULL),
             'created_at', $7::text,
             'prev_hash', $8::text
           )::text AS canonical,
           encode(digest(
             json_build_object(
               'workspace_id', $1::text,
               'release_id', $2::text,
               'event_type', $3::text,
               'actor_type', $4::text,
               'actor_name', $5::text,
               'details_json', COALESCE($6::text, NULL),
               'created_at', $7::text,
               'prev_hash', $8::text
             )::text,
             'sha256'
           ), 'hex') AS digest`,
        [
          row.workspace_id,
          row.release_id,
          row.event_type,
          row.actor_type,
          row.actor_name,
          row.details_json,
          row.created_at,
          row.prev_hash
        ]
      );

      assert.equal(auditChainCjs.canonicalAuditPayloadPostgres(row, row.prev_hash), pgRes.canonical);
      assert.equal(auditChainCjs.computeAuditRowHashPostgres(row, row.prev_hash), pgRes.digest);
      assert.equal(auditChainEsm.canonicalAuditPayloadPostgres(row, row.prev_hash), pgRes.canonical);
      assert.equal(auditChainEsm.computeAuditRowHashPostgres(row, row.prev_hash), pgRes.digest);
      assert.notEqual(auditChainCjs.computeAuditRowHash(row, row.prev_hash), pgRes.digest);
    }
  });

  it("verifies a production-shaped mixed-format DAG with all 10 historical forks (CJS & ESM parity)", async () => {
    const auditChainEsm = await import("@useverdikt/shared/auditChain");
    const events = buildProductionShapedFixture();

    const cjs = auditChainCjs.verifyAuditExportChain(events, { expectedWorkspaceId: "ws_8df7f530003040bb" });
    const esm = auditChainEsm.verifyAuditExportChain(events, { expectedWorkspaceId: "ws_8df7f530003040bb" });
    assert.deepEqual(esm, cjs);

    assert.equal(cjs.valid, true);
    assert.equal(cjs.hashes_valid, true);
    assert.equal(cjs.dag_valid, true);
    assert.equal(cjs.linear_chain, false);
    assert.equal(cjs.total, events.length);
    assert.equal(cjs.ok, events.length);
    assert.equal(cjs.tampered.length, 0);
    assert.equal(cjs.broken_chain.length, 0);
    assert.equal(cjs.missing_hash.length, 0);
    assert.equal(cjs.duplicate_hashes.length, 0);
    assert.equal(cjs.hash_formats.postgres_json_text, 5);
    assert.equal(cjs.hash_formats.node_json_stringify, events.length - 5);
    assert.equal(cjs.forks.length, 10);
    assert.deepEqual(cjs.off_canonical_path_ids, [
      "894",
      "940",
      "949",
      "950",
      "973",
      "977",
      "979",
      "1023",
      "1034",
      "1100",
      "1102"
    ]);
    assert.equal(cjs.canonical_path_length, events.length - 11);
    assert.deepEqual(cjs.canonical_tip, {
      id: events[events.length - 1].id,
      row_hash: events[events.length - 1].row_hash
    });

    const threeWay = cjs.forks.find((f) => f.parent_id === "948");
    assert.ok(threeWay);
    assert.deepEqual(threeWay.child_ids, ["949", "950", "951"]);
    assert.equal(threeWay.continuation_child_id, "951");
    assert.deepEqual(threeWay.off_path_child_ids, ["949", "950"]);
  });

  it("rejects SQL-only hash format appearing after a Node-format row (fail-closed era rule)", () => {
    const row1 = {
      id: 1,
      workspace_id: "ws_era",
      release_id: null,
      event_type: "E1",
      actor_type: "SYSTEM",
      actor_name: "sys",
      details_json: "{}",
      created_at: "2026-06-17T09:00:00.000Z",
      prev_hash: auditChainCjs.GENESIS
    };
    row1.row_hash = auditChainCjs.computeAuditRowHashPostgres(row1, row1.prev_hash);

    const row2 = {
      id: 2,
      workspace_id: "ws_era",
      release_id: null,
      event_type: "E2",
      actor_type: "SYSTEM",
      actor_name: "sys",
      details_json: "{}",
      created_at: "2026-06-17T10:00:00.000Z",
      prev_hash: row1.row_hash
    };
    row2.row_hash = auditChainCjs.computeAuditRowHash(row2, row2.prev_hash);

    const row3 = {
      id: 3,
      workspace_id: "ws_era",
      release_id: null,
      event_type: "E3",
      actor_type: "SYSTEM",
      actor_name: "sys",
      details_json: "{}",
      created_at: "2026-06-17T11:00:00.000Z",
      prev_hash: row2.row_hash
    };
    // Illegally hashed in legacy Postgres format after Node era began
    row3.row_hash = auditChainCjs.computeAuditRowHashPostgres(row3, row3.prev_hash);

    const res = auditChainCjs.verifyAuditExportChain([row1, row2, row3], { expectedWorkspaceId: "ws_era" });
    assert.equal(res.valid, false);
    assert.equal(res.hashes_valid, false);
    assert.equal(res.dag_valid, true);
    assert.equal(res.tampered.length, 1);
    assert.equal(res.tampered[0].id, 3);
    assert.equal(res.tampered[0].reason, "unexpected_hash_format");
  });

  it("fails closed on duplicate row_hash, unresolved prev_hash, missing row_hash, and unexpected GENESIS", () => {
    const base = buildProductionShapedFixture({ workspaceId: "ws_fail" }).slice(0, 8);

    // 1. Duplicate row_hash -> dag_valid = false
    const dupRow = { ...base[7], id: "999" };
    const dupRes = auditChainCjs.verifyAuditExportChain([...base, dupRow], { expectedWorkspaceId: "ws_fail" });
    assert.equal(dupRes.dag_valid, false);
    assert.equal(dupRes.valid, false);
    assert.equal(dupRes.duplicate_hashes.length, 1);
    assert.equal(dupRes.duplicate_hashes[0].reason, "duplicate_row_hash");

    // 2. Unresolved prev_hash -> dag_valid = false
    const orphan = {
      ...base[7],
      id: "999",
      prev_hash: "f".repeat(64)
    };
    orphan.row_hash = auditChainCjs.computeAuditRowHash(orphan, orphan.prev_hash);
    const orphanRes = auditChainCjs.verifyAuditExportChain([...base, orphan], { expectedWorkspaceId: "ws_fail" });
    assert.equal(orphanRes.hashes_valid, true);
    assert.equal(orphanRes.dag_valid, false);
    assert.equal(orphanRes.valid, false);
    assert.ok(orphanRes.broken_chain.some((b) => b.reason === "unresolved_prev_hash"));

    // 3. Missing row_hash -> hashes_valid = false & dag_valid = false
    const missing = { ...base[7], id: "999", row_hash: null };
    const missingRes = auditChainCjs.verifyAuditExportChain([...base, missing], { expectedWorkspaceId: "ws_fail" });
    assert.equal(missingRes.hashes_valid, false);
    assert.equal(missingRes.dag_valid, false);
    assert.equal(missingRes.valid, false);
    assert.equal(missingRes.missing_hash.length, 1);

    // 4. Mid-chain unexpected GENESIS -> dag_valid = false
    const restart = {
      ...base[7],
      id: "999",
      prev_hash: auditChainCjs.GENESIS
    };
    restart.row_hash = auditChainCjs.computeAuditRowHash(restart, restart.prev_hash);
    const restartRes = auditChainCjs.verifyAuditExportChain([...base, restart], { expectedWorkspaceId: "ws_fail" });
    assert.equal(restartRes.dag_valid, false);
    assert.equal(restartRes.valid, false);
    assert.ok(restartRes.broken_chain.some((b) => b.reason === "unexpected_genesis"));
  });

  it("verifies Ed25519 and HMAC anchors against forked DAG with DAG-wide event_count and offline CLI", async () => {
    const verifyEsm = await import("@useverdikt/shared/independentVerify");
    const keys = ed25519Pair();
    const events = buildProductionShapedFixture();
    const chain = auditChainCjs.verifyAuditExportChain(events, { expectedWorkspaceId: "ws_8df7f530003040bb" });
    assert.equal(chain.valid, true);
    assert.equal(chain.linear_chain, false);

    const anchoredAt = "2026-09-05T23:32:01.724Z";
    const signed_payload = auditChainCjs.buildAnchorPayload({
      workspaceId: "ws_8df7f530003040bb",
      tipEventId: chain.tip_event_id,
      tipRowHash: chain.tip_row_hash,
      eventCount: chain.total,
      anchoredAt
    });
    const edAnchor = {
      schema: auditChainCjs.ANCHOR_SCHEMA,
      workspace_id: "ws_8df7f530003040bb",
      tip_event_id: chain.tip_event_id,
      tip_row_hash: chain.tip_row_hash,
      event_count: chain.total,
      anchored_at: anchoredAt,
      algorithm: "ed25519",
      public_key_pem: keys.publicPem,
      signature: verifyCjs.signEd25519(signed_payload, keys.privatePem),
      signed_payload,
      external_kind: "none"
    };

    const cjsOk = verifyCjs.verifyAnchorAgainstChain(edAnchor, chain);
    const esmOk = verifyEsm.verifyAnchorAgainstChain(edAnchor, chain);
    assert.equal(cjsOk.ok, true);
    assert.equal(cjsOk.independently_verifiable, true);
    assert.equal(esmOk.ok, true);

    // Canonical-path-only event_count (excluding off-path siblings) must fail closed
    const badCountPayload = auditChainCjs.buildAnchorPayload({
      workspaceId: "ws_8df7f530003040bb",
      tipEventId: chain.tip_event_id,
      tipRowHash: chain.tip_row_hash,
      eventCount: chain.canonical_path_length,
      anchoredAt
    });
    const badCountAnchor = {
      ...edAnchor,
      event_count: chain.canonical_path_length,
      signed_payload: badCountPayload,
      signature: verifyCjs.signEd25519(badCountPayload, keys.privatePem)
    };
    const badCountRes = verifyCjs.verifyAnchorAgainstChain(badCountAnchor, chain);
    assert.equal(badCountRes.ok, false);
    assert.ok(badCountRes.errors.includes("anchor_event_count_mismatch"));

    // Offline CLI verifies the v2 export + anchor with exit 0
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdikt-dag-cli-"));
    const exportPath = path.join(dir, "audit-export.json");
    fs.writeFileSync(
      exportPath,
      JSON.stringify({
        export_version: EXPORT_VERSION,
        workspace_id: "ws_8df7f530003040bb",
        event_count: events.length,
        chain_anchor: edAnchor,
        events
      })
    );
    const cliOk = spawnSync(process.execPath, [CLI, "chain", exportPath], { encoding: "utf8" });
    assert.equal(cliOk.status, 0, cliOk.stderr);
    const cliOut = JSON.parse(cliOk.stdout);
    assert.equal(cliOut.ok, true);
    assert.equal(cliOut.chain.valid, true);
    assert.equal(cliOut.chain.hashes_valid, true);
    assert.equal(cliOut.chain.dag_valid, true);
    assert.equal(cliOut.chain.linear_chain, false);
    assert.equal(cliOut.chain.forks.length, 10);
    assert.equal(cliOut.anchor.ok, true);

    // Tampered export fails offline CLI with exit 1
    const badExportPath = path.join(dir, "audit-export-tampered.json");
    const tamperedEvents = events.map((e, i) => (i === 1 ? { ...e, details_json: '{"tampered":true}' } : e));
    fs.writeFileSync(
      badExportPath,
      JSON.stringify({
        export_version: EXPORT_VERSION,
        workspace_id: "ws_8df7f530003040bb",
        event_count: tamperedEvents.length,
        chain_anchor: edAnchor,
        events: tamperedEvents
      })
    );
    const cliBad = spawnSync(process.execPath, [CLI, "chain", badExportPath], { encoding: "utf8" });
    assert.equal(cliBad.status, 1);
    const cliBadOut = JSON.parse(cliBad.stderr);
    assert.equal(cliBadOut.ok, false);
    assert.equal(cliBadOut.chain.hashes_valid, false);
  });

  it("monitoring passes on the 10 known historical forks and ALERTS on any new or altered fork", async () => {
    const notify = mock.method(opsAlert, "notifyOps", async () => ({ ok: true }));

    // 1. Exact 10 known forks on ws_8df7f530003040bb -> monitoring_ok = true, no alert
    const knownEvents = buildProductionShapedFixture({ workspaceId: "ws_8df7f530003040bb" });
    const knownRes = auditChainCjs.verifyAuditExportChain(knownEvents, {
      expectedWorkspaceId: "ws_8df7f530003040bb"
    });
    const knownEval = await reportAuditIntegrity(knownRes, {
      notify: true,
      workspaceId: "ws_8df7f530003040bb"
    });
    assert.equal(knownEval.valid, true);
    assert.equal(knownEval.linear_chain, false);
    assert.equal(knownEval.known_forks.length, 10);
    assert.equal(knownEval.unexpected_forks.length, 0);
    assert.equal(knownEval.monitoring_ok, true);
    assert.equal(notify.mock.callCount(), 0);

    // 2. New 11th fork on ws_8df7f530003040bb -> valid DAG cryptographically, FAILS monitoring & alerts!
    const newForkEvents = buildProductionShapedFixture({
      workspaceId: "ws_8df7f530003040bb",
      extraForkAt: { parent: 1112, childA: 1113, childB: 1114, after: 1115 }
    });
    const newForkRes = auditChainCjs.verifyAuditExportChain(newForkEvents, {
      expectedWorkspaceId: "ws_8df7f530003040bb"
    });
    assert.equal(newForkRes.valid, true);
    assert.equal(newForkRes.dag_valid, true);
    assert.equal(newForkRes.forks.length, 11);

    const newForkEval = await reportAuditIntegrity(newForkRes, {
      notify: true,
      workspaceId: "ws_8df7f530003040bb"
    });
    assert.equal(newForkEval.monitoring_ok, false);
    assert.equal(newForkEval.known_forks.length, 10);
    assert.equal(newForkEval.unexpected_forks.length, 1);
    assert.equal(newForkEval.unexpected_forks[0].parent_id, "1112");
    assert.equal(notify.mock.callCount(), 1);
    assert.equal(notify.mock.calls[0].arguments[0].event, "audit_integrity_failed");

    // 3. Same fork topology on a DIFFERENT workspace -> ALL 10 forks unexpected -> FAILS monitoring & alerts!
    const otherWsEvents = buildProductionShapedFixture({ workspaceId: "ws_other_tenant" });
    const otherWsRes = auditChainCjs.verifyAuditExportChain(otherWsEvents, {
      expectedWorkspaceId: "ws_other_tenant"
    });
    const otherEval = evaluateAuditMonitoring(otherWsRes, { workspaceId: "ws_other_tenant" });
    assert.equal(otherEval.monitoring_ok, false);
    assert.equal(otherEval.known_forks.length, 0);
    assert.equal(otherEval.unexpected_forks.length, 10);

    // 4. Altered child set on a known baseline parent (missing sibling 949) -> unexpected fork
    const altered = classifyForksAgainstBaseline(
      [{ workspace_id: "ws_8df7f530003040bb", parent_id: "948", child_ids: ["950", "951"] }],
      { baseline: HISTORICAL_AUDIT_FORK_BASELINE }
    );
    assert.equal(altered.known_forks.length, 0);
    assert.equal(altered.unexpected_forks.length, 1);
  });

  it("DB integration: new sequential & concurrent appends after SQL+forked history extend tip with Node hashes and zero new forks", async () => {
    const ws = `ws_dag_int_${crypto.randomBytes(4).toString("hex")}`;

    // Seed 1 SQL-era row + 1 Node-era parent + 2 forked Node-era children directly via INSERT
    const r1 = {
      workspace_id: ws,
      release_id: null,
      event_type: "SEED_SQL",
      actor_type: "USER",
      actor_name: "seed@example.test",
      details_json: JSON.stringify({ era: "sql", text: "café:1,2" }),
      created_at: "2026-06-10T00:00:00.000Z",
      prev_hash: auditChainCjs.GENESIS
    };
    r1.row_hash = auditChainCjs.computeAuditRowHashPostgres(r1, r1.prev_hash);

    const r2 = {
      workspace_id: ws,
      release_id: null,
      event_type: "SEED_NODE_PARENT",
      actor_type: "SYSTEM",
      actor_name: "seed",
      details_json: JSON.stringify({ era: "node" }),
      created_at: "2026-06-17T12:00:00.000Z",
      prev_hash: r1.row_hash
    };
    r2.row_hash = auditChainCjs.computeAuditRowHash(r2, r2.prev_hash);

    const r3a = {
      workspace_id: ws,
      release_id: null,
      event_type: "SEED_FORK_A",
      actor_type: "SYSTEM",
      actor_name: "seed",
      details_json: JSON.stringify({ branch: "a" }),
      created_at: "2026-06-17T12:00:01.000Z",
      prev_hash: r2.row_hash
    };
    r3a.row_hash = auditChainCjs.computeAuditRowHash(r3a, r3a.prev_hash);

    const r3b = {
      workspace_id: ws,
      release_id: null,
      event_type: "SEED_FORK_B",
      actor_type: "SYSTEM",
      actor_name: "seed",
      details_json: JSON.stringify({ branch: "b" }),
      created_at: "2026-06-17T12:00:01.010Z",
      prev_hash: r2.row_hash
    };
    r3b.row_hash = auditChainCjs.computeAuditRowHash(r3b, r3b.prev_hash);

    for (const row of [r1, r2, r3a, r3b]) {
      await run(
        `INSERT INTO audit_events
           (workspace_id, release_id, event_type, actor_type, actor_name, details_json, created_at, prev_hash, row_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          row.workspace_id,
          row.release_id,
          row.event_type,
          row.actor_type,
          row.actor_name,
          row.details_json,
          row.created_at,
          row.prev_hash,
          row.row_hash
        ]
      );
    }

    // Fire 8 concurrent runtime writes via writeAudit — advisory lock must serialise them on top of r3b
    await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        writeAudit({
          workspaceId: ws,
          eventType: "CONCURRENT_POST_FORK",
          actorType: "SYSTEM",
          actorName: "test",
          details: { seq: idx }
        })
      )
    );

    const integrity = await verifyAuditIntegrity(ws);
    assert.equal(integrity.valid, true);
    assert.equal(integrity.hashes_valid, true);
    assert.equal(integrity.dag_valid, true);
    assert.equal(integrity.linear_chain, false);
    assert.equal(integrity.total, 12);
    assert.equal(integrity.ok, 12);
    assert.equal(integrity.hash_formats.postgres_json_text, 1);
    assert.equal(integrity.hash_formats.node_json_stringify, 11);
    assert.equal(integrity.forks.length, 1, "advisory lock must prevent any new forks");
    assert.equal(integrity.off_canonical_path_ids.length, 1);
    assert.equal(integrity.canonical_path_length, 11);

    // Server export v2 matches server integrity
    const exported = await buildWorkspaceAuditExport(ws, "json");
    assert.equal(exported.envelope.export_version, 2);
    assert.equal(exported.envelope.integrity_at_export.valid, true);
    assert.equal(exported.envelope.integrity_at_export.hashes_valid, true);
    assert.equal(exported.envelope.integrity_at_export.dag_valid, true);
    assert.equal(exported.envelope.integrity_at_export.linear_chain, false);
    assert.equal(exported.envelope.integrity_at_export.fork_count, 1);
    assert.equal(exported.envelope.integrity_at_export.off_canonical_path_count, 1);
    assert.deepEqual(exported.envelope.integrity_at_export.hash_formats, integrity.hash_formats);

    // First post-fork event must extend from r3b (highest-id child of the fork)
    const firstNew = exported.body.events[4];
    assert.equal(firstNew.prev_hash, r3b.row_hash);
  });
});

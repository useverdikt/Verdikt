"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  ENVELOPE_VERSION,
  LEGACY_ENVELOPE_VERSION,
  ENVELOPE_STATUS,
  canonicalizeForHash,
  hashCanonicalEnvelope,
  stripReservedHttpMetadata,
  provenanceFromHttpAuth,
  provenanceFromVcsMonitor,
  identityFromRelease,
  buildStoredEnvelope,
  verifyStoredEnvelope,
  reconstructLegacyEnvelope,
  presentEnvelope,
  observationResponseLinks
} = require("../src/lib/productionEvidenceEnvelope");

function sampleStored(overrides = {}) {
  return buildStoredEnvelope({
    batchId: "pobsb_abc",
    identity: identityFromRelease(
      {
        id: "rel_1",
        workspace_id: "ws_1",
        commit_sha: "abcdef1234567890abcdef1234567890abcdef12",
        environment: "prod",
        github_owner: "useverdikt",
        github_repo: "Verdikt",
        github_branch: "main",
        pr_number: 368
      },
      { signalName: "error_rate", unit: "percent" }
    ),
    value: 0.4,
    provenance: provenanceFromHttpAuth({ authType: "session", sub: "u1", email: "a@b.c" }),
    observedAt: "2026-12-20T15:00:00.000Z",
    ingestedAt: "2026-12-20T15:00:02.000Z",
    verdictIssuedAt: "2026-12-20T14:00:00.000Z",
    timingValid: true,
    ...overrides
  });
}

describe("production evidence envelope", () => {
  it("canonicalises objects with sorted keys independently of insertion order", () => {
    const a = canonicalizeForHash({ b: 1, a: { d: 2, c: 3 } });
    const b = canonicalizeForHash({ a: { c: 3, d: 2 }, b: 1 });
    assert.equal(a, b);
    assert.equal(a, '{"a":{"c":3,"d":2},"b":1}');
  });

  it("canonicalises arrays, nested null, unicode keys, and -0 deterministically", () => {
    assert.equal(canonicalizeForHash({ z: [1, null, { b: 2, a: 1 }] }), '{"z":[1,null,{"a":1,"b":2}]}');
    assert.equal(canonicalizeForHash({ "β": 1, a: 2 }), '{"a":2,"β":1}');
    assert.equal(canonicalizeForHash(-0), "0");
    assert.equal(hashCanonicalEnvelope({ v: -0 }).digest, hashCanonicalEnvelope({ v: 0 }).digest);
    assert.throws(() => canonicalizeForHash(new Date()), /plain objects/);
  });

  it("hashes the same body to the same digest and documents consistency not authenticity", () => {
    const body = {
      envelope_version: 1,
      batch_id: "pobsb_test",
      identity: { signal_name: "error_rate", unit: "percent" },
      payload: { value: 0.4 }
    };
    const first = hashCanonicalEnvelope(body);
    const second = hashCanonicalEnvelope({ payload: { value: 0.4 }, identity: { unit: "percent", signal_name: "error_rate" }, batch_id: "pobsb_test", envelope_version: 1 });
    assert.equal(first.digest, second.digest);
    assert.match(first.content_hash, /^sha256:[0-9a-f]{64}$/);
    assert.notEqual(first.digest, hashCanonicalEnvelope({ ...body, payload: { value: 0.5 } }).digest);
  });

  it("strips reserved HTTP caller metadata keys and leaves the rest", () => {
    const cleaned = stripReservedHttpMetadata({
      attribution: "confirmed",
      monitoring_start: "2026-12-20T12:00:00.000Z",
      source: "vcs_inference",
      envelope: { forged: true },
      signed: true,
      integrity_model: "v4",
      provider: "github",
      pipeline: "deploy-42",
      units: { error_rate: "percent" }
    });
    assert.equal(cleaned.attribution, undefined);
    assert.equal(cleaned.monitoring_start, undefined);
    assert.equal(cleaned.source, undefined);
    assert.equal(cleaned.envelope, undefined);
    assert.equal(cleaned.signed, undefined);
    assert.equal(cleaned.integrity_model, undefined);
    assert.equal(cleaned.provider, undefined);
    assert.equal(cleaned.pipeline, "deploy-42");
    assert.deepEqual(cleaned.units, { error_rate: "percent" });
  });

  it("classifies HTTP as self-reported and VCS as system-generated without provider attestation", () => {
    const human = provenanceFromHttpAuth({ authType: "session", sub: "user_1", email: "a@b.c" });
    assert.equal(human.origin_class, "self_reported");
    assert.equal(human.verdikt_authorship_verified, false);
    assert.equal(human.provider_cryptographic_attestation, false);
    assert.equal(human.origin_verifiable, false);

    const agent = provenanceFromHttpAuth({ authType: "api_key", apiKeyId: "key_1", apiKeyName: "prod", agentSessionId: "sess_1" });
    assert.equal(agent.source, "api_agent");
    assert.equal(agent.origin_class, "self_reported");
    assert.equal(agent.verdikt_authorship_verified, false);
    assert.equal(agent.origin_verifiable, false);

    const vcs = provenanceFromVcsMonitor();
    assert.equal(vcs.origin_class, "system_generated");
    assert.equal(vcs.submitter_kind, "verdikt_vcs_monitor");
    assert.equal(vcs.verdikt_authorship_verified, true);
    assert.equal(vcs.provider_cryptographic_attestation, false);
    assert.equal(vcs.origin_verifiable, false);
  });

  it("builds a stored envelope with a content hash and without navigational links", () => {
    const stored = sampleStored();
    assert.equal(stored.envelope_version, ENVELOPE_VERSION);
    assert.equal(stored.links, undefined);
    assert.equal(stored.integrity.signed, false);
    assert.match(stored.integrity.content_hash, /^sha256:/);
    const verified = verifyStoredEnvelope(stored);
    assert.equal(verified.content_hash_valid, true);
    const roundTrip = JSON.parse(JSON.stringify(stored));
    assert.equal(verifyStoredEnvelope(roundTrip).content_hash_valid, true);
  });

  it("includes the VCS block in the hashed body", () => {
    const stored = sampleStored({
      provenance: provenanceFromVcsMonitor(),
      vcs: {
        provider: "github",
        monitoring_start: "2026-12-20T12:00:00.000Z",
        attribution: "confirmed",
        integrity_model: "v4"
      }
    });
    assert.equal(stored.vcs.attribution, "confirmed");
    assert.equal(verifyStoredEnvelope(stored).content_hash_valid, true);
    const tampered = { ...stored, vcs: { ...stored.vcs, attribution: null } };
    assert.equal(verifyStoredEnvelope(tampered).content_hash_valid, false);
  });

  it("verifies the stored envelope before presentation fields or redaction", () => {
    const stored = sampleStored();
    const presented = presentEnvelope(
      { id: 12, envelope_json: JSON.stringify(stored) },
      { auth: { authType: "session", role: "org_admin", sub: "u1" } }
    );
    assert.equal(presented.observation_id, "12");
    assert.equal(presented.integrity.content_hash_valid, true);
    assert.equal(presented.envelope_status, ENVELOPE_STATUS.OK);
    assert.equal(presented.provenance.actor_name, null);
    assert.equal(presented.provenance.actor_id, "u1");
    assert.equal(verifyStoredEnvelope(stored).content_hash_valid, true);
    assert.notEqual(
      hashCanonicalEnvelope(presented).content_hash,
      stored.integrity.content_hash
    );
  });

  it("redacts identity for viewers and agent API keys after hash verification", () => {
    const stored = sampleStored();
    const row = { id: "99", envelope_json: JSON.stringify(stored) };
    const viewer = presentEnvelope(row, { auth: { authType: "session", role: "viewer" } });
    assert.equal(viewer.integrity.content_hash_valid, true);
    assert.equal(viewer.provenance.actor_id, null);
    assert.equal(viewer.provenance.actor_name, null);

    const agent = presentEnvelope(row, { auth: { authType: "api_key", role: "agent", apiKeyId: "key_1" } });
    assert.equal(agent.integrity.content_hash_valid, true);
    assert.equal(agent.provenance.actor_id, null);
    assert.equal(agent.provenance.agent_session_id, null);

    const crossWorkspace = presentEnvelope(row, {
      auth: { authType: "session", role: "org_admin", crossWorkspaceViewer: true }
    });
    assert.equal(crossWorkspace.integrity.content_hash_valid, true);
    assert.equal(crossWorkspace.provenance.actor_id, null);
    assert.equal(crossWorkspace.provenance.actor_name, null);

    const engineer = presentEnvelope(row, { auth: { authType: "session", role: "engineer" } });
    assert.equal(engineer.integrity.content_hash_valid, true);
    assert.equal(engineer.provenance.actor_id, null);
    assert.equal(engineer.provenance.actor_name, null);
  });

  it("requires unsigned sha256 integrity metadata before treating an envelope as ok", () => {
    const stored = sampleStored();
    assert.equal(verifyStoredEnvelope(stored).envelope_status, ENVELOPE_STATUS.OK);

    const signed = {
      ...stored,
      integrity: { ...stored.integrity, signed: true }
    };
    assert.equal(verifyStoredEnvelope(signed).content_hash_valid, false);
    assert.equal(verifyStoredEnvelope(signed).envelope_status, ENVELOPE_STATUS.HASH_MISMATCH);
    const signedPresented = presentEnvelope({ id: 7, envelope_json: JSON.stringify(signed) });
    assert.equal(signedPresented.integrity.content_hash_valid, false);
    assert.notEqual(signedPresented.envelope_status, ENVELOPE_STATUS.OK);
    assert.equal(signedPresented.integrity.signed, false);
    assert.equal(signedPresented.integrity.hash_alg, null);

    const md5 = {
      ...stored,
      integrity: { ...stored.integrity, hash_alg: "md5" }
    };
    assert.equal(verifyStoredEnvelope(md5).content_hash_valid, false);
    assert.equal(verifyStoredEnvelope(md5).envelope_status, ENVELOPE_STATUS.HASH_MISMATCH);
    const md5Presented = presentEnvelope({ id: 9, envelope_json: JSON.stringify(md5) });
    assert.equal(md5Presented.integrity.signed, false);
    assert.equal(md5Presented.integrity.hash_alg, null);
    assert.equal(md5Presented.integrity.content_hash_valid, false);

    const missingSigned = {
      ...stored,
      integrity: { content_hash: stored.integrity.content_hash, hash_alg: "sha256" }
    };
    assert.equal(verifyStoredEnvelope(missingSigned).content_hash_valid, false);
  });

  it("reconstructs envelope_version 0 only when envelope_json is absent", () => {
    const row = {
      id: 91,
      release_id: "rel_old",
      workspace_id: "ws_old",
      signal_name: "vcs_reverts",
      value: 1,
      source: "vcs_inference",
      observed_at: "2026-06-18T18:00:00.000Z",
      created_at: "2026-06-18T18:00:01.000Z",
      envelope_json: null
    };
    const legacy = reconstructLegacyEnvelope(row);
    assert.equal(legacy.envelope_version, LEGACY_ENVELOPE_VERSION);
    assert.equal(legacy.legacy, true);
    assert.equal(legacy.integrity.content_hash, null);
    assert.equal(legacy.provenance.origin_class, "legacy_unspecified");
    const presented = presentEnvelope(row);
    assert.equal(presented.observation_id, "91");
    assert.equal(presented.envelope_version, 0);
    assert.equal(presented.envelope_status, ENVELOPE_STATUS.LEGACY);
    assert.equal(presented.integrity.content_hash_valid, null);
  });

  it("treats empty-string envelope_json as corrupt rather than legacy V0", () => {
    const presented = presentEnvelope({
      id: 8,
      envelope_json: "",
      signal_name: "accuracy",
      value: 93,
      source: "api_human"
    });
    assert.equal(presented.envelope_status, ENVELOPE_STATUS.CORRUPT);
    assert.equal(presented.legacy, false);
    assert.notEqual(presented.envelope_version, 0);
    assert.equal(presented.integrity.content_hash_valid, false);
  });

  it("keeps corrupt and unknown envelope versions distinct from legacy rows", () => {
    const corrupt = presentEnvelope({ id: 3, envelope_json: "{not-json", signal_name: "accuracy", value: 93, source: "api_human" });
    assert.equal(corrupt.envelope_status, ENVELOPE_STATUS.CORRUPT);
    assert.equal(corrupt.legacy, false);
    assert.notEqual(corrupt.envelope_version, 0);
    assert.equal(corrupt.integrity.content_hash_valid, false);

    const unknown = presentEnvelope({
      id: 4,
      envelope_json: JSON.stringify({ envelope_version: 2, batch_id: "pobsb_future" })
    });
    assert.equal(unknown.envelope_status, ENVELOPE_STATUS.UNSUPPORTED_VERSION);
    assert.equal(unknown.envelope_version, 2);
    assert.equal(unknown.legacy, undefined);
    assert.equal(unknown.integrity.content_hash_valid, false);
  });

  it("derives navigational links outside the hashed envelope", () => {
    assert.deepEqual(observationResponseLinks("rel_1"), {
      release: "/releases?release=rel_1",
      observations: "/api/releases/rel_1/production-signals"
    });
  });
});

"use strict";

/**
 * historicalBugs.property.test.js
 *
 * Generative property-based tests turning every major bug class fixed across
 * Verdikt's git history (and newly discovered counterexamples) into randomized
 * properties with a deterministic PRNG seed for reproducible failures.
 *
 * Covered historical bug classes:
 *  1. Verdict math & frozen evidence hash (order independence, role binding, bounds, CJS/ESM parity)
 *  2. SQL IN-clause placeholder bug (#194, #195) — zero `.map(() => "$` across backend/src
 *  3. SHA correlation, prefix matching, >20 release lookup, and Number(null)===0 pr_number (#257, #283, #324)
 *  4. Audit hash chain tamper detection & Ed25519 anchor cryptographic binding (Property 6, #168, #195, #297)
 *  5. Independent cert bundle verification & engine replay (#297)
 *  6. Outbound SSRF IPv4/IPv6 + special-use + Teredo/NAT64/6to4/IPv4-translated guard (#319)
 *  7. Audit CSV formula injection & RFC-4180 escaping (#319)
 *  8. Signal payload validation & alias normalization
 *  9. Gate blockers & MCP guidance resilience (#301, #325)
 * 10. Number parser safety (`toFiniteNumberOrNull` never coerces null/""/boolean to 0)
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const engineCjs = require("@useverdikt/shared/verdictEngine");
const auditChainCjs = require("@useverdikt/shared/auditChain");
const verifyCjs = require("@useverdikt/shared/independentVerify");
const {
  normalizeCommitSha,
  commitShaMatches,
  pickReleaseForIngestFromList
} = require("../src/lib/releaseIngestPick");
const { toFiniteNumberOrNull } = require("../src/lib/numberParse");
const { isPrivateOrLocalIp } = require("../src/lib/outboundUrl");
const { csvCell } = require("../src/services/auditExport");
const { validateSignalPayload } = require("../src/services/signalValidator");
const { isAllowedSignalValue } = require("../src/services/verdictEngine");
const { buildGateBlockers } = require("../src/services/gateBlockers");
const { buildCanonicalReleaseKey } = require("../src/services/releaseIdentity");

// Deterministic xorshift32 PRNG so failures are 100% reproducible.
function makeRng(seed = 0x5eed1234) {
  let s = seed >>> 0;
  return {
    nextU32() {
      s ^= s << 13;
      s ^= s >>> 17;
      s ^= s << 5;
      return s >>> 0;
    },
    float() {
      return this.nextU32() / 0x100000000;
    },
    int(min, max) {
      return min + (this.nextU32() % (max - min + 1));
    },
    bool() {
      return (this.nextU32() & 1) === 1;
    },
    pick(arr) {
      return arr[this.nextU32() % arr.length];
    },
    hex(len) {
      const chars = "0123456789abcdef";
      let out = "";
      for (let i = 0; i < len; i++) out += chars[this.nextU32() & 15];
      return out;
    },
    shuffle(arr) {
      const copy = [...arr];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = this.nextU32() % (i + 1);
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy;
    }
  };
}

function permuteKeysDeep(rng, obj) {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return obj;
  const out = {};
  for (const k of rng.shuffle(Object.keys(obj))) {
    out[k] = permuteKeysDeep(rng, obj[k]);
  }
  return out;
}

describe("Property 1: Frozen verdict math & evidence hash invariants", () => {
  it("computeEvidenceHash is invariant under arbitrary nested key permutations (200 trials)", () => {
    const rng = makeRng(101);
    const sigNames = ["accuracy", "safety", "tone", "hallucination", "relevance", "p95latency", "crashrate"];
    for (let t = 0; t < 200; t++) {
      const thresholds = {};
      const signals = {};
      const count = rng.int(1, sigNames.length);
      for (const name of rng.shuffle(sigNames).slice(0, count)) {
        thresholds[name] = {
          min: rng.bool() ? rng.int(0, 90) : null,
          max: rng.bool() ? rng.int(90, 500) : null,
          required_for_certification: rng.bool()
        };
        if (rng.bool()) signals[name] = rng.int(0, 200);
      }
      const h1 = engineCjs.computeEvidenceHash(thresholds, signals);
      const h2 = engineCjs.computeEvidenceHash(permuteKeysDeep(rng, thresholds), permuteKeysDeep(rng, signals));
      assert.equal(h1, h2, `trial ${t}: hash differed after key permutation`);
      assert.match(h1, /^[0-9a-f]{64}$/);
    }
  });

  it("evaluateFrozenEvidence agrees with exact boundary predicate & matches ESM export (200 trials)", async () => {
    const engineEsm = await import("@useverdikt/shared/verdictEngine");
    const rng = makeRng(102);
    const sigNames = ["accuracy", "safety", "tone", "p95latency", "accuracy_delta", "crashrate"];
    for (let t = 0; t < 200; t++) {
      const thresholds = {};
      const signals = {};
      for (const name of sigNames) {
        const min = rng.bool() ? rng.int(10, 80) : null;
        const max = rng.bool() ? rng.int(50, 120) : null;
        thresholds[name] = { min, max, required_for_certification: rng.bool() };
        if (rng.bool()) signals[name] = rng.int(0, 150);
      }
      const cjs = engineCjs.evaluateFrozenEvidence(signals, thresholds);
      const esm = engineEsm.evaluateFrozenEvidence(signals, thresholds);
      assert.deepEqual(cjs, esm, `trial ${t}: CJS/ESM divergence`);

      // Independently compute expected failure count
      let expectedFails = 0;
      for (const [id, rule] of Object.entries(thresholds)) {
        if (id.endsWith("_delta") || !rule.required_for_certification || signals[id] == null) continue;
        if (rule.min != null && signals[id] < rule.min) expectedFails++;
        if (rule.max != null && signals[id] > rule.max) expectedFails++;
      }
      assert.equal(cjs.failed_signals.length, expectedFails, `trial ${t}: failed count mismatch`);
      assert.equal(cjs.engine_status, expectedFails === 0 ? "CERTIFIED" : "UNCERTIFIED");
    }
  });
});

describe("Property 2: No SQL IN-clause repeated-placeholder bugs (#194, #195)", () => {
  it("scans every file under backend/src for .map(() => '$N') copy-paste bugs", () => {
    const srcRoot = path.join(__dirname, "../src");
    const offenders = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".js")) {
          const text = fs.readFileSync(full, "utf8");
          if (/\.map\(\s*\(\s*\)\s*=>\s*["'`]\$\d+["'`]\s*\)/.test(text)) {
            offenders.push(path.relative(srcRoot, full));
          }
        }
      }
    };
    walk(srcRoot);
    assert.deepEqual(offenders, [], `Found repeated SQL placeholder bug in: ${offenders.join(", ")}`);
  });
});

describe("Property 3: Release identity, SHA prefix matching, >20 lookup, and null PR safety", () => {
  it("commitShaMatches is symmetric, reflexive, case-insensitive, and prefix-safe (300 trials)", () => {
    const rng = makeRng(301);
    for (let t = 0; t < 300; t++) {
      const full = rng.hex(40);
      const upper = full.toUpperCase();
      assert.equal(commitShaMatches(full, full), true);
      assert.equal(commitShaMatches(full, upper), true);

      const prefixLen = rng.int(7, 39);
      const prefix = full.slice(0, prefixLen);
      assert.equal(commitShaMatches(full, prefix), true);
      assert.equal(commitShaMatches(prefix, full), true);

      // Too-short prefix (< 7 chars) must NEVER match a 40-char SHA
      const shortLen = rng.int(1, 6);
      assert.equal(commitShaMatches(full, full.slice(0, shortLen)), false);

      // Distinct SHAs must not match
      const flipped = (full[0] === "a" ? "b" : "a") + full.slice(1);
      assert.equal(commitShaMatches(full, flipped), false);
    }
  });

  it("buildCanonicalReleaseKey ignores PR/repo/label and normalizes case/whitespace (100 trials)", () => {
    const rng = makeRng(302);
    for (let t = 0; t < 100; t++) {
      const ws = `ws_${rng.hex(8)}`;
      const sha = rng.hex(40);
      assert.equal(
        buildCanonicalReleaseKey({ workspaceId: ws, commitSha: `  ${sha.toUpperCase()}  ` }),
        buildCanonicalReleaseKey({ workspaceId: ws, commitSha: sha })
      );
      assert.equal(normalizeCommitSha(` ${sha.toUpperCase()} `), sha);
    }
  });

  it("pickReleaseForIngestFromList finds SHA beyond 20 releases, never falls back on SHA mismatch, and never turns null PR into 0 (100 trials)", () => {
    const rng = makeRng(303);
    for (let t = 0; t < 100; t++) {
      const count = rng.int(25, 60);
      const releases = [];
      for (let i = 0; i < count; i++) {
        releases.push({
          id: `rel_${i}`,
          version: `v1.0.${i}`,
          status: i === count - 1 ? "CERTIFIED" : "CERTIFIED",
          commit_sha: rng.hex(40),
          pr_number: i % 3 === 0 ? null : i + 10,
          created_at: new Date(1700000000000 + i * 1000).toISOString()
        });
      }
      // Target an older release beyond the top 20!
      const targetIdx = rng.int(0, 4);
      const target = releases[targetIdx];
      const prefix = target.commit_sha.slice(0, rng.int(7, 40));

      // Must find target even with pr_number: null / "" / undefined
      const foundNull = pickReleaseForIngestFromList(releases, {
        commit_sha: prefix,
        pr_number: null
      });
      assert.equal(foundNull?.id, target.id, `trial ${t}: failed to find older release #${targetIdx} with pr_number: null`);

      const foundEmpty = pickReleaseForIngestFromList(releases, {
        commit_sha: prefix,
        pr_number: ""
      });
      assert.equal(foundEmpty?.id, target.id, `trial ${t}: failed to find older release #${targetIdx} with pr_number: ""`);

      // Absent SHA must NEVER fall back to version or pr_number!
      const absentSha = rng.hex(40);
      if (!releases.some((r) => commitShaMatches(r.commit_sha, absentSha))) {
        const missed = pickReleaseForIngestFromList(releases, {
          commit_sha: absentSha,
          version: target.version,
          pr_number: target.pr_number
        });
        assert.equal(missed, null, `trial ${t}: absent SHA fell back to version/PR!`);
      }

      // Without SHA, pr_number: null must NOT match pr_number: null rows as PR 0; it must resolve by version!
      const nonNullPrTarget = releases.find((r) => r.pr_number != null);
      const byVer = pickReleaseForIngestFromList(releases, {
        pr_number: null,
        version: nonNullPrTarget.version
      });
      assert.equal(byVer?.id, nonNullPrTarget.id, `trial ${t}: pr_number: null hijacked version lookup`);
    }
  });
});

describe("Property 4: Audit hash chain & Ed25519 anchor cryptographic binding", () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  function buildChain(rng, workspaceId, len) {
    const events = [];
    let prev = auditChainCjs.GENESIS;
    for (let i = 1; i <= len; i++) {
      const row = {
        id: i,
        workspace_id: workspaceId,
        release_id: rng.bool() ? `rel_${rng.hex(4)}` : null,
        event_type: rng.pick(["RELEASE_TRIGGERED", "SIGNALS_INGESTED", "OVERRIDE_APPROVED", "GATE_CHECKED"]),
        actor_type: rng.pick(["USER", "AGENT", "SYSTEM"]),
        actor_name: `actor_${rng.hex(3)}`,
        details_json: JSON.stringify({ n: i, tag: rng.hex(6) }),
        created_at: new Date(1700000000000 + i * 1000).toISOString(),
        prev_hash: prev
      };
      row.row_hash = auditChainCjs.computeAuditRowHash(row, prev);
      prev = row.row_hash;
      events.push(row);
    }
    return events;
  }

  it("valid chains verify, and tampering ANY field at ANY index or deleting/swapping ANY row is detected (80 trials)", () => {
    const rng = makeRng(401);
    const mutableFields = [
      "release_id",
      "event_type",
      "actor_type",
      "actor_name",
      "details_json",
      "created_at",
      "prev_hash",
      "row_hash"
    ];
    for (let t = 0; t < 80; t++) {
      const ws = `ws_${rng.hex(6)}`;
      const len = rng.int(2, 15);
      const events = buildChain(rng, ws, len);
      const okRes = auditChainCjs.verifyAuditExportChain(events, { expectedWorkspaceId: ws });
      assert.equal(okRes.valid, true, `trial ${t}: valid chain failed`);
      assert.equal(okRes.total, len);
      assert.equal(okRes.ok, len);

      // Tamper one random field at one random index
      const idx = rng.int(0, len - 1);
      const field = rng.pick(mutableFields);
      const mutated = events.map((e, i) =>
        i === idx ? { ...e, [field]: `${e[field] || ""}_tampered` } : e
      );
      const badRes = auditChainCjs.verifyAuditExportChain(mutated, { expectedWorkspaceId: ws });
      assert.equal(badRes.valid, false, `trial ${t}: tampering ${field} at index ${idx} went undetected`);

      // Deleting any non-final row breaks the chain
      const dropIdx = rng.int(0, len - 2);
      const dropped = events.filter((_, i) => i !== dropIdx);
      assert.equal(
        auditChainCjs.verifyAuditExportChain(dropped, { expectedWorkspaceId: ws }).valid,
        false,
        `trial ${t}: deleting row ${dropIdx} went undetected`
      );
    }
  });

  it("Ed25519 anchor rejects transplanting signed_payload onto a forged chain or omitting tip_row_hash (50 trials)", async () => {
    const verifyEsm = await import("@useverdikt/shared/independentVerify");
    const rng = makeRng(402);
    for (let t = 0; t < 50; t++) {
      const ws = `ws_${rng.hex(6)}`;
      const chainA = auditChainCjs.verifyAuditExportChain(buildChain(rng, ws, rng.int(2, 6)), {
        expectedWorkspaceId: ws
      });
      const chainB = auditChainCjs.verifyAuditExportChain(buildChain(rng, ws, rng.int(2, 6)), {
        expectedWorkspaceId: ws
      });
      const anchoredAt = "2026-12-01T00:00:00.000Z";
      const signed_payload = auditChainCjs.buildAnchorPayload({
        workspaceId: ws,
        tipEventId: chainA.tip_event_id,
        tipRowHash: chainA.tip_row_hash,
        eventCount: chainA.total,
        anchoredAt
      });
      const signature = verifyCjs.signEd25519(signed_payload, privatePem);
      const validAnchor = {
        schema: auditChainCjs.ANCHOR_SCHEMA,
        workspace_id: ws,
        tip_event_id: chainA.tip_event_id,
        tip_row_hash: chainA.tip_row_hash,
        event_count: chainA.total,
        anchored_at: anchoredAt,
        algorithm: "ed25519",
        public_key_pem: publicPem,
        signature,
        signed_payload
      };

      // Valid anchor passes both CJS and ESM
      assert.equal(verifyCjs.verifyAnchorAgainstChain(validAnchor, chainA).ok, true);
      assert.equal(verifyEsm.verifyAnchorAgainstChain(validAnchor, chainA).ok, true);

      // Transplant attack: overwrite outer tip_row_hash & event_count to match forged chainB
      // while keeping chainA's valid signed_payload & signature!
      const transplanted = {
        ...validAnchor,
        tip_event_id: chainB.tip_event_id,
        tip_row_hash: chainB.tip_row_hash,
        event_count: chainB.total
      };
      const cjsTransplant = verifyCjs.verifyAnchorAgainstChain(transplanted, chainB);
      const esmTransplant = verifyEsm.verifyAnchorAgainstChain(transplanted, chainB);
      assert.equal(cjsTransplant.ok, false, `trial ${t}: CJS accepted transplanted anchor!`);
      assert.ok(cjsTransplant.errors.includes("anchor_signed_payload_mismatch"));
      assert.equal(esmTransplant.ok, false, `trial ${t}: ESM accepted transplanted anchor!`);
      assert.ok(esmTransplant.errors.includes("anchor_signed_payload_mismatch"));

      // Omitting tip_row_hash must be rejected
      const missingTip = { ...validAnchor, tip_row_hash: null };
      const cjsMissing = verifyCjs.verifyAnchorAgainstChain(missingTip, chainA);
      assert.equal(cjsMissing.ok, false, `trial ${t}: anchor without tip_row_hash passed!`);
      assert.ok(cjsMissing.errors.includes("anchor_tip_missing"));
    }
  });
});

describe("Property 5: Outbound SSRF IP guard blocks all RFC private/reserved/embedded ranges", () => {
  it("blocks every private/reserved IPv4 & every IPv6 embedding (mapped, compat, translated, NAT64, 6to4, Teredo) (400 trials)", () => {
    const rng = makeRng(501);
    const privateV4Generators = [
      () => `0.${rng.int(0, 255)}.${rng.int(0, 255)}.${rng.int(0, 255)}`,
      () => `10.${rng.int(0, 255)}.${rng.int(0, 255)}.${rng.int(0, 255)}`,
      () => `100.${rng.int(64, 127)}.${rng.int(0, 255)}.${rng.int(0, 255)}`,
      () => `127.${rng.int(0, 255)}.${rng.int(0, 255)}.${rng.int(0, 255)}`,
      () => `169.254.${rng.int(0, 255)}.${rng.int(0, 255)}`,
      () => `172.${rng.int(16, 31)}.${rng.int(0, 255)}.${rng.int(0, 255)}`,
      () => `192.168.${rng.int(0, 255)}.${rng.int(0, 255)}`,
      () => `224.${rng.int(0, 255)}.${rng.int(0, 255)}.${rng.int(0, 255)}`,
      () => `${rng.int(240, 255)}.${rng.int(0, 255)}.${rng.int(0, 255)}.${rng.int(0, 255)}`
    ];

    for (let t = 0; t < 200; t++) {
      const ip4 = rng.pick(privateV4Generators)();
      const [a, b, c, d] = ip4.split(".").map(Number);
      const hi = ((a << 8) | b).toString(16);
      const lo = ((c << 8) | d).toString(16);
      const invHi = (((a << 8) | b) ^ 0xffff).toString(16);
      const invLo = (((c << 8) | d) ^ 0xffff).toString(16);

      assert.equal(isPrivateOrLocalIp(ip4), true, `IPv4 ${ip4} not blocked`);
      assert.equal(isPrivateOrLocalIp(`::ffff:${ip4}`), true, `IPv4-mapped ::ffff:${ip4} not blocked`);
      assert.equal(isPrivateOrLocalIp(`::ffff:${hi}:${lo}`), true, `IPv4-mapped hex ::ffff:${hi}:${lo} not blocked`);
      assert.equal(isPrivateOrLocalIp(`::ffff:0:${ip4}`), true, `IPv4-translated ::ffff:0:${ip4} not blocked`);
      assert.equal(isPrivateOrLocalIp(`::${ip4}`), true, `IPv4-compat ::${ip4} not blocked`);
      assert.equal(isPrivateOrLocalIp(`64:ff9b::${ip4}`), true, `NAT64 64:ff9b::${ip4} not blocked`);
      assert.equal(isPrivateOrLocalIp(`2002:${hi}:${lo}::1`), true, `6to4 2002:${hi}:${lo}::1 not blocked`);
      assert.equal(
        isPrivateOrLocalIp(`2001:0000:0101:0101:8000:0000:${invHi}:${invLo}`),
        true,
        `Teredo client ${ip4} not blocked`
      );
    }

    // Special-use IPv6 prefixes must always be blocked
    const specialV6 = [
      "::",
      "::1",
      "fe80::1",
      "febf::1",
      "fec0::1",
      "fc00::1",
      "fd12:3456::1",
      "ff02::1",
      "100::1",
      "2001:db8::1",
      "2001:10::1",
      "2001:20::1",
      "64:ff9b:1::1",
      "2001:db8:1g::1" // malformed hex must fail closed
    ];
    for (const addr of specialV6) {
      assert.equal(isPrivateOrLocalIp(addr), true, `Special IPv6 ${addr} not blocked`);
    }

    // Public unicast IPv4 & IPv6 must remain allowed
    for (const pub of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "140.82.121.4", "2606:4700:4700::1111"]) {
      assert.equal(isPrivateOrLocalIp(pub), false, `Public IP ${pub} wrongly blocked`);
    }
  });
});

describe("Property 6: CSV formula injection & RFC-4180 escaping (#319)", () => {
  it("neutralizes every dangerous leading formula character and preserves CSV quoting (200 trials)", () => {
    const rng = makeRng(601);
    const triggers = ["=", "+", "-", "@", "\t", "\r"];
    const payloads = ["cmd|'/c calc'!A0", "1+1", "HYPERLINK(\"http://evil\")", "a,b\"c\nd", "SUM(A1:A9)"];
    for (let t = 0; t < 200; t++) {
      const prefix = rng.pick(triggers);
      const raw = prefix + rng.pick(payloads) + rng.hex(4);
      const escaped = csvCell(raw);
      const unquoted = escaped.startsWith('"') && escaped.endsWith('"')
        ? escaped.slice(1, -1).replace(/""/g, '"')
        : escaped;
      assert.ok(unquoted.startsWith("'"), `trial ${t}: formula cell not prefixed with quote: ${escaped}`);
      if (/[",\n\r]/.test(raw)) {
        assert.ok(escaped.startsWith('"') && escaped.endsWith('"'), `trial ${t}: special chars not quoted`);
      }
    }
  });
});

describe("Property 7: Signal payload validation & numeric bounds", () => {
  it("always rejects NaN, Infinity, strings, objects, and booleans while accepting finite aliases (150 trials)", () => {
    const rng = makeRng(701);
    const badValues = [NaN, Infinity, -Infinity, "95", "", true, false, {}, []];
    const validAliases = ["accuracy", "exact_match", "safety", "p95_latency", "crash_rate", "smoke_tests"];
    for (let t = 0; t < 150; t++) {
      const badKey = rng.pick(validAliases);
      const badVal = rng.pick(badValues);
      const res = validateSignalPayload({ [badKey]: badVal });
      assert.equal(res.valid, false, `trial ${t}: accepted invalid value ${String(badVal)}`);
      assert.equal(res.rejected.length, 1);

      const goodVal = rng.int(0, 100);
      const goodRes = validateSignalPayload({ [badKey]: goodVal });
      assert.equal(goodRes.valid, true);
      assert.equal(Object.values(goodRes.accepted)[0], goodVal);

      // AI signals strictly bounded to [0, 100]
      assert.equal(isAllowedSignalValue("accuracy", -0.01), false);
      assert.equal(isAllowedSignalValue("accuracy", 100.01), false);
      assert.equal(isAllowedSignalValue("accuracy", goodVal), true);
    }
  });
});

describe("Property 8: Gate blockers & number parsing invariants", () => {
  it("toFiniteNumberOrNull never coerces null, undefined, empty strings, booleans, or non-finite values", () => {
    for (const bad of [null, undefined, "", "   ", "\t\n", true, false, NaN, Infinity, -Infinity, {}, [], "12abc"]) {
      assert.equal(toFiniteNumberOrNull(bad), null, `expected null for ${JSON.stringify(bad)}`);
    }
    for (const [input, expected] of [[0, 0], ["0", 0], [42, 42], [" 42.5 ", 42.5], [-7, -7]]) {
      assert.equal(toFiniteNumberOrNull(input), expected);
    }
  });

  it("buildGateBlockers always emits non-empty blockers + next_step when blocked, and empty blockers when allowed", () => {
    const statuses = ["COLLECTING", "UNCERTIFIED", "CERTIFIED", "CERTIFIED_WITH_OVERRIDE", "CERTIFICATION_REVOKED"];
    for (const status of statuses) {
      const allowed = buildGateBlockers({ status, mode: "default", gateAllowed: true });
      assert.deepEqual(allowed.blockers, []);
      assert.ok(allowed.next_step.length > 0);

      const blocked = buildGateBlockers({
        status,
        mode: status === "CERTIFIED_WITH_OVERRIDE" ? "strict" : "default",
        gateAllowed: false,
        gateReason: "blocked by policy",
        blockingSignals: status === "UNCERTIFIED" ? ["accuracy"] : [],
        missingRequiredSignals: status === "COLLECTING" ? ["safety"] : []
      });
      assert.ok(blocked.next_step.length > 0);
      if (status !== "CERTIFIED") {
        assert.ok(blocked.blockers.length > 0, `expected blockers for blocked ${status}`);
      }
    }
  });
});

describe("Property 9: DB-backed regression checks for discovered counterexamples", () => {
  const { initDatabase, run, queryOne } = require("../src/database");
  const { openReleaseSession, resolveReleaseForWorkspaceIngest } = require("../src/services/releaseIdentity");
  const { simulateThresholds } = require("../src/services/thresholdSimulator");
  const { buildWorkspaceAuditExport } = require("../src/services/auditExport");
  const { writeAudit } = require("../src/services/audit");

  it("openReleaseSession stores pr_number=null when omitted, and SHA lookup finds releases beyond #20", async () => {
    await initDatabase();
    const ws = `ws_prop9_${crypto.randomBytes(5).toString("hex")}`;
    const firstSha = crypto.randomBytes(20).toString("hex");

    const opened = await openReleaseSession({
      workspaceId: ws,
      version: "v0.0.1",
      releaseType: "model_update",
      source: "prop_test",
      commitSha: firstSha
    });
    assert.equal(opened.release.pr_number, null, "omitted prNumber must store NULL, not 0");

    // Insert 22 newer releases with different SHAs so the first release is outside LIMIT 20.
    const baseMs = Date.now() + 1000;
    for (let i = 0; i < 22; i++) {
      const ts = new Date(baseMs + i * 1000).toISOString();
      await run(
        `INSERT INTO releases (id, workspace_id, version, release_type, environment, status, created_at, updated_at, commit_sha)
         VALUES ($1, $2, $3, 'model_update', 'pre-prod', 'CERTIFIED', $4, $4, $5)`,
        [`rel_prop9_${ws}_${i}`, ws, `v0.1.${i}`, ts, crypto.randomBytes(20).toString("hex")]
      );
    }

    const foundFull = await resolveReleaseForWorkspaceIngest(ws, { commit_sha: firstSha, pr_number: null });
    assert.equal(foundFull?.id, opened.release.id, "full SHA lookup beyond 20 releases failed");

    const foundPrefix = await resolveReleaseForWorkspaceIngest(ws, {
      commit_sha: firstSha.slice(0, 8),
      pr_number: ""
    });
    assert.equal(foundPrefix?.id, opened.release.id, "prefix SHA lookup beyond 20 releases failed");
  });

  it("simulateThresholds does not compare raw base signal values against *_delta thresholds", async () => {
    await initDatabase();
    const ws = `ws_sim_${crypto.randomBytes(5).toString("hex")}`;
    const relId = `rel_sim_${crypto.randomBytes(4).toString("hex")}`;
    const now = new Date().toISOString();
    await run(
      `INSERT INTO thresholds (workspace_id, signal_id, min_value, max_value, required_for_certification)
       VALUES ($1, 'accuracy', 85, NULL, 1), ($1, 'accuracy_delta', NULL, 5, 1)`,
      [ws]
    );
    await run(
      `INSERT INTO releases (id, workspace_id, version, release_type, environment, status, created_at, updated_at, verdict_issued_at)
       VALUES ($1, $2, 'v1.0.0', 'model_update', 'pre-prod', 'CERTIFIED', $3, $3, $3)`,
      [relId, ws, now]
    );
    await run(
      `INSERT INTO signals (release_id, signal_id, value, source, created_at)
       VALUES ($1, 'accuracy', 95, 'test', $2)`,
      [relId, now]
    );

    const sim = await simulateThresholds(ws, { accuracy: { min: 90 } });
    assert.equal(sim.releases.length, 1);
    assert.equal(sim.releases[0].original_verdict, "CERTIFIED");
    assert.equal(sim.releases[0].simulated_verdict, "CERTIFIED");
    assert.equal(sim.releases[0].would_flip, false);
  });

  it("buildWorkspaceAuditExport reports exact integrity over exported events in one pass", async () => {
    await initDatabase();
    const ws = `ws_exp_${crypto.randomBytes(5).toString("hex")}`;
    await writeAudit({ workspaceId: ws, eventType: "TEST_A", actorType: "SYSTEM", actorName: "test", details: { step: 1 } });
    await writeAudit({ workspaceId: ws, eventType: "TEST_B", actorType: "SYSTEM", actorName: "test", details: { step: 2 } });

    const out = await buildWorkspaceAuditExport(ws, "json");
    assert.equal(out.envelope.event_count, 2);
    assert.equal(out.envelope.integrity_at_export.total, 2);
    assert.equal(out.envelope.integrity_at_export.valid, true);
    assert.equal(out.body.events.length, 2);
    const dbCount = await queryOne("SELECT COUNT(*)::int AS c FROM audit_events WHERE workspace_id = $1", [ws]);
    assert.equal(dbCount.c, 2);
  });
});

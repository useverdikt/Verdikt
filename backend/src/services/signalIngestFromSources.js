"use strict";

/**
 * Applies CSV rows and remote integration metrics into the same
 * `signals` + `evaluateReleaseAfterSignalIngest` path as manual / webhook ingest.
 */

const { queryOne, queryAll, transaction } = require("../database");
const { nowIso } = require("../lib/time");
const { evaluateReleaseAfterSignalIngest } = require("./domain");
const { decryptStoredApiKey, normalizeDatadogSite } = require("./signalIntegrations");
const {
  extractVersionFromRow,
  mapFlatRowToSignals,
  mapIntegrationSignals,
  releaseVerdictLockedAgainstIngest
} = require("./verdictEngine");
const { buildIntegrationPullWarnings } = require("./integrationPullStatus");
const { deleteSourceSignalsForUnlockedReleases } = require("./signalSourceCleanup");
const { buildSignalProvenance } = require("../lib/provenance");
const { fetchWithTimeout } = require("../lib/fetchWithTimeout");
const { pickReleaseForIngestFromList, normalizeCommitSha, commitShaMatches } = require("../lib/releaseIngestPick");
const { metadataMatchesRelease, extractIdentityFromRow } = require("./releaseIdentity");

function sentryReleaseLookupCandidates(release) {
  const ver = String(release?.version || "").trim();
  const sha = normalizeCommitSha(release?.commit_sha);
  const repo = String(release?.github_repo || "").trim();
  const out = [];
  const push = (v) => {
    const s = String(v || "").trim();
    if (s && !out.includes(s)) out.push(s);
  };
  if (sha) {
    push(sha);
    if (sha.length > 12) push(sha.slice(0, 12));
    if (sha.length > 8) push(sha.slice(0, 8));
    if (sha.length > 7) push(sha.slice(0, 7));
    if (repo) {
      push(`${repo}@${sha}`);
      if (sha.length > 8) push(`${repo}@${sha.slice(0, 8)}`);
    }
  }
  if (ver) push(ver);
  return out;
}

function buildDatadogScopedQuery(baseQuery, release) {
  let q = String(baseQuery || "avg:trace.http.request.duration{*}").trim();
  const sha = normalizeCommitSha(release?.commit_sha);
  const ver = String(release?.version || "").trim();

  if (sha && q.includes("{{commit_sha}}")) {
    q = q.replace(/\{\{commit_sha\}\}/g, sha);
  }
  if (ver && q.includes("{{version}}")) {
    q = q.replace(/\{\{version\}\}/g, ver);
  }

  if (q.includes("{{commit_sha}}") || q.includes("{{version}}")) {
    return q;
  }

  if (sha && q.includes("{*}")) {
    return q.replace("{*}", `{git.commit.sha:${sha}}`);
  }
  if (sha && !q.includes("{")) {
    return `${q}{git.commit.sha:${sha}}`;
  }
  if (ver && q.includes("{*}")) {
    return q.replace("{*}", `{version:${ver}}`);
  }
  return q;
}

function integrationMatchesRelease(release, { name = "", metadata = {}, tag = "" }) {
  if (metadataMatchesRelease(release, metadata)) return true;
  const ver = String(release?.version || "").trim();
  const sha = release?.commit_sha ? String(release.commit_sha).trim() : "";
  const tagStr = String(tag || "").trim();
  const nameStr = String(name || "").trim();
  if (sha && tagStr && commitShaMatches(sha, tagStr)) return true;
  if (sha && nameStr && commitShaMatches(sha, nameStr)) return true;
  if (!ver) return false;
  return (
    (nameStr && nameStr.includes(ver)) ||
    String(metadata.version || "") === ver ||
    String(metadata.release || "") === ver ||
    String(metadata.release_version || "") === ver ||
    String(metadata.release_tag || "") === ver ||
    (tagStr && tagStr.includes(ver))
  );
}

function parseExtraJson(row) {
  if (!row || !row.extra_json) return {};
  try {
    return JSON.parse(row.extra_json);
  } catch {
    return {};
  }
}

function integrationTestMock(sid) {
  if (sid === "langsmith") {
    return {
      signals: { accuracy: 87, safety: 91, tone: 84, hallucination: 93, relevance: 86 },
      matched: true
    };
  }
  if (sid === "browserstack") {
    return { signals: { smoke: 100, e2e_regression: 97 }, matched: true };
  }
  if (sid === "sentry") {
    return { signals: { crashrate: 0.06, errorrate: 0.45, anrrate: 0.02 }, matched: true };
  }
  if (sid === "datadog") {
    return {
      signals: {
        startup: 2.4,
        screenload: 1.1,
        fps: 61,
        jserrors: 0.2,
        p95latency: 240,
        p99latency: 480,
        errorunderload: 0.4,
        recovery: 17
      },
      matched: true
    };
  }
  return { signals: {}, matched: false };
}

/**
 * @param {string} apiKey
 * @param {{ version?: string, commit_sha?: string|null }} release
 */
async function pullBraintrustExperimentSignals(apiKey, release) {
  const ver = String(release?.version || "").trim();
  if (!ver && !release?.commit_sha) return { signals: {}, matched: false, error: "empty_release_identity" };

  if (process.env.NODE_ENV === "test" || process.env.SKIP_INTEGRATION_PULL === "1") {
    return {
      signals: { accuracy: 88, safety: 90, tone: 86, hallucination: 92, relevance: 85 },
      matched: true
    };
  }

  const res = await fetchWithTimeout("https://api.braintrust.dev/v1/experiment?limit=120", {
    headers: { Authorization: `Bearer ${apiKey}` }
  });
  if (res.status === 401 || res.status === 403) {
    return { signals: {}, matched: false, error: "invalid_braintrust_key" };
  }
  if (!res.ok) {
    return { signals: {}, matched: false, error: `braintrust_http_${res.status}` };
  }
  const data = await res.json();
  const objs = Array.isArray(data.objects) ? data.objects : [];
  const match = objs.find((e) => {
    const n = String(e.name || "");
    const meta = e.metadata || {};
    return integrationMatchesRelease(release, { name: n, metadata: meta });
  });
  if (!match) return { signals: {}, matched: false, error: "no_experiment_for_version" };

  const raw = {
    ...(match.scores && typeof match.scores === "object" ? match.scores : {}),
    ...(match.metrics && typeof match.metrics === "object" ? match.metrics : {}),
    ...(match.summary && typeof match.summary === "object" ? match.summary : {})
  };
  const metrics = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "number" && Number.isFinite(v)) metrics[k] = v;
    else if (v && typeof v === "object") {
      if (typeof v.score === "number" && Number.isFinite(v.score)) metrics[k] = v.score;
      else if (typeof v.mean === "number" && Number.isFinite(v.mean)) metrics[k] = v.mean;
    }
  }
  const mapped = mapIntegrationSignals("braintrust", { metrics });
  return { signals: mapped.signals, matched: Object.keys(mapped.signals).length > 0 };
}

function browserStackBasicAuth(username, accessKey) {
  return `Basic ${Buffer.from(`${username}:${accessKey}`).toString("base64")}`;
}

/**
 * Pull smoke / e2e pass rates from BrowserStack Automate builds matched by commit SHA or version.
 * @param {string} username
 * @param {string} accessKey
 * @param {{ version?: string, commit_sha?: string|null }} release
 */
async function pullBrowserStackSignals(username, accessKey, release) {
  const ver = String(release?.version || "").trim();
  const user = String(username || "").trim();
  const key = String(accessKey || "").trim();
  if (!ver && !release?.commit_sha) return { signals: {}, matched: false, error: "empty_release_identity" };
  if (!user || !key) return { signals: {}, matched: false, error: "missing_browserstack_credentials" };

  if (process.env.NODE_ENV === "test" || process.env.SKIP_INTEGRATION_PULL === "1") {
    return integrationTestMock("browserstack");
  }

  const auth = browserStackBasicAuth(user, key);
  const buildsRes = await fetchWithTimeout("https://api.browserstack.com/automate/builds.json?limit=40", {
    headers: { Authorization: auth }
  });
  if (buildsRes.status === 401 || buildsRes.status === 403) {
    return { signals: {}, matched: false, error: "invalid_browserstack_credentials" };
  }
  if (!buildsRes.ok) return { signals: {}, matched: false, error: `browserstack_http_${buildsRes.status}` };

  const builds = await buildsRes.json();
  const list = Array.isArray(builds) ? builds : [];
  const match = list.find((b) => {
    const n = String(b.name || "");
    const tag = String(b.build_tag || b.tag || "");
    return integrationMatchesRelease(release, { name: n, tag });
  });
  if (!match || !match.hashed_id) {
    return { signals: {}, matched: false, error: "no_build_for_version" };
  }

  const sessionsRes = await fetchWithTimeout(
    `https://api.browserstack.com/automate/builds/${encodeURIComponent(match.hashed_id)}/sessions.json`,
    { headers: { Authorization: auth } }
  );
  if (!sessionsRes.ok) {
    return { signals: {}, matched: false, error: `browserstack_sessions_${sessionsRes.status}` };
  }

  const sessionsPayload = await sessionsRes.json();
  const sessions = Array.isArray(sessionsPayload) ? sessionsPayload : [];
  let smokePass = 0;
  let smokeTotal = 0;
  let e2ePass = 0;
  let e2eTotal = 0;

  for (const s of sessions) {
    const name = String(s.name || "").toLowerCase();
    const ok = String(s.status || "").toLowerCase() === "done" && !s.error;
    if (name.includes("e2e") || name.includes("regression")) {
      e2eTotal += 1;
      if (ok) e2ePass += 1;
    } else {
      smokeTotal += 1;
      if (ok) smokePass += 1;
    }
  }

  const metrics = {};
  if (smokeTotal > 0) metrics.smoke = Math.round((smokePass / smokeTotal) * 1000) / 10;
  else if (String(match.status || "").toLowerCase() === "passed") metrics.smoke = 100;

  if (e2eTotal > 0) metrics.e2e_regression = Math.round((e2ePass / e2eTotal) * 1000) / 10;
  else if (metrics.smoke != null && e2eTotal === 0 && smokeTotal > 0) {
    metrics.e2e_regression = metrics.smoke;
  }

  const mapped = mapIntegrationSignals("browserstack", { metrics });
  return {
    signals: mapped.signals,
    matched: Object.keys(mapped.signals).length > 0,
    error: Object.keys(mapped.signals).length ? undefined : "no_browserstack_metrics"
  };
}

async function pullLangSmithSignals(apiKey, release) {
  const ver = String(release?.version || "").trim();
  if (!ver && !release?.commit_sha) return { signals: {}, matched: false, error: "empty_release_identity" };

  if (process.env.NODE_ENV === "test" || process.env.SKIP_INTEGRATION_PULL === "1") {
    return integrationTestMock("langsmith");
  }

  const headers = { "Content-Type": "application/json", "x-api-key": apiKey };
  let res = await fetchWithTimeout("https://api.smith.langchain.com/api/v1/runs/query", {
    method: "POST",
    headers,
    body: JSON.stringify({
      limit: 150,
      is_root: true,
      select: ["id", "name", "extra", "outputs", "feedback_stats", "run_type"]
    })
  });
  if (res.status === 401 || res.status === 403) {
    res = await fetchWithTimeout("https://api.smith.langchain.com/api/v1/runs/query", {
      method: "POST",
      headers: { ...headers, Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        limit: 150,
        is_root: true,
        select: ["id", "name", "extra", "outputs", "feedback_stats", "run_type"]
      })
    });
  }
  if (!res.ok) return { signals: {}, matched: false, error: `langsmith_http_${res.status}` };

  const data = await res.json();
  const runs = Array.isArray(data.runs) ? data.runs : Array.isArray(data.data) ? data.data : [];
  const match = runs.find((r) => {
    const n = String(r.name || "");
    const ex = r.extra && typeof r.extra === "object" ? r.extra : {};
    const meta = ex.metadata && typeof ex.metadata === "object" ? ex.metadata : {};
    return integrationMatchesRelease(release, { name: n, metadata: meta });
  });
  if (!match) return { signals: {}, matched: false, error: "no_run_for_version" };

  const metrics = {};
  const out = match.outputs && typeof match.outputs === "object" ? match.outputs : {};
  const scores = out.scores && typeof out.scores === "object" ? out.scores : out;
  for (const [k, v] of Object.entries(scores)) {
    if (typeof v === "number" && Number.isFinite(v)) metrics[k] = v;
  }
  if (match.feedback_stats && typeof match.feedback_stats === "object") {
    for (const [k, v] of Object.entries(match.feedback_stats)) {
      if (typeof v === "number" && Number.isFinite(v)) metrics[k] = v;
    }
  }
  const mapped = mapIntegrationSignals("langsmith", { metrics });
  return { signals: mapped.signals, matched: Object.keys(mapped.signals).length > 0 };
}

async function pullSentrySignals(token, release) {
  const candidates = sentryReleaseLookupCandidates(release);
  if (!candidates.length) return { signals: {}, matched: false, error: "empty_release_identity" };

  if (process.env.NODE_ENV === "test" || process.env.SKIP_INTEGRATION_PULL === "1") {
    return integrationTestMock("sentry");
  }

  const auth = { Authorization: `Bearer ${token}` };
  const orgsRes = await fetchWithTimeout("https://sentry.io/api/0/organizations/", { headers: auth });
  if (!orgsRes.ok) return { signals: {}, matched: false, error: `sentry_orgs_${orgsRes.status}` };
  const orgs = await orgsRes.json();
  const slug = Array.isArray(orgs) && orgs[0]?.slug ? orgs[0].slug : null;
  if (!slug) return { signals: {}, matched: false, error: "no_sentry_org" };

  let rel = null;
  let matchedVersion = null;
  for (const lookup of candidates) {
    const enc = encodeURIComponent(lookup);
    const relRes = await fetchWithTimeout(`https://sentry.io/api/0/organizations/${slug}/releases/${enc}/`, { headers: auth });
    if (relRes.ok) {
      rel = await relRes.json();
      matchedVersion = lookup;
      break;
    }
  }
  if (!rel || !matchedVersion) {
    return { signals: {}, matched: false, error: "release_not_found" };
  }

  const enc = encodeURIComponent(matchedVersion);
  let healthRes = await fetchWithTimeout(
    `https://sentry.io/api/0/organizations/${slug}/releases/${enc}/health/sessions/?statsPeriod=24h`,
    { headers: auth }
  );
  const metrics = {};
  if (healthRes.ok) {
    const health = await healthRes.json();
    const detail = health.detail && typeof health.detail === "object" ? health.detail : health;
    const adoption = detail.session_adoption || detail.sessions || detail;
    const crashRate =
      adoption?.crash_rate ??
      adoption?.crashRate ??
      (typeof adoption?.crashed === "number" && typeof adoption?.total === "number"
        ? adoption.crashed / Math.max(1, adoption.total)
        : null);
    if (typeof crashRate === "number" && Number.isFinite(crashRate)) {
      metrics.crashrate = crashRate > 1 ? crashRate / 100 : crashRate;
    }
    const errRate =
      adoption?.error_rate ?? adoption?.errorRate ?? (typeof adoption?.errored === "number" ? adoption.errored / Math.max(1, adoption.total || 1) : null);
    if (typeof errRate === "number" && Number.isFinite(errRate)) {
      metrics.errorrate = errRate > 1 ? errRate / 100 : errRate;
    }
  }

  if (!Object.keys(metrics).length && typeof rel.newGroups === "number") {
    metrics.errorrate = Math.min(1, rel.newGroups / 50);
  }

  const mapped = mapIntegrationSignals("sentry", { metrics });
  const matched = Object.keys(mapped.signals).length > 0;
  return { signals: mapped.signals, matched, error: matched ? undefined : "no_sentry_metrics" };
}

async function pullDatadogSignals(apiKey, appKey, site, extra, release = null) {
  if (!apiKey || !appKey) return { signals: {}, matched: false, error: "missing_datadog_keys" };

  if (process.env.NODE_ENV === "test" || process.env.SKIP_INTEGRATION_PULL === "1") {
    return integrationTestMock("datadog");
  }

  let siteHost;
  try {
    siteHost = normalizeDatadogSite(site);
  } catch {
    return { signals: {}, matched: false, error: "invalid_datadog_site" };
  }
  const base = `https://api.${siteHost}`;
  const from = Math.floor(Date.now() / 1000) - 7200;
  const to = Math.floor(Date.now() / 1000);

  const customQuery =
    typeof extra?.datadog_query === "string" && extra.datadog_query.trim()
      ? extra.datadog_query.trim()
      : "avg:trace.http.request.duration{*}";
  const scopedQuery = buildDatadogScopedQuery(customQuery, release);

  const url = new URL(`${base}/api/v1/query`);
  url.searchParams.set("from", String(from));
  url.searchParams.set("to", String(to));
  url.searchParams.set("query", scopedQuery);

  const res = await fetchWithTimeout(url, {
    headers: {
      "DD-API-KEY": apiKey,
      "DD-APPLICATION-KEY": appKey
    }
  });
  if (res.status === 403 || res.status === 401) {
    return { signals: {}, matched: false, error: "invalid_datadog_keys" };
  }
  if (!res.ok) return { signals: {}, matched: false, error: `datadog_http_${res.status}` };

  const data = await res.json();
  const series = Array.isArray(data.series) ? data.series : [];
  const vals = [];
  for (const s of series) {
    const pl = s.pointlist || s.points || [];
    for (let i = pl.length - 1; i >= 0; i--) {
      const pt = pl[i];
      const v = Array.isArray(pt) && pt.length >= 2 ? pt[1] : null;
      if (typeof v === "number" && Number.isFinite(v)) {
        vals.push(v);
        break;
      }
    }
  }
  vals.sort((a, b) => a - b);

  const metrics = {};
  if (vals.length) {
    metrics.p95latency = vals[Math.floor((vals.length - 1) * 0.95)] ?? vals[vals.length - 1];
    metrics.p99latency = vals[Math.floor((vals.length - 1) * 0.99)] ?? vals[vals.length - 1];
  }
  if (!Object.keys(metrics).length) {
    return {
      signals: {},
      matched: false,
      error: "no_datadog_series_set_extra.datadog_query_for_your_apm_metrics"
    };
  }

  const mapped = mapIntegrationSignals("datadog", { metrics });
  return { signals: mapped.signals, matched: Object.keys(mapped.signals).length > 0 };
}

async function deleteSignalsForCsvImport(importId) {
  return deleteSourceSignalsForUnlockedReleases(`csv:${importId}`);
}

async function applyPulledSignals(releaseId, sourceTag, version, signals, outKey) {
  const insertSql = `INSERT INTO signals (release_id, signal_id, value, source, created_at, idempotency_key, provenance_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`;
  const provenanceJson = JSON.stringify(
    buildSignalProvenance({
      source: sourceTag,
      verifierType: "integration_pull",
      provider: outKey
    })
  );

  let n = 0;
  const applied = await transaction(async (tx) => {
    // The pull ran outside any lock; a verdict that locked the release meanwhile
    // must not have its certified evidence deleted and replaced.
    const locked = await tx.queryOne(
      "SELECT status, environment, verdict_issued_at FROM releases WHERE id = $1 FOR SHARE",
      [releaseId]
    );
    if (releaseVerdictLockedAgainstIngest(locked)) return false;
    await tx.run("DELETE FROM signals WHERE release_id = $1 AND source = $2", [releaseId, sourceTag]);
    for (const [signalId, value] of Object.entries(signals)) {
      const idem = `pull:${outKey}:${version}:${signalId}`;
      await tx.run(insertSql, [releaseId, signalId, value, sourceTag, nowIso(), idem, provenanceJson]);
      n += 1;
    }
    return true;
  });
  if (!applied) return { ok: false, error: "release_locked" };

  const fresh = await queryOne("SELECT * FROM releases WHERE id = $1", [releaseId]);
  const evalResult = await evaluateReleaseAfterSignalIngest(fresh, releaseId, sourceTag, n);
  return { ok: true, signals: Object.keys(signals), evaluation: evalResult };
}

async function applyCsvImportToWorkspace(workspaceId, importId) {
  const row = await queryOne("SELECT * FROM signal_csv_imports WHERE id = $1 AND workspace_id = $2", [
    importId,
    workspaceId
  ]);
  if (!row) return { applied: false, reason: "import_not_found" };
  if (!row.rows_json) return { applied: false, reason: "no_rows_json_reupload_csv" };

  let rows;
  try {
    rows = JSON.parse(row.rows_json);
  } catch {
    return { applied: false, reason: "invalid_rows_json" };
  }
  if (!Array.isArray(rows) || rows.length === 0) return { applied: false, reason: "empty_rows" };

  await deleteSignalsForCsvImport(importId);

  const insertSignalSql = `INSERT INTO signals (release_id, signal_id, value, source, created_at, idempotency_key, provenance_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`;
  const csvProvenanceJson = JSON.stringify(
    buildSignalProvenance({
      source: `csv:${importId}`,
      verifierType: "csv_import",
      provider: "csv"
    })
  );

  const workspaceReleases = await queryAll(
    "SELECT * FROM releases WHERE workspace_id = $1 ORDER BY created_at DESC",
    [workspaceId]
  );

  const byRelease = new Map();
  const skipped = [];

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const csvRow = rows[rowIndex];
    const identity = extractIdentityFromRow(csvRow);
    const ver = identity.version || extractVersionFromRow(csvRow);
    if (!identity.commit_sha && !ver) {
      skipped.push({ row: rowIndex, reason: "no_release_identity_column" });
      continue;
    }
    const rel = pickReleaseForIngestFromList(workspaceReleases, {
      commit_sha: identity.commit_sha,
      pr_number: identity.pr_number,
      version: ver
    });
    if (!rel) {
      skipped.push({
        row: rowIndex,
        reason: "release_not_found",
        version: ver,
        commit_sha: identity.commit_sha || null
      });
      continue;
    }
    if (releaseVerdictLockedAgainstIngest(rel)) {
      skipped.push({ row: rowIndex, reason: "release_locked", version: ver });
      continue;
    }
    const signals = mapFlatRowToSignals(csvRow);
    if (!Object.keys(signals).length) {
      skipped.push({ row: rowIndex, reason: "no_mappable_signals", version: ver });
      continue;
    }
    if (!byRelease.has(rel.id)) {
      byRelease.set(rel.id, { release: rel, batches: [] });
    }
    byRelease.get(rel.id).batches.push({ rowIndex, signals });
  }

  const releasesOut = [];

  for (const [releaseId, { release, batches }] of byRelease) {
    let inserted = 0;
    const applied = await transaction(async (tx) => {
      const locked = await tx.queryOne(
        "SELECT status, environment, verdict_issued_at FROM releases WHERE id = $1 FOR SHARE",
        [releaseId]
      );
      if (releaseVerdictLockedAgainstIngest(locked)) return false;
      for (const { rowIndex, signals } of batches) {
        for (const [signalId, value] of Object.entries(signals)) {
          const idem = `csv:${importId}:r${rowIndex}:${signalId}`;
          await tx.run(insertSignalSql, [
            releaseId,
            signalId,
            value,
            `csv:${importId}`,
            nowIso(),
            idem,
            csvProvenanceJson
          ]);
          inserted += 1;
        }
      }
      return true;
    });
    if (!applied) {
      for (const { rowIndex } of batches) {
        skipped.push({ row: rowIndex, reason: "release_locked", version: release.version });
      }
      continue;
    }

    const evalOut = await evaluateReleaseAfterSignalIngest(release, releaseId, `csv:${importId}`, inserted);
    releasesOut.push({
      release_id: releaseId,
      version: release.version,
      signals_inserted: inserted,
      evaluation: evalOut
    });
  }

  return {
    applied: true,
    import_id: importId,
    skipped,
    releases: releasesOut
  };
}

async function fetchIntegrationSignals(integ, release, releaseIdentity) {
  const sid = integ.source_id;
  const extra = parseExtraJson(integ);
  const apiKeyPlain = decryptStoredApiKey(integ.api_key, release.workspace_id, sid);

  if (sid === "braintrust") {
    const pull = await pullBraintrustExperimentSignals(apiKeyPlain, releaseIdentity);
    return { sid, matched: pull.matched, signals: pull.signals, error: pull.error };
  }

  if (sid === "langsmith") {
    const pull = await pullLangSmithSignals(apiKeyPlain, releaseIdentity);
    return { sid, matched: pull.matched, signals: pull.signals, error: pull.error };
  }

  if (sid === "browserstack") {
    const username = extra.username || "";
    const pull = await pullBrowserStackSignals(username, apiKeyPlain, releaseIdentity);
    return { sid, matched: pull.matched, signals: pull.signals, error: pull.error };
  }

  if (sid === "sentry") {
    const pull = await pullSentrySignals(apiKeyPlain, releaseIdentity);
    return { sid, matched: pull.matched, signals: pull.signals, error: pull.error };
  }

  if (sid === "datadog") {
    const appKey = extra.app_key;
    const site = extra.site || "datadoghq.com";
    const pull = await pullDatadogSignals(apiKeyPlain, appKey, site, extra, releaseIdentity);
    return { sid, matched: pull.matched, signals: pull.signals, error: pull.error };
  }

  return { sid, matched: false, signals: null, error: "unsupported_source" };
}

async function pullConnectedSourcesForRelease(release) {
  const out = {};
  const ws = release.workspace_id;
  const rid = release.id;
  const version = String(release.version || "").trim();
  const releaseIdentity = {
    version,
    commit_sha: release.commit_sha || null,
    github_repo: release.github_repo || null
  };

  if (releaseVerdictLockedAgainstIngest(release)) {
    return { ok: false, error: "release_locked", sources: {} };
  }

  const integrationRows = await queryAll(
    "SELECT source_id, api_key, extra_json FROM signal_integrations WHERE workspace_id = $1",
    [ws]
  );

  if (!integrationRows.length) {
    const empty = { ok: true, workspace_id: ws, release_id: rid, sources: {}, message: "no_connected_integrations" };
    empty.warnings = buildIntegrationPullWarnings(empty, release);
    return empty;
  }

  const settled = await Promise.allSettled(
    integrationRows.map((integ) => fetchIntegrationSignals(integ, release, releaseIdentity))
  );

  for (const entry of settled) {
    if (entry.status === "rejected") {
      console.error("[sources/pull] integration fetch rejected:", entry.reason?.message || entry.reason);
      continue;
    }
    const { sid, matched, signals, error } = entry.value;
    if (!matched || !Object.keys(signals || {}).length) {
      out[sid] = { ok: false, error: error || "no_signals" };
      continue;
    }
    out[sid] = await applyPulledSignals(rid, `pulled:${sid}`, version, signals, sid);
  }

  return {
    ok: true,
    workspace_id: ws,
    release_id: rid,
    sources: out,
    warnings: buildIntegrationPullWarnings({ sources: out, message: null }, release)
  };
}

module.exports = {
  applyCsvImportToWorkspace,
  applyPulledSignals,
  deleteSignalsForCsvImport,
  pullBraintrustExperimentSignals,
  pullBrowserStackSignals,
  pullConnectedSourcesForRelease,
  fetchIntegrationSignals
};

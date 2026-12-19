"use strict";

/**
 * Thin, deterministic mappers for standard CI security & contract payloads.
 * Verdikt aggregates scanner/diff output into numeric signals — it does not run scanners.
 *
 * Supported formats:
 * - SARIF 2.1.0 (GitHub Code Scanning, CodeQL, Semgrep, Trivy SARIF, Snyk Code SARIF)
 *   → { security_critical, security_high }
 * - Dependency audits (npm/pnpm audit JSON, Snyk JSON, Trivy JSON, OSV-Scanner JSON)
 *   → { dependency_critical }
 * - Breaking API / schema diffs (oasdiff, buf breaking, graphql-inspector, generic breaking lists)
 *   → { breaking_api_changes }
 */

const SARIF_PROVIDERS = new Set(["sarif", "codeql", "semgrep", "code_scanning", "sast"]);
const DEPENDENCY_AUDIT_PROVIDERS = new Set([
  "dependency_audit",
  "npm_audit",
  "pnpm_audit",
  "yarn_audit",
  "snyk",
  "trivy",
  "osv",
  "sca"
]);
const API_DIFF_PROVIDERS = new Set([
  "api_diff",
  "schema_diff",
  "oasdiff",
  "buf",
  "graphql_inspector",
  "contract_diff",
  "contracts"
]);

const SUPPORTED_SECURITY_PROVIDERS = Object.freeze([
  ...SARIF_PROVIDERS,
  ...DEPENDENCY_AUDIT_PROVIDERS,
  ...API_DIFF_PROVIDERS
]);

function normalizeProvider(provider) {
  return String(provider || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

function toFiniteScore(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function toNonNegativeInt(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (!Number.isInteger(value) || value < 0) return null;
  return value;
}

function normalizeSeverityText(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s === "critical") return "critical";
  if (s === "high") return "high";
  if (s === "medium" || s === "moderate" || s === "low" || s === "info" || s === "note" || s === "warning" || s === "none") {
    return "other";
  }
  return null;
}

function classifyCvssScore(score) {
  if (score == null) return null;
  if (score >= 9.0) return "critical";
  if (score >= 7.0) return "high";
  return "other";
}

function buildSarifRuleLookup(run) {
  const byId = new Map();
  const byIndex = [];
  const driverRules = Array.isArray(run?.tool?.driver?.rules) ? run.tool.driver.rules : [];
  for (let i = 0; i < driverRules.length; i += 1) {
    const rule = driverRules[i];
    byIndex[i] = rule;
    if (rule && typeof rule.id === "string" && rule.id) {
      byId.set(rule.id, rule);
    }
  }
  const extensions = Array.isArray(run?.tool?.extensions) ? run.tool.extensions : [];
  for (const ext of extensions) {
    const extRules = Array.isArray(ext?.rules) ? ext.rules : [];
    for (const rule of extRules) {
      if (rule && typeof rule.id === "string" && rule.id && !byId.has(rule.id)) {
        byId.set(rule.id, rule);
      }
    }
  }
  return { byId, byIndex };
}

function classifySarifResultSeverity(result, rule) {
  const resProps = result?.properties && typeof result.properties === "object" ? result.properties : {};
  const ruleProps = rule?.properties && typeof rule.properties === "object" ? rule.properties : {};

  // 1. CVSS numeric security-severity (GitHub Code Scanning, CodeQL, Trivy SARIF)
  const cvss =
    toFiniteScore(resProps["security-severity"]) ??
    toFiniteScore(ruleProps["security-severity"]);
  const cvssClass = classifyCvssScore(cvss);
  if (cvssClass) return cvssClass;

  // 2. Explicit severity properties (Semgrep, Snyk, Bandit, custom SARIF)
  const explicitCandidates = [
    resProps.severity,
    resProps["problem.severity"],
    resProps.problem?.severity,
    ruleProps.severity,
    ruleProps["problem.severity"],
    ruleProps.problem?.severity
  ];
  for (const candidate of explicitCandidates) {
    const sev = normalizeSeverityText(candidate);
    if (sev) return sev;
  }

  // 3. Standard SARIF level fallback
  const level = String(result?.level || rule?.defaultConfiguration?.level || "")
    .trim()
    .toLowerCase();
  if (level === "error") return "high";
  return "other";
}

function isLikelySarif(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  if (!Array.isArray(payload.runs)) return false;
  if (typeof payload.$schema === "string" && payload.$schema.toLowerCase().includes("sarif")) return true;
  if (typeof payload.version === "string" && payload.version.startsWith("2.")) return true;
  if (payload.runs.length > 0 && payload.runs[0]?.tool?.driver) return true;
  return false;
}

/**
 * Parse SARIF 2.1.0 document into { security_critical, security_high }.
 * @param {unknown} payload
 * @param {{ explicit?: boolean }} [opts]
 */
function mapSarifPayload(payload, { explicit = false } = {}) {
  const doc =
    payload && typeof payload === "object" && !Array.isArray(payload) && payload.sarif && typeof payload.sarif === "object"
      ? payload.sarif
      : payload;
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || !Array.isArray(doc.runs)) {
    return null;
  }
  if (!explicit && !isLikelySarif(doc)) return null;

  if (doc.runs.length === 0) {
    return {
      signals: {},
      invalid: true,
      error: "incomplete_scan",
      reason: "SARIF report contains zero runs; refusing to treat empty scan as clean evidence.",
      meta: {
        format: "sarif",
        tool_names: [],
        failed_runs: 0,
        total_results: 0,
        active_results: 0,
        suppressed_results: 0
      }
    };
  }

  let critical = 0;
  let high = 0;
  let totalResults = 0;
  let activeResults = 0;
  let suppressedResults = 0;
  let failedRuns = 0;
  const toolNames = new Set();
  const revisionIds = new Set();
  let evaluatedAt = null;

  for (const run of doc.runs) {
    if (!run || typeof run !== "object") continue;
    const toolName = String(run?.tool?.driver?.name || "").trim();
    if (toolName) toolNames.add(toolName);

    const vcpList = Array.isArray(run.versionControlProvenance) ? run.versionControlProvenance : [];
    for (const vcp of vcpList) {
      const rev = typeof vcp?.revisionId === "string" ? vcp.revisionId.trim() : "";
      if (rev) revisionIds.add(rev);
    }

    const invocations = Array.isArray(run.invocations) ? run.invocations : [];
    for (const inv of invocations) {
      if (!inv || typeof inv !== "object") continue;
      if (inv.executionSuccessful === false) {
        failedRuns += 1;
      }
      const ts =
        (typeof inv.endTimeUtc === "string" && inv.endTimeUtc.trim()) ||
        (typeof inv.startTimeUtc === "string" && inv.startTimeUtc.trim()) ||
        null;
      if (ts && !evaluatedAt) evaluatedAt = ts;
    }

    const { byId, byIndex } = buildSarifRuleLookup(run);
    const results = Array.isArray(run.results) ? run.results : [];
    for (const result of results) {
      if (!result || typeof result !== "object") continue;
      totalResults += 1;

      if (Array.isArray(result.suppressions) && result.suppressions.length > 0) {
        suppressedResults += 1;
        continue;
      }
      if (typeof result.kind === "string" && result.kind.trim().toLowerCase() !== "fail") {
        continue;
      }

      activeResults += 1;
      const rule =
        (typeof result.ruleId === "string" && byId.get(result.ruleId)) ||
        (Number.isInteger(result.ruleIndex) && byIndex[result.ruleIndex]) ||
        null;

      const bucket = classifySarifResultSeverity(result, rule);
      if (bucket === "critical") critical += 1;
      else if (bucket === "high") high += 1;
    }
  }

  if (failedRuns > 0) {
    return {
      signals: {},
      invalid: true,
      error: "incomplete_scan",
      reason: "SARIF scan reported executionSuccessful=false; refusing to treat incomplete scan as clean evidence.",
      meta: {
        format: "sarif",
        tool_names: [...toolNames],
        failed_runs: failedRuns,
        total_results: totalResults,
        active_results: activeResults,
        suppressed_results: suppressedResults,
        ...(revisionIds.size ? { revision_ids: [...revisionIds] } : {}),
        ...(evaluatedAt ? { evaluated_at: evaluatedAt } : {})
      }
    };
  }

  return {
    signals: {
      security_critical: critical,
      security_high: high
    },
    meta: {
      format: "sarif",
      tool_names: [...toolNames],
      total_results: totalResults,
      active_results: activeResults,
      suppressed_results: suppressedResults,
      ...(revisionIds.size ? { revision_ids: [...revisionIds] } : {}),
      ...(evaluatedAt ? { evaluated_at: evaluatedAt } : {})
    }
  };
}

function isOsvVulnerabilityCritical(vuln) {
  if (!vuln || typeof vuln !== "object") return false;
  const dbSev = String(vuln?.database_specific?.severity || "").trim().toUpperCase();
  if (dbSev === "CRITICAL") return true;
  if (Array.isArray(vuln.severity)) {
    for (const s of vuln.severity) {
      const score = toFiniteScore(s?.score);
      if (score != null && score >= 9.0) return true;
      if (typeof s?.score === "string" && s.score.toUpperCase() === "CRITICAL") return true;
    }
  }
  return false;
}

/**
 * Parse dependency audit output (npm/pnpm audit, Snyk, Trivy, OSV-Scanner) into { dependency_critical }.
 * @param {unknown} payload
 * @param {{ explicit?: boolean }} [opts]
 */
function mapDependencyAuditPayload(payload, { explicit = false } = {}) {
  const doc =
    payload &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    payload.dependency_audit &&
    typeof payload.dependency_audit === "object"
      ? payload.dependency_audit
      : payload;
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;

  // 1. npm audit v7+ / pnpm audit: metadata.vulnerabilities.critical
  const metaVulns = doc?.metadata?.vulnerabilities;
  if (metaVulns && typeof metaVulns === "object" && !Array.isArray(metaVulns)) {
    const crit = toNonNegativeInt(metaVulns.critical);
    if (crit != null) {
      return {
        signals: { dependency_critical: crit },
        meta: { format: "npm_audit" }
      };
    }
  }

  // 2. Trivy JSON: Results[].Vulnerabilities[]
  if (Array.isArray(doc.Results)) {
    const looksLikeTrivy =
      explicit ||
      doc.SchemaVersion != null ||
      doc.ArtifactName != null ||
      doc.Results.some((r) => Array.isArray(r?.Vulnerabilities) || typeof r?.Target === "string");
    if (looksLikeTrivy) {
      let critical = 0;
      let total = 0;
      for (const target of doc.Results) {
        const vulns = Array.isArray(target?.Vulnerabilities) ? target.Vulnerabilities : [];
        for (const v of vulns) {
          total += 1;
          if (String(v?.Severity || "").trim().toLowerCase() === "critical") {
            critical += 1;
          }
        }
      }
      return {
        signals: { dependency_critical: critical },
        meta: { format: "trivy", total_vulnerabilities: total }
      };
    }
  }

  // 3. OSV-Scanner JSON: results[].packages[].vulnerabilities[]
  if (
    Array.isArray(doc.results) &&
    doc.results.some((r) => Array.isArray(r?.packages))
  ) {
    let critical = 0;
    let total = 0;
    for (const r of doc.results) {
      const pkgs = Array.isArray(r?.packages) ? r.packages : [];
      for (const pkg of pkgs) {
        const vulns = Array.isArray(pkg?.vulnerabilities) ? pkg.vulnerabilities : [];
        for (const v of vulns) {
          total += 1;
          if (isOsvVulnerabilityCritical(v)) critical += 1;
        }
      }
    }
    return {
      signals: { dependency_critical: critical },
      meta: { format: "osv", total_vulnerabilities: total }
    };
  }

  // 4. Snyk JSON: vulnerabilities[] array
  if (Array.isArray(doc.vulnerabilities)) {
    const seen = new Set();
    let critical = 0;
    for (const v of doc.vulnerabilities) {
      if (!v || typeof v !== "object") continue;
      if (String(v.severity || "").trim().toLowerCase() !== "critical") continue;
      if (v.id) {
        const dedupeKey = `${v.id}::${v.packageName || v.moduleName || ""}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
      }
      critical += 1;
    }
    return {
      signals: { dependency_critical: critical },
      meta: { format: "snyk", total_vulnerabilities: doc.vulnerabilities.length }
    };
  }

  // 5. npm audit v7+ vulnerabilities object map (when metadata omitted)
  if (doc.vulnerabilities && typeof doc.vulnerabilities === "object" && !Array.isArray(doc.vulnerabilities)) {
    const directCrit = toNonNegativeInt(doc.vulnerabilities.critical);
    if (directCrit != null) {
      return {
        signals: { dependency_critical: directCrit },
        meta: { format: "dependency_audit_summary" }
      };
    }
    const entries = Object.values(doc.vulnerabilities);
    const hasAdvisoryEntries =
      entries.length === 0
        ? explicit
        : entries.some((entry) => entry && typeof entry === "object" && typeof entry.severity === "string");
    if (hasAdvisoryEntries) {
      let critical = 0;
      for (const entry of entries) {
        if (entry && typeof entry === "object" && String(entry.severity || "").trim().toLowerCase() === "critical") {
          critical += 1;
        }
      }
      return {
        signals: { dependency_critical: critical },
        meta: { format: "npm_audit_map" }
      };
    }
  }

  // 6. Explicit provider generic summary counts
  if (explicit) {
    const scalar =
      toNonNegativeInt(doc?.summary?.critical) ??
      toNonNegativeInt(doc?.critical_count) ??
      toNonNegativeInt(doc?.critical);
    if (scalar != null) {
      return {
        signals: { dependency_critical: scalar },
        meta: { format: "dependency_audit_summary" }
      };
    }
  }

  return null;
}

const BREAKING_LEVELS = new Set(["ERR", "ERROR", "BREAKING", "CRITICAL"]);

function countBreakingEntries(items) {
  let count = 0;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const rawLevel = item?.criticality?.level ?? item?.level ?? item?.severity;
    if (rawLevel == null || String(rawLevel).trim() === "") {
      // Tools like `buf breaking` only emit breaking failures with no level field.
      count += 1;
      continue;
    }
    if (BREAKING_LEVELS.has(String(rawLevel).trim().toUpperCase())) {
      count += 1;
    }
  }
  return count;
}

/**
 * Parse API / schema breaking change reports (oasdiff, buf breaking, graphql-inspector, generic)
 * into { breaking_api_changes }.
 * @param {unknown} payload
 * @param {{ explicit?: boolean }} [opts]
 */
function mapApiContractDiffPayload(payload, { explicit = false } = {}) {
  const doc =
    payload &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    payload.api_diff &&
    typeof payload.api_diff === "object"
      ? payload.api_diff
      : payload;
  if (doc == null) return null;

  // 1. Raw JSON array (oasdiff --format json, buf breaking --error-format json)
  if (Array.isArray(doc)) {
    if (!explicit) return null;
    return {
      signals: { breaking_api_changes: countBreakingEntries(doc) },
      meta: { format: "api_diff_list", total_entries: doc.length }
    };
  }

  if (typeof doc !== "object") return null;

  // 2. Explicit breaking arrays
  for (const key of ["breaking", "breakingChanges", "breaking_changes"]) {
    if (Array.isArray(doc[key])) {
      return {
        signals: { breaking_api_changes: doc[key].length },
        meta: { format: "api_diff_breaking_list" }
      };
    }
  }

  // 3. graphql-inspector JSON: changes[].criticality.level === "BREAKING"
  if (Array.isArray(doc.changes)) {
    const looksLikeGraphqlInspector =
      explicit ||
      doc.changes.some((c) => c && typeof c === "object" && c.criticality && typeof c.criticality.level === "string");
    if (looksLikeGraphqlInspector) {
      let breaking = 0;
      for (const c of doc.changes) {
        const level = String(c?.criticality?.level || c?.level || "").trim().toUpperCase();
        if (level === "BREAKING" || level === "ERR" || level === "ERROR") {
          breaking += 1;
        }
      }
      return {
        signals: { breaking_api_changes: breaking },
        meta: { format: "graphql_inspector", total_changes: doc.changes.length }
      };
    }
  }

  // 4. Explicit provider wrapped results[] or scalar count
  if (explicit) {
    if (Array.isArray(doc.results)) {
      return {
        signals: { breaking_api_changes: countBreakingEntries(doc.results) },
        meta: { format: "api_diff_results", total_entries: doc.results.length }
      };
    }
    const scalar =
      toNonNegativeInt(doc.breaking_count) ??
      toNonNegativeInt(doc.breaking_changes) ??
      toNonNegativeInt(doc.breakingChanges) ??
      toNonNegativeInt(doc.breaking);
    if (scalar != null) {
      return {
        signals: { breaking_api_changes: scalar },
        meta: { format: "api_diff_summary" }
      };
    }
  }

  return null;
}

/**
 * Map a security or contract payload (explicit provider or auto-detected standard format)
 * into canonical Verdikt signals.
 * @param {string} provider
 * @param {unknown} payload
 * @returns {{ signals: Record<string, number>, meta: Record<string, unknown> } | null}
 */
function hasIncompleteScannerStatus(doc) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return false;
  if (doc.ok === false || doc.incomplete === true || doc.executionSuccessful === false) return true;
  if (typeof doc.error === "string" && doc.error.trim()) return true;
  if (doc.error && typeof doc.error === "object") return true;
  const st = typeof doc.status === "string" ? doc.status.trim().toLowerCase() : "";
  return st === "failed" || st === "error" || st === "incomplete" || st === "aborted" || st === "timeout";
}

function mapSecurityContractPayload(provider, payload) {
  const norm = normalizeProvider(provider);

  if (SARIF_PROVIDERS.has(norm)) {
    return mapSarifPayload(payload, { explicit: true });
  }
  if (DEPENDENCY_AUDIT_PROVIDERS.has(norm)) {
    const depDoc = payload?.dependency_audit && typeof payload.dependency_audit === "object" ? payload.dependency_audit : payload;
    if (hasIncompleteScannerStatus(depDoc)) {
      return {
        signals: {},
        invalid: true,
        error: "incomplete_scan",
        reason: "Dependency audit payload reported failed or incomplete execution; refusing to treat as clean evidence.",
        meta: { format: "dependency_audit" }
      };
    }
    return mapDependencyAuditPayload(payload, { explicit: true });
  }
  if (API_DIFF_PROVIDERS.has(norm)) {
    const apiDoc = payload?.api_diff && typeof payload.api_diff === "object" ? payload.api_diff : payload;
    if (hasIncompleteScannerStatus(apiDoc)) {
      return {
        signals: {},
        invalid: true,
        error: "incomplete_scan",
        reason: "API contract diff payload reported failed or incomplete execution; refusing to treat as clean evidence.",
        meta: { format: "api_diff" }
      };
    }
    return mapApiContractDiffPayload(payload, { explicit: true });
  }

  // Auto-detect well-known structured formats inside generic/ci payloads
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const mergedSignals = {};
    const formats = [];
    const revisionIds = new Set();
    let suppressedResults = 0;
    let evaluatedAt = null;

    const sarifSource = payload.sarif && typeof payload.sarif === "object" ? payload.sarif : payload;
    const sarif = mapSarifPayload(sarifSource, { explicit: Boolean(payload.sarif) });
    if (sarif?.invalid) return sarif;
    if (sarif) {
      Object.assign(mergedSignals, sarif.signals);
      formats.push(sarif.meta.format);
      if (sarif.meta.suppressed_results > 0) suppressedResults += sarif.meta.suppressed_results;
      for (const r of sarif.meta.revision_ids || []) revisionIds.add(r);
      if (sarif.meta.evaluated_at && !evaluatedAt) evaluatedAt = sarif.meta.evaluated_at;
    }

    const depSource =
      payload.dependency_audit && typeof payload.dependency_audit === "object"
        ? payload.dependency_audit
        : payload;
    if (payload.dependency_audit && hasIncompleteScannerStatus(depSource)) {
      return {
        signals: {},
        invalid: true,
        error: "incomplete_scan",
        reason: "Dependency audit payload reported failed or incomplete execution; refusing to treat as clean evidence.",
        meta: { format: "dependency_audit" }
      };
    }
    const dep = mapDependencyAuditPayload(depSource, { explicit: Boolean(payload.dependency_audit) });
    if (dep) {
      Object.assign(mergedSignals, dep.signals);
      formats.push(dep.meta.format);
    }

    const apiSource =
      payload.api_diff != null ? payload.api_diff : payload;
    if (payload.api_diff && hasIncompleteScannerStatus(apiSource)) {
      return {
        signals: {},
        invalid: true,
        error: "incomplete_scan",
        reason: "API contract diff payload reported failed or incomplete execution; refusing to treat as clean evidence.",
        meta: { format: "api_diff" }
      };
    }
    const api = mapApiContractDiffPayload(apiSource, { explicit: payload.api_diff != null });
    if (api) {
      Object.assign(mergedSignals, api.signals);
      formats.push(api.meta.format);
    }

    if (Object.keys(mergedSignals).length > 0) {
      return {
        signals: mergedSignals,
        meta: {
          format: formats.length === 1 ? formats[0] : "multi",
          formats,
          ...(suppressedResults > 0 ? { suppressed_results: suppressedResults } : {}),
          ...(revisionIds.size ? { revision_ids: [...revisionIds] } : {}),
          ...(evaluatedAt ? { evaluated_at: evaluatedAt } : {})
        }
      };
    }
  }

  return null;
}

module.exports = {
  SUPPORTED_SECURITY_PROVIDERS,
  mapSarifPayload,
  mapDependencyAuditPayload,
  mapApiContractDiffPayload,
  mapSecurityContractPayload
};

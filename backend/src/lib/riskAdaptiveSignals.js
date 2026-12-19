"use strict";

/**
 * riskAdaptiveSignals.js
 *
 * Pure, deterministic risk classification and dynamic required-signal elevation.
 * Zero DB access, zero ReDoS-prone regexes, and zero changes to frozen verdict math.
 *
 * Modes (workspace_policies.risk_adaptive_signals_mode):
 *   - "off"      (default): static workspace thresholds only.
 *   - "advisory" : classifies risk & reports recommended_signals without changing requirements.
 *   - "enforce"  : elevates matching ADOPTED signals to required_for_certification = true on the
 *                  release's effective thresholdMap (which is then frozen into certification_snapshots).
 */

const RISK_ADAPTIVE_MODES = Object.freeze(["off", "advisory", "enforce"]);
const RISK_LEVEL_RANK = Object.freeze({ low: 0, medium: 1, high: 2 });

const MAX_CHANGED_FILES = 500;
const MAX_PATH_LEN = 300;
const MAX_CUSTOM_RULES = 50;
const MAX_PATTERNS_PER_RULE = 30;
const MAX_SIGNALS_PER_RULE = 20;

const BUILTIN_RISK_RULES = Object.freeze([
  {
    id: "builtin_security",
    domain: "security",
    risk_level: "high",
    path_patterns: [
      "**/auth/**",
      "**/security/**",
      "**/crypto/**",
      "**/iam/**",
      "**/rbac/**",
      "**/oauth/**",
      "**/*jwt*",
      "**/migrations/**",
      "**/*.sql",
      "**/dockerfile*",
      ".github/workflows/**",
      "**/terraform/**",
      "**/*.tf",
      "**/k8s/**",
      "**/helm/**"
    ],
    labels: ["security", "auth", "vulnerability", "cve", "secrets", "infra"],
    release_types: ["safety_patch"],
    signal_ids: ["security_critical", "security_high"]
  },
  {
    id: "builtin_dependencies",
    domain: "dependencies",
    risk_level: "medium",
    path_patterns: [
      "**/package.json",
      "**/package-lock.json",
      "**/pnpm-lock.yaml",
      "**/yarn.lock",
      "**/requirements*.txt",
      "**/pyproject.toml",
      "**/poetry.lock",
      "**/go.mod",
      "**/go.sum",
      "**/cargo.toml",
      "**/cargo.lock",
      "**/gemfile.lock",
      "**/pom.xml",
      "**/build.gradle*"
    ],
    labels: ["dependencies", "deps", "supply-chain", "dependabot"],
    release_types: [],
    signal_ids: ["dependency_critical"]
  },
  {
    id: "builtin_api_contract",
    domain: "api_contract",
    risk_level: "medium",
    path_patterns: [
      "**/openapi.*",
      "**/swagger.*",
      "**/*.proto",
      "**/*.graphql",
      "**/schema.graphql",
      "**/routes/**",
      "**/controllers/**",
      "**/schemas/**"
    ],
    labels: ["api", "breaking", "breaking-change", "contract", "schema"],
    release_types: [],
    signal_ids: ["breaking_api_changes"]
  },
  {
    id: "builtin_ai_behavior",
    domain: "ai_behavior",
    risk_level: "medium",
    path_patterns: [
      "**/prompts/**",
      "**/*prompt*",
      "**/models/**",
      "**/llm/**",
      "**/agents/**",
      "**/evals/**",
      "**/rag/**",
      "**/embeddings/**"
    ],
    labels: ["ai", "prompt", "model", "llm", "safety", "eval"],
    release_types: ["prompt_change", "safety_patch"],
    signal_ids: ["safety", "hallucination", "accuracy"]
  }
]);

function normalizeRiskAdaptiveMode(value) {
  const s = String(value || "").trim().toLowerCase();
  return RISK_ADAPTIVE_MODES.includes(s) ? s : "off";
}

function normalizePath(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(\.\/|\/)+/, "")
    .slice(0, MAX_PATH_LEN);
  return cleaned || null;
}

function normalizeChangedFiles(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const out = [];
  for (const item of input) {
    if (out.length >= MAX_CHANGED_FILES) break;
    const raw = typeof item === "string" ? item : item && typeof item.filename === "string" ? item.filename : null;
    const p = normalizePath(raw);
    if (!p) continue;
    const key = p.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

function normalizeLabels(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const out = [];
  for (const item of input) {
    const raw = typeof item === "string" ? item : item && typeof item.name === "string" ? item.name : null;
    if (!raw) continue;
    const norm = raw.trim().toLowerCase().slice(0, 80);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function normalizeCustomRiskRules(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (let i = 0; i < input.length && out.length < MAX_CUSTOM_RULES; i++) {
    const r = input[i];
    if (!r || typeof r !== "object" || Array.isArray(r)) continue;
    const patterns = Array.isArray(r.path_patterns)
      ? r.path_patterns
          .map((p) => normalizePath(String(p || "")))
          .filter(Boolean)
          .slice(0, MAX_PATTERNS_PER_RULE)
      : [];
    const signalIds = Array.isArray(r.signal_ids)
      ? [...new Set(r.signal_ids.map((s) => String(s || "").trim()).filter((s) => s.length > 0 && s.length <= 80))]
          .slice(0, MAX_SIGNALS_PER_RULE)
      : [];
    if (!patterns.length || !signalIds.length) continue;
    const level = ["low", "medium", "high"].includes(String(r.risk_level || "").toLowerCase())
      ? String(r.risk_level).toLowerCase()
      : "medium";
    const id = typeof r.id === "string" && r.id.trim() ? r.id.trim().slice(0, 64) : `custom_rule_${out.length + 1}`;
    const domain =
      typeof r.name === "string" && r.name.trim()
        ? r.name.trim().slice(0, 64)
        : typeof r.domain === "string" && r.domain.trim()
          ? r.domain.trim().slice(0, 64)
          : id;
    out.push({
      id,
      domain,
      risk_level: level,
      path_patterns: patterns,
      labels: normalizeLabels(r.labels),
      release_types: [],
      signal_ids: signalIds
    });
  }
  return out;
}

function parseWorkspaceRiskRules(policy) {
  if (!policy) return [];
  if (Array.isArray(policy.risk_rules)) return normalizeCustomRiskRules(policy.risk_rules);
  if (typeof policy.risk_rules_json === "string" && policy.risk_rules_json.trim()) {
    try {
      return normalizeCustomRiskRules(JSON.parse(policy.risk_rules_json));
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Safe linear-time glob matcher supporting '*' (within segment) and '**' (across segments).
 * Avoids regex backtracking / ReDoS entirely.
 */
function matchSegmentGlob(segment, pattern) {
  let s = 0;
  let p = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (s < segment.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === segment[s])) {
      s++;
      p++;
    } else if (p < pattern.length && pattern[p] === "*") {
      starIdx = p;
      matchIdx = s;
      p++;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      matchIdx++;
      s = matchIdx;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p++;
  return p === pattern.length;
}

function matchesPathPattern(filePath, rawPattern) {
  const pathStr = normalizePath(filePath)?.toLowerCase();
  const patStr = normalizePath(rawPattern)?.toLowerCase();
  if (!pathStr || !patStr) return false;

  const pathSegs = pathStr.split("/").filter(Boolean);
  const patSegs = patStr.split("/").filter(Boolean);

  // Iterative DP over segments: O(pathSegs.length * patSegs.length)
  const m = patSegs.length;
  const n = pathSegs.length;
  let prev = new Array(n + 1).fill(false);
  prev[0] = true;

  for (let i = 1; i <= m; i++) {
    const cur = new Array(n + 1).fill(false);
    const pat = patSegs[i - 1];
    if (pat === "**") {
      cur[0] = prev[0];
      for (let j = 1; j <= n; j++) {
        cur[j] = prev[j] || cur[j - 1];
      }
    } else {
      for (let j = 1; j <= n; j++) {
        if (prev[j - 1] && matchSegmentGlob(pathSegs[j - 1], pat)) {
          cur[j] = true;
        }
      }
    }
    prev = cur;
  }
  return prev[n];
}

/**
 * Compute deterministic risk profile for a release from its changed_files, labels, release_type,
 * and optional workspace custom rules.
 */
function buildReleaseRiskProfile({
  changedFiles = [],
  labels = [],
  releaseType = null,
  customRules = []
} = {}) {
  const files = normalizeChangedFiles(changedFiles);
  const normLabels = normalizeLabels(labels);
  const normType = typeof releaseType === "string" && releaseType.trim() ? releaseType.trim().toLowerCase() : null;
  const rules = [...BUILTIN_RISK_RULES, ...normalizeCustomRiskRules(customRules)];

  const matchedRules = [];
  const matchedDomains = [];
  const domainSet = new Set();
  const recommendedSet = new Set();
  let riskLevel = "low";

  for (const rule of rules) {
    const matchedFiles = [];
    for (const f of files) {
      if (rule.path_patterns.some((pat) => matchesPathPattern(f, pat))) {
        matchedFiles.push(f);
      }
    }
    const matchedLabels = normLabels.filter((lbl) => (rule.labels || []).includes(lbl));
    const matchedType = normType && (rule.release_types || []).includes(normType) ? normType : null;

    if (matchedFiles.length === 0 && matchedLabels.length === 0 && !matchedType) {
      continue;
    }

    matchedRules.push({
      id: rule.id,
      domain: rule.domain,
      risk_level: rule.risk_level,
      matched_files: matchedFiles.slice(0, 10),
      matched_labels: matchedLabels,
      matched_release_type: matchedType,
      recommended_signals: [...rule.signal_ids]
    });
    if (!domainSet.has(rule.domain)) {
      domainSet.add(rule.domain);
      matchedDomains.push(rule.domain);
    }
    for (const sid of rule.signal_ids) recommendedSet.add(sid);
    if ((RISK_LEVEL_RANK[rule.risk_level] ?? 0) > (RISK_LEVEL_RANK[riskLevel] ?? 0)) {
      riskLevel = rule.risk_level;
    }
  }

  return {
    risk_level: riskLevel,
    changed_files_count: files.length,
    changed_files: files,
    labels: normLabels,
    release_type: normType,
    matched_domains: matchedDomains,
    matched_rules: matchedRules,
    recommended_signals: [...recommendedSet]
  };
}

function parseReleaseRiskProfile(releaseRow) {
  if (!releaseRow) return null;
  const raw = releaseRow.risk_profile_json;
  if (!raw) return null;
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Apply workspace risk-adaptive policy to a base thresholdMap.
 * Never mutates the input thresholdMap and preserves exact `{ min, max, required_for_certification }`
 * shape on every entry so frozen snapshots and `computeEvidenceHash` remain 100% compatible.
 */
function applyRiskAdaptiveRequirements({
  thresholdMap = {},
  riskProfile = null,
  mode = "off",
  customRules = []
} = {}) {
  const normalizedMode = normalizeRiskAdaptiveMode(mode);
  const baseMap = thresholdMap && typeof thresholdMap === "object" ? thresholdMap : {};

  // Re-evaluate against current custom rules when changed_files / labels are stored on the profile
  const evaluatedProfile =
    riskProfile && typeof riskProfile === "object"
      ? buildReleaseRiskProfile({
          changedFiles: riskProfile.changed_files || [],
          labels: riskProfile.labels || [],
          releaseType: riskProfile.release_type || null,
          customRules
        })
      : null;

  if (!evaluatedProfile || normalizedMode === "off") {
    return {
      effectiveThresholdMap: baseMap,
      summary: {
        mode: normalizedMode,
        risk_level: evaluatedProfile?.risk_level || "low",
        changed_files_count: evaluatedProfile?.changed_files_count || 0,
        matched_domains: evaluatedProfile?.matched_domains || [],
        matched_rules: evaluatedProfile?.matched_rules || [],
        recommended_signals: evaluatedProfile?.recommended_signals || [],
        elevated_signals: [],
        already_required_signals: [],
        unadopted_recommended_signals: []
      }
    };
  }

  const effective = {};
  for (const [k, v] of Object.entries(baseMap)) {
    effective[k] = v && typeof v === "object" ? { ...v } : v;
  }

  const elevated = [];
  const alreadyRequired = [];
  const unadopted = [];

  for (const signalId of evaluatedProfile.recommended_signals) {
    const entry = effective[signalId];
    if (!entry) {
      unadopted.push(signalId);
      continue;
    }
    if (entry.required_for_certification) {
      alreadyRequired.push(signalId);
      continue;
    }
    if (normalizedMode === "enforce") {
      effective[signalId] = {
        min: entry.min ?? null,
        max: entry.max ?? null,
        required_for_certification: true
      };
      elevated.push(signalId);
    }
  }

  return {
    effectiveThresholdMap: normalizedMode === "enforce" ? effective : baseMap,
    summary: {
      mode: normalizedMode,
      risk_level: evaluatedProfile.risk_level,
      changed_files_count: evaluatedProfile.changed_files_count,
      matched_domains: evaluatedProfile.matched_domains,
      matched_rules: evaluatedProfile.matched_rules,
      recommended_signals: evaluatedProfile.recommended_signals,
      elevated_signals: elevated,
      already_required_signals: alreadyRequired,
      unadopted_recommended_signals: unadopted
    }
  };
}

/**
 * Resolve effective threshold map for a release row given workspace policy.
 */
function resolveEffectiveThresholdMapForRelease(thresholdMap, releaseRow, policy) {
  const mode = normalizeRiskAdaptiveMode(policy?.risk_adaptive_signals_mode);
  const riskProfile = parseReleaseRiskProfile(releaseRow);
  const customRules = parseWorkspaceRiskRules(policy);
  return applyRiskAdaptiveRequirements({
    thresholdMap,
    riskProfile,
    mode,
    customRules
  });
}

module.exports = {
  RISK_ADAPTIVE_MODES,
  BUILTIN_RISK_RULES,
  normalizeRiskAdaptiveMode,
  normalizeChangedFiles,
  normalizeLabels,
  normalizeCustomRiskRules,
  parseWorkspaceRiskRules,
  matchesPathPattern,
  buildReleaseRiskProfile,
  parseReleaseRiskProfile,
  applyRiskAdaptiveRequirements,
  resolveEffectiveThresholdMapForRelease
};

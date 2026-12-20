#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const COMMENT_MARKER = '<!-- proofline-advisory-comment -->';
export const VALID_DECISIONS = new Set(['merge', 'blocked', 'needs-agent-review', 'needs-human']);

const DECISION_LABELS = {
  merge: '✅ `merge` (policy satisfied)',
  blocked: '⛔ `blocked`',
  'needs-agent-review': '🔎 `needs-agent-review`',
  'needs-human': '🧑‍⚖️ `needs-human`',
};

const shortSha = (sha) => (typeof sha === 'string' && sha.length > 12 ? sha.slice(0, 12) : sha || 'unavailable');

/** Validate parsed `proofline gate --json` output before publishing a PR comment. */
export function validateGateResult(gate, expectedTree) {
  if (!gate || typeof gate !== 'object') return { ok: false, reason: 'gate JSON is missing or not an object' };
  if (!VALID_DECISIONS.has(gate.decision)) return { ok: false, reason: `unrecognized gate decision: ${String(gate.decision)}` };
  if (typeof gate.tree !== 'string' || !gate.tree.trim()) return { ok: false, reason: 'gate JSON is missing assessed tree SHA' };
  if (!Array.isArray(gate.layers)) return { ok: false, reason: 'gate JSON is missing layers array' };
  if (expectedTree && gate.tree !== expectedTree) {
    return { ok: false, reason: `assessed tree ${shortSha(gate.tree)} does not match checked-out PR tree ${shortSha(expectedTree)}` };
  }
  return { ok: true };
}

/** Collect flat check summaries grouped by outcome across tree & merged scopes. */
export function summarizeChecks(layers) {
  const passed = [];
  const failed = [];
  const pendingOrMissing = [];
  const notRelevant = [];
  const other = [];

  for (const lv of layers ?? []) {
    const scopePrefix = lv.scope === 'merged' ? 'merged ' : '';
    const checks = Array.isArray(lv.checks) ? lv.checks : [];
    if (!checks.length) {
      if (lv.status === 'unconfigured') other.push(`${scopePrefix}${lv.layer} (unconfigured)`);
      continue;
    }
    for (const chk of checks) {
      const label = `${scopePrefix}${lv.layer}/${chk.id}`;
      if (chk.verdict === 'pass') passed.push(label);
      else if (chk.verdict === 'fail') failed.push(chk.detail ? `${label} (${chk.detail})` : label);
      else if (chk.verdict === 'not-relevant') notRelevant.push(label);
      else if (chk.verdict === 'missing' || chk.verdict === 'unwired') pendingOrMissing.push(`${label} (${chk.verdict})`);
      else other.push(`${label} (${chk.verdict})`);
    }
  }
  return { passed, failed, pendingOrMissing, notRelevant, other };
}

/** Produce a concise single next-action explanation from blockers/pending items. */
export function deriveNextAction(gate) {
  const blockers = Array.isArray(gate.blockers) ? gate.blockers : [];
  const pending = Array.isArray(gate.pending) ? gate.pending : [];

  if (gate.decision === 'merge') {
    return 'No action required — configured verification checks for this risk tier passed (advisory).';
  }
  if (gate.decision === 'blocked') {
    const first = blockers[0];
    if (!first) return 'Inspect the failed or missing checks in the Actions run and re-run verification.';
    const firstLine = String(first.message ?? '').split('\n')[0];
    const extra = blockers.length > 1 ? ` (+${blockers.length - 1} more blocker${blockers.length - 1 === 1 ? '' : 's'} in run summary)` : '';
    return `${firstLine}${first.fix ? ` — next: \`${first.fix}\`` : ''}${extra}`;
  }
  if (gate.decision === 'needs-agent-review') {
    const first = pending.find((p) => p.code === 'agent-review' || p.code === 'lens-review') ?? pending[0];
    return first
      ? `${first.message}${first.fix ? ` — next: \`${first.fix}\`` : ''}`
      : 'Complete the required independent review lenses for this risk tier.';
  }
  if (gate.decision === 'needs-human') {
    const first = pending.find((p) => p.code === 'human-approval') ?? pending[0];
    return first
      ? `${first.message} — submit a GitHub PR approval from a reviewer with write access.`
      : 'Everything automatable passed; a human reviewer with write access needs to approve this PR commit.';
  }
  return 'Inspect the Proofline workflow run summary for details.';
}

const fmtList = (items, max = 8) => {
  if (!items.length) return '_none_';
  const shown = items.slice(0, max).map((s) => `\`${s}\``);
  return items.length > max ? `${shown.join(', ')}, _+${items.length - max} more_` : shown.join(', ');
};

/** Render the advisory PR comment markdown body. */
export function renderPrComment({ gate, headSha, runUrl, artifactUrl, eventName, runNumber, runAttempt }) {
  const counts = summarizeChecks(gate.layers);
  const meta = JSON.stringify({
    decision: gate.decision,
    tier: gate.tier ?? null,
    tree: gate.tree,
    headSha: headSha || null,
    runUrl: runUrl || null,
    runAttempt: runAttempt || null,
  });

  const links = [];
  if (runUrl) {
    const runLabel = runNumber ? `Actions run #${runNumber}${runAttempt && String(runAttempt) !== '1' ? ` (attempt ${runAttempt})` : ''}` : 'Actions run';
    links.push(`[${runLabel}](${runUrl})`);
  }
  if (artifactUrl) {
    links.push(`[proofline-evidence artifact](${artifactUrl})`);
  } else if (runUrl) {
    links.push(`[proofline-evidence artifact](${runUrl}#artifacts)`);
  }

  const lines = [
    COMMENT_MARKER,
    `<!-- proofline-meta:${meta} -->`,
    '### Proofline Verification (Advisory)',
    '',
    `| Field | Value |`,
    `| --- | --- |`,
    `| **Gate decision** | ${DECISION_LABELS[gate.decision] ?? `\`${gate.decision}\``} |`,
    `| **Risk tier** | \`${gate.tier ?? 'unknown'}\` |`,
    `| **Tree SHA assessed** | \`${gate.tree}\` |`,
    `| **PR head commit** | ${headSha ? `\`${headSha}\`` : '_unavailable_'} |`,
    ...(links.length ? [`| **Details** | ${links.join(' · ')} |`] : []),
    '',
    '**Verification summary**',
    `- **Passed (${counts.passed.length}):** ${fmtList(counts.passed)}`,
    `- **Failed (${counts.failed.length}):** ${fmtList(counts.failed)}`,
    ...(counts.pendingOrMissing.length ? [`- **Missing / unwired (${counts.pendingOrMissing.length}):** ${fmtList(counts.pendingOrMissing)}`] : []),
    `- **Not relevant (${counts.notRelevant.length}):** ${fmtList(counts.notRelevant)}`,
    '',
    `**Next action:** ${deriveNextAction(gate)}`,
    '',
    `<sub>Advisory only — non-blocking.${eventName ? ` Triggered by \`${eventName}\`.` : ''} Updates in place on new commits, reruns, and PR reviews.</sub>`,
  ];

  return lines.join('\n') + '\n';
}

function parseNextLink(linkHeader) {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(',')) {
    const match = part.match(/<([^>]+)>;\s*rel="next"/);
    if (match) return match[1];
  }
  return null;
}

async function ghFetch(url, token, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'proofline-advisory-comment',
      ...(init.headers ?? {}),
    },
  });
  return res;
}

/**
 * Create or update the single Proofline advisory PR comment.
 * Refuses to overwrite when the PR has moved past `headSha`, and handles 403 (fork PRs) cleanly.
 */
export async function upsertPrComment({
  apiBase = 'https://api.github.com',
  repo,
  prNumber,
  token,
  gate,
  expectedTree,
  headSha,
  runUrl,
  artifactUrl,
  eventName,
  runNumber,
  runAttempt,
  fetchImpl,
  log = console.log,
}) {
  const check = validateGateResult(gate, expectedTree);
  if (!check.ok) {
    log(`Skipping Proofline PR comment: ${check.reason}`);
    return { action: 'skipped-invalid', reason: check.reason };
  }
  if (!repo || !prNumber || !token) {
    log('Skipping Proofline PR comment: missing repository, PR number, or GitHub token.');
    return { action: 'skipped-missing-context' };
  }

  const doFetch = fetchImpl ?? ((url, init) => ghFetch(url, token, init));
  const base = apiBase.replace(/\/$/, '');

  // Guard against stale reruns or delayed review events: verify the PR head has not moved on.
  const prRes = await doFetch(`${base}/repos/${repo}/pulls/${prNumber}`, { method: 'GET' });
  if (prRes.status === 403) {
    log('Skipping Proofline PR comment: GitHub token lacks permission to read/comment on this PR (expected for external forks).');
    return { action: 'skipped-forbidden' };
  }
  if (!prRes.ok) {
    throw new Error(`Failed to fetch PR #${prNumber}: HTTP ${prRes.status}`);
  }
  const prData = await prRes.json();
  const liveHeadSha = prData?.head?.sha;
  if (headSha && liveHeadSha && liveHeadSha !== headSha) {
    log(`Skipping Proofline PR comment: assessed commit ${shortSha(headSha)} is stale (current PR head is ${shortSha(liveHeadSha)}).`);
    return { action: 'skipped-stale', liveHeadSha, assessedHeadSha: headSha };
  }

  const body = renderPrComment({
    gate,
    headSha: headSha || liveHeadSha,
    runUrl,
    artifactUrl,
    eventName,
    runNumber,
    runAttempt,
  });

  // Paginate PR comments to find an existing Proofline advisory comment (never create duplicates).
  let existing = null;
  let nextUrl = `${base}/repos/${repo}/issues/${prNumber}/comments?per_page=100`;
  while (nextUrl) {
    const listRes = await doFetch(nextUrl, { method: 'GET' });
    if (listRes.status === 403) {
      log('Skipping Proofline PR comment: GitHub token lacks permission to list PR comments.');
      return { action: 'skipped-forbidden' };
    }
    if (!listRes.ok) {
      throw new Error(`Failed to list PR #${prNumber} comments: HTTP ${listRes.status}`);
    }
    const comments = await listRes.json();
    for (const c of comments) {
      if (typeof c?.body === 'string' && c.body.includes(COMMENT_MARKER)) {
        existing = c;
        break;
      }
    }
    if (existing) break;
    nextUrl = parseNextLink(listRes.headers?.get?.('link') ?? null);
  }

  if (existing) {
    const patchRes = await doFetch(`${base}/repos/${repo}/issues/comments/${existing.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body }),
    });
    if (patchRes.status === 403) {
      log('Skipping Proofline PR comment update: GitHub token is read-only (expected for external forks).');
      return { action: 'skipped-forbidden' };
    }
    if (!patchRes.ok) {
      throw new Error(`Failed to update PR comment ${existing.id}: HTTP ${patchRes.status}`);
    }
    const updated = await patchRes.json();
    log(`Updated Proofline advisory comment #${existing.id} on PR #${prNumber} (${gate.decision}, tree ${shortSha(gate.tree)}).`);
    return { action: 'updated', commentId: updated.id ?? existing.id, htmlUrl: updated.html_url };
  }

  const createRes = await doFetch(`${base}/repos/${repo}/issues/${prNumber}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body }),
  });
  if (createRes.status === 403) {
    log('Skipping Proofline PR comment creation: GitHub token is read-only (expected for external forks).');
    return { action: 'skipped-forbidden' };
  }
  if (!createRes.ok) {
    throw new Error(`Failed to create PR comment on PR #${prNumber}: HTTP ${createRes.status}`);
  }
  const created = await createRes.json();
  log(`Created Proofline advisory comment #${created.id} on PR #${prNumber} (${gate.decision}, tree ${shortSha(gate.tree)}).`);
  return { action: 'created', commentId: created.id, htmlUrl: created.html_url };
}

async function main() {
  const gatePath = process.env.PROOFLINE_GATE_JSON;
  if (!gatePath) {
    console.log('Skipping Proofline PR comment: PROOFLINE_GATE_JSON is not set.');
    return;
  }
  let gate;
  try {
    gate = JSON.parse(readFileSync(gatePath, 'utf8'));
  } catch (err) {
    console.log(`Skipping Proofline PR comment: could not parse ${gatePath} (${err.message}).`);
    return;
  }

  await upsertPrComment({
    apiBase: process.env.GITHUB_API_URL || 'https://api.github.com',
    repo: process.env.GITHUB_REPOSITORY,
    prNumber: process.env.PR_NUMBER,
    token: process.env.GH_TOKEN || process.env.GITHUB_TOKEN,
    gate,
    expectedTree: process.env.PROOFLINE_EXPECTED_TREE || undefined,
    headSha: process.env.PR_HEAD_SHA || undefined,
    runUrl: process.env.ACTIONS_RUN_URL || undefined,
    artifactUrl: process.env.ARTIFACT_URL || undefined,
    eventName: process.env.GITHUB_EVENT_NAME || undefined,
    runNumber: process.env.GITHUB_RUN_NUMBER || undefined,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT || undefined,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`Proofline advisory PR comment failed (non-blocking): ${err.message}`);
    process.exitCode = 0;
  });
}

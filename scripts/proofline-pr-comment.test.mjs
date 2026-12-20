import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMMENT_MARKER,
  deriveNextAction,
  renderPrComment,
  summarizeChecks,
  upsertPrComment,
  validateGateResult,
} from './proofline-pr-comment.mjs';

const sampleGate = (overrides = {}) => ({
  decision: 'needs-human',
  tier: 'critical',
  tree: 'e49d1d00681e1111222233334444555566667777',
  blockers: [],
  pending: [
    {
      code: 'human-approval',
      message: 'this change edits the rules changes are judged by (.github/workflows/proofline.yml); a human must decide',
      fix: 'review the evidence (proofline evidence), then: proofline approve --by <name>',
    },
  ],
  layers: [
    {
      layer: 'static',
      scope: 'tree',
      status: 'pass',
      checks: [
        { id: 'feature-map', verdict: 'pass', detail: 'pass' },
        { id: 'backend-lint', verdict: 'not-relevant', detail: 'nothing changed' },
      ],
    },
    {
      layer: 'focused',
      scope: 'tree',
      status: 'not-relevant',
      checks: [{ id: 'backend-tests', verdict: 'not-relevant', detail: 'nothing changed' }],
    },
    {
      layer: 'static',
      scope: 'merged',
      status: 'pass',
      checks: [{ id: 'feature-map', verdict: 'pass', detail: 'pass (cached)' }],
    },
  ],
  ...overrides,
});

const jsonResponse = (status, body, headers = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  async json() { return body; },
});

test('renderPrComment includes decision, passed/failed/not-relevant checks, tree SHA, head SHA, run & artifact links, and next action', () => {
  const gate = sampleGate({
    decision: 'blocked',
    tier: 'high',
    blockers: [{ code: 'check-failed', message: 'focused/backend-tests fail (exit 1)\nAssertionError', fix: 'fix the failure, then: proofline verify --only backend-tests' }],
    layers: [
      {
        layer: 'static',
        scope: 'tree',
        status: 'pass',
        checks: [{ id: 'backend-lint', verdict: 'pass', detail: 'pass' }],
      },
      {
        layer: 'focused',
        scope: 'tree',
        status: 'fail',
        checks: [
          { id: 'backend-tests', verdict: 'fail', detail: 'fail (exit 1)' },
          { id: 'frontend-tests', verdict: 'not-relevant', detail: 'nothing changed' },
        ],
      },
    ],
  });

  const md = renderPrComment({
    gate,
    headSha: '65ebc30de3553d47785590ef75270ef2b3459ea7',
    runUrl: 'https://github.com/useverdikt/Verdikt/actions/runs/50559112757',
    artifactUrl: 'https://github.com/useverdikt/Verdikt/actions/runs/50559112757/artifacts/17371465540',
    eventName: 'pull_request',
    runNumber: '42',
    runAttempt: '2',
  });

  assert.match(md, new RegExp(COMMENT_MARKER));
  assert.match(md, /`blocked`/);
  assert.match(md, /`e49d1d00681e1111222233334444555566667777`/);
  assert.match(md, /`65ebc30de3553d47785590ef75270ef2b3459ea7`/);
  assert.match(md, /Passed \(1\):.*`static\/backend-lint`/);
  assert.match(md, /Failed \(1\):.*`focused\/backend-tests \(fail \(exit 1\)\)`/);
  assert.match(md, /Not relevant \(1\):.*`focused\/frontend-tests`/);
  assert.match(md, /Actions run #42 \(attempt 2\)/);
  assert.match(md, /proofline-evidence artifact\]\(https:\/\/github\.com\/useverdikt\/Verdikt\/actions\/runs\/50559112757\/artifacts\/17371465540\)/);
  assert.match(md, /Next action:.*focused\/backend-tests fail \(exit 1\).*proofline verify --only backend-tests/);
  assert.match(md, /Advisory only — non-blocking/);
});

test('deriveNextAction handles all four gate decisions cleanly', () => {
  assert.match(deriveNextAction(sampleGate({ decision: 'merge', blockers: [], pending: [] })), /No action required/);
  assert.match(deriveNextAction(sampleGate({ decision: 'needs-human' })), /GitHub PR approval/);
  assert.match(
    deriveNextAction(sampleGate({ decision: 'needs-agent-review', pending: [{ code: 'agent-review', message: 'high tier needs 2 independent review(s)', fix: 'proofline review run' }] })),
    /proofline review run/,
  );
  assert.match(
    deriveNextAction(sampleGate({ decision: 'blocked', blockers: [{ code: 'intent-missing', message: 'missing intent', fix: 'proofline intent "..."' }] })),
    /missing intent/,
  );
});

test('upsertPrComment creates comment on first run and updates in place on subsequent runs without duplicating', async () => {
  const comments = [];
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ method: init.method, url });
    if (url.endsWith('/pulls/365') && init.method === 'GET') {
      return jsonResponse(200, { head: { sha: 'aaaa1111' } });
    }
    if (url.includes('/issues/365/comments') && init.method === 'GET') {
      return jsonResponse(200, comments);
    }
    if (url.endsWith('/issues/365/comments') && init.method === 'POST') {
      const payload = JSON.parse(init.body);
      const created = { id: 901, body: payload.body, html_url: 'https://github.com/useverdikt/Verdikt/pull/365#issuecomment-901' };
      comments.push(created);
      return jsonResponse(201, created);
    }
    if (url.endsWith('/issues/comments/901') && init.method === 'PATCH') {
      const payload = JSON.parse(init.body);
      comments[0].body = payload.body;
      return jsonResponse(200, comments[0]);
    }
    throw new Error(`Unexpected request: ${init.method} ${url}`);
  };

  // Run 1: needs-human -> creates comment
  const r1 = await upsertPrComment({
    repo: 'useverdikt/Verdikt',
    prNumber: '365',
    token: 'tok',
    gate: sampleGate({ decision: 'needs-human' }),
    expectedTree: 'e49d1d00681e1111222233334444555566667777',
    headSha: 'aaaa1111',
    runUrl: 'https://github.com/useverdikt/Verdikt/actions/runs/1',
    eventName: 'pull_request',
    fetchImpl,
    log: () => {},
  });
  assert.equal(r1.action, 'created');
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /`needs-human`/);

  // Run 2 (e.g. pull_request_review approves PR): merge -> updates same comment in place
  const r2 = await upsertPrComment({
    repo: 'useverdikt/Verdikt',
    prNumber: '365',
    token: 'tok',
    gate: sampleGate({ decision: 'merge', pending: [] }),
    expectedTree: 'e49d1d00681e1111222233334444555566667777',
    headSha: 'aaaa1111',
    runUrl: 'https://github.com/useverdikt/Verdikt/actions/runs/2',
    eventName: 'pull_request_review',
    fetchImpl,
    log: () => {},
  });
  assert.equal(r2.action, 'updated');
  assert.equal(r2.commentId, 901);
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /`merge`/);
  assert.match(comments[0].body, /Triggered by `pull_request_review`/);
});

test('upsertPrComment refuses to overwrite comment when assessed commit is stale (rerun of older commit)', async () => {
  const mutatingCalls = [];
  const fetchImpl = async (url, init = {}) => {
    if (init.method !== 'GET') mutatingCalls.push({ method: init.method, url });
    if (url.endsWith('/pulls/365')) return jsonResponse(200, { head: { sha: 'newer9999' } });
    throw new Error(`Unexpected request: ${init.method} ${url}`);
  };

  const res = await upsertPrComment({
    repo: 'useverdikt/Verdikt',
    prNumber: '365',
    token: 'tok',
    gate: sampleGate(),
    headSha: 'older1111',
    fetchImpl,
    log: () => {},
  });
  assert.equal(res.action, 'skipped-stale');
  assert.equal(mutatingCalls.length, 0);
});

test('validateGateResult rejects tree mismatch or malformed gate output, and 403 fork tokens fail open', async () => {
  assert.equal(validateGateResult(sampleGate(), 'different-tree-sha').ok, false);
  assert.equal(validateGateResult({ decision: 'bogus', tree: 'abc', layers: [] }).ok, false);

  const res = await upsertPrComment({
    repo: 'useverdikt/Verdikt',
    prNumber: '365',
    token: 'tok',
    gate: sampleGate(),
    headSha: 'aaaa1111',
    fetchImpl: async (url, init = {}) => {
      if (url.endsWith('/pulls/365')) return jsonResponse(200, { head: { sha: 'aaaa1111' } });
      if (url.includes('/issues/365/comments') && init.method === 'GET') return jsonResponse(200, []);
      if (init.method === 'POST') return jsonResponse(403, { message: 'Resource not accessible by integration' });
      throw new Error(`Unexpected ${init.method} ${url}`);
    },
    log: () => {},
  });
  assert.equal(res.action, 'skipped-forbidden');
});

test('summarizeChecks counts merged and tree scopes separately without dropping not-relevant checks', () => {
  const s = summarizeChecks(sampleGate().layers);
  assert.deepEqual(s.passed, ['static/feature-map', 'merged static/feature-map']);
  assert.deepEqual(s.notRelevant, ['static/backend-lint', 'focused/backend-tests']);
  assert.equal(s.failed.length, 0);
});

test('upsertPrComment finds existing comment across paginated comment pages', async () => {
  let patchedId = null;
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith('/pulls/365')) return jsonResponse(200, { head: { sha: 'aaaa1111' } });
    if (url.endsWith('/issues/365/comments?per_page=100')) {
      return jsonResponse(200, [{ id: 1, body: 'unrelated comment' }], {
        link: '<https://api.github.com/repos/useverdikt/Verdikt/issues/365/comments?page=2>; rel="next"',
      });
    }
    if (url.endsWith('/issues/365/comments?page=2')) {
      return jsonResponse(200, [{ id: 202, body: `${COMMENT_MARKER}\nold report` }]);
    }
    if (url.endsWith('/issues/comments/202') && init.method === 'PATCH') {
      patchedId = 202;
      return jsonResponse(200, { id: 202, html_url: 'https://github.com/useverdikt/Verdikt/pull/365#issuecomment-202' });
    }
    throw new Error(`Unexpected ${init.method} ${url}`);
  };

  const res = await upsertPrComment({
    repo: 'useverdikt/Verdikt',
    prNumber: '365',
    token: 'tok',
    gate: sampleGate(),
    headSha: 'aaaa1111',
    fetchImpl,
    log: () => {},
  });
  assert.equal(res.action, 'updated');
  assert.equal(patchedId, 202);
});

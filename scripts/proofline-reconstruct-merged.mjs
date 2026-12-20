#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const SHA_RE = /^[0-9a-f]{40}$/i;

export function isSha(value) {
  return typeof value === 'string' && SHA_RE.test(value);
}

function git(root, args, { allowExit = [0] } = {}) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.error) throw new Error(`git ${args.join(' ')} failed: ${r.error.message}`);
  const status = r.status ?? 1;
  if (!allowExit.includes(status)) {
    throw new Error(`git ${args.join(' ')} exited ${status}: ${(r.stderr || r.stdout || '').trim()}`);
  }
  return { status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

export function readMergedRecord(path) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  if (!raw || typeof raw !== 'object') throw new Error('merged.json is not an object');
  return raw;
}

/**
 * Reconstruct the merged tree using the same construction as `proofline verify --merged`:
 *   snapshot = git commit-tree <headTree> -p <headSha> -m 'proofline working tree snapshot'
 *   git merge-tree --write-tree --name-only -z <baseSha> <snapshot>
 */
export function reconstructMergedTree({ root, baseSha, headSha }) {
  if (!root) throw new Error('repository root is required');
  if (!isSha(baseSha)) throw new Error(`invalid base SHA: ${String(baseSha)}`);
  if (!isSha(headSha)) throw new Error(`invalid head SHA: ${String(headSha)}`);

  git(root, ['cat-file', '-e', `${baseSha}^{commit}`]);
  git(root, ['cat-file', '-e', `${headSha}^{commit}`]);

  const headTree = git(root, ['rev-parse', `${headSha}^{tree}`]).stdout.trim();
  const snapshot = git(root, [
    'commit-tree',
    headTree,
    '-p',
    headSha,
    '-m',
    'proofline working tree snapshot',
  ]).stdout.trim();

  const merged = git(root, ['merge-tree', '--write-tree', '--name-only', '-z', baseSha, snapshot], { allowExit: [0, 1] });
  const parts = merged.stdout.split('\0');
  const mergedTree = (parts[0] ?? '').trim();
  const conflicts = [];
  if (merged.status === 1) {
    for (let i = 1; i < parts.length && parts[i]; i++) conflicts.push(parts[i]);
  }
  if (!isSha(mergedTree)) {
    throw new Error(`merge-tree did not produce a tree SHA (status ${merged.status})`);
  }
  git(root, ['cat-file', '-e', `${mergedTree}^{tree}`]);
  return {
    baseSha,
    headSha,
    headTree,
    snapshot,
    mergedTree,
    clean: merged.status === 0,
    conflicts,
  };
}

export function confirmAgainstVerifyRecord({ reconstructed, recorded, expectedBaseSha, expectedHeadSha }) {
  if (!recorded || typeof recorded !== 'object') {
    return { ok: false, reason: 'verify job did not record merged.json' };
  }
  if (!isSha(expectedBaseSha) || !isSha(expectedHeadSha)) {
    return { ok: false, reason: 'verify job did not export exact base and head SHAs' };
  }
  if (recorded.baseTip !== expectedBaseSha) {
    return { ok: false, reason: `merged.json baseTip ${recorded.baseTip} does not match verify base SHA ${expectedBaseSha}` };
  }
  if (reconstructed.headSha !== expectedHeadSha) {
    return { ok: false, reason: `reconstructed head SHA ${reconstructed.headSha} does not match verify head SHA ${expectedHeadSha}` };
  }
  if (recorded.headTree && recorded.headTree !== reconstructed.headTree) {
    return { ok: false, reason: `merged.json headTree ${recorded.headTree} does not match reconstructed head tree ${reconstructed.headTree}` };
  }
  if (Boolean(recorded.clean) !== Boolean(reconstructed.clean)) {
    return { ok: false, reason: `merged.json clean=${recorded.clean} does not match reconstructed clean=${reconstructed.clean}` };
  }
  if (!isSha(recorded.mergedTree)) {
    return { ok: false, reason: 'merged.json is missing a merged tree SHA' };
  }
  if (reconstructed.mergedTree !== recorded.mergedTree) {
    return {
      ok: false,
      reason: `reconstructed merged tree ${reconstructed.mergedTree} does not match verify merged tree ${recorded.mergedTree}`,
    };
  }
  return { ok: true };
}

export function reconstructAndConfirm({ root, recorded, expectedBaseSha, expectedHeadSha }) {
  const reconstructed = reconstructMergedTree({
    root,
    baseSha: expectedBaseSha,
    headSha: expectedHeadSha,
  });
  const check = confirmAgainstVerifyRecord({
    reconstructed,
    recorded,
    expectedBaseSha,
    expectedHeadSha,
  });
  return { reconstructed, check };
}

async function main() {
  const root = process.env.PROOFLINE_REPO_ROOT || process.cwd();
  const recordedPath = process.env.PROOFLINE_MERGED_JSON;
  const expectedBaseSha = process.env.VERIFY_BASE_SHA;
  const expectedHeadSha = process.env.VERIFY_HEAD_SHA;

  if (!recordedPath) {
    console.log('Skipping merged-tree reconstruction: PROOFLINE_MERGED_JSON is not set.');
    process.exitCode = 1;
    return;
  }

  let recorded;
  try {
    recorded = readMergedRecord(recordedPath);
  } catch (err) {
    console.error(`Merged-tree reconstruction failed: could not read ${recordedPath} (${err.message}).`);
    process.exitCode = 1;
    return;
  }

  try {
    const { reconstructed, check } = reconstructAndConfirm({
      root,
      recorded,
      expectedBaseSha,
      expectedHeadSha,
    });
    if (!check.ok) {
      console.error(`Merged-tree reconstruction failed closed: ${check.reason}`);
      process.exitCode = 1;
      return;
    }
    console.log(
      `Reconstructed merged tree ${reconstructed.mergedTree} from verify base ${expectedBaseSha} + head ${expectedHeadSha} (clean=${reconstructed.clean}).`,
    );
  } catch (err) {
    console.error(`Merged-tree reconstruction failed closed: ${err.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  confirmAgainstVerifyRecord,
  reconstructAndConfirm,
  reconstructMergedTree,
} from './proofline-reconstruct-merged.mjs';

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'proofline-ci',
  GIT_AUTHOR_EMAIL: 'proofline-ci@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'proofline-ci',
  GIT_COMMITTER_EMAIL: 'proofline-ci@users.noreply.github.com',
};

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return (r.stdout || '').trim();
}

function write(cwd, rel, body) {
  const path = join(cwd, rel);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, body);
}

function initRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'pf-merged-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'proofline-ci']);
  git(dir, ['config', 'user.email', 'proofline-ci@users.noreply.github.com']);
  write(dir, 'README.md', 'base\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

test('reconstructs a merged tree that differs from the PR head after main advances', () => {
  const dir = initRepo();
  try {
    git(dir, ['checkout', '-b', 'pr']);
    write(dir, 'pr.txt', 'from pr\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'pr change']);
    const headSha = git(dir, ['rev-parse', 'HEAD']);
    const headTree = git(dir, ['rev-parse', 'HEAD^{tree}']);

    git(dir, ['checkout', 'main']);
    write(dir, 'main.txt', 'main advanced\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'main advanced']);
    const baseSha = git(dir, ['rev-parse', 'HEAD']);

    const reconstructed = reconstructMergedTree({ root: dir, baseSha, headSha });
    assert.equal(reconstructed.clean, true);
    assert.equal(reconstructed.headTree, headTree);
    assert.notEqual(reconstructed.mergedTree, headTree);

    const recorded = {
      headTree,
      baseTip: baseSha,
      mergedTree: reconstructed.mergedTree,
      clean: true,
    };
    const confirmed = reconstructAndConfirm({
      root: dir,
      recorded,
      expectedBaseSha: baseSha,
      expectedHeadSha: headSha,
    });
    assert.equal(confirmed.check.ok, true);
    assert.equal(confirmed.reconstructed.mergedTree, reconstructed.mergedTree);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fails closed when reconstructed merged tree does not match the verify record', () => {
  const dir = initRepo();
  try {
    git(dir, ['checkout', '-b', 'pr']);
    write(dir, 'pr.txt', 'from pr\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'pr change']);
    const headSha = git(dir, ['rev-parse', 'HEAD']);
    git(dir, ['checkout', 'main']);
    write(dir, 'main.txt', 'main advanced\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'main advanced']);
    const baseSha = git(dir, ['rev-parse', 'HEAD']);
    const reconstructed = reconstructMergedTree({ root: dir, baseSha, headSha });

    const check = confirmAgainstVerifyRecord({
      reconstructed,
      recorded: {
        headTree: reconstructed.headTree,
        baseTip: baseSha,
        mergedTree: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        clean: true,
      },
      expectedBaseSha: baseSha,
      expectedHeadSha: headSha,
    });
    assert.equal(check.ok, false);
    assert.match(check.reason, /does not match verify merged tree/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fails closed when asked to reconstruct against a moved base SHA that verify did not use', () => {
  const dir = initRepo();
  try {
    const originalBase = git(dir, ['rev-parse', 'HEAD']);
    git(dir, ['checkout', '-b', 'pr']);
    write(dir, 'pr.txt', 'from pr\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'pr change']);
    const headSha = git(dir, ['rev-parse', 'HEAD']);
    const headTree = git(dir, ['rev-parse', 'HEAD^{tree}']);

    const verifyMerge = reconstructMergedTree({ root: dir, baseSha: originalBase, headSha });

    git(dir, ['checkout', 'main']);
    write(dir, 'later.txt', 'main moved after verify\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'main moved after verify']);
    const movedBase = git(dir, ['rev-parse', 'HEAD']);

    const moved = reconstructAndConfirm({
      root: dir,
      recorded: {
        headTree,
        baseTip: originalBase,
        mergedTree: verifyMerge.mergedTree,
        clean: true,
      },
      expectedBaseSha: movedBase,
      expectedHeadSha: headSha,
    });
    assert.equal(moved.check.ok, false);
    assert.match(moved.check.reason, /does not match verify base SHA/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fails closed when the verify base or head object is missing', () => {
  const dir = initRepo();
  try {
    const headSha = git(dir, ['rev-parse', 'HEAD']);
    assert.throws(
      () => reconstructMergedTree({ root: dir, baseSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', headSha }),
      /git cat-file/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function withRepository(verify: (fixture: { local: string; author: string; remote: string }) => void) {
  const root = mkdtempSync(path.join(tmpdir(), 'atoms-deploy-'));
  const author = path.join(root, 'author');
  const remote = path.join(root, 'remote.git');
  const local = path.join(root, 'local');

  try {
    git(root, 'init', '--quiet', '--initial-branch=main', author);
    git(author, 'config', 'user.name', 'Deploy Test');
    git(author, 'config', 'user.email', 'deploy@example.invalid');
    git(author, 'config', 'commit.gpgsign', 'false');
    git(author, 'config', 'core.hooksPath', '/dev/null');
    mkdirSync(path.join(author, 'scripts'));
    copyFileSync(new URL('../scripts/check-deploy-branch.mjs', import.meta.url),
      path.join(author, 'scripts/check-deploy-branch.mjs'));
    writeFileSync(path.join(author, '.gitignore'), '.dev.vars\n');
    writeFileSync(path.join(author, 'source.txt'), 'initial\n');
    git(author, 'add', '.');
    git(author, 'commit', '--quiet', '-m', 'initial');
    git(root, 'init', '--quiet', '--bare', '--initial-branch=main', remote);
    git(remote, 'fetch', '--quiet', author, 'refs/heads/main:refs/heads/main');
    git(root, 'clone', '--quiet', remote, local);
    git(local, 'config', 'user.name', 'Deploy Test');
    git(local, 'config', 'user.email', 'deploy@example.invalid');
    git(local, 'config', 'commit.gpgsign', 'false');
    git(local, 'config', 'core.hooksPath', '/dev/null');

    verify({ local, author, remote });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function check(local: string, message?: RegExp) {
  const result = spawnSync(process.execPath, [path.join(local, 'scripts/check-deploy-branch.mjs')], {
    cwd: tmpdir(), encoding: 'utf8',
  });
  assert.equal(result.status, message ? 1 : 0, result.stderr);
  if (message) assert.match(result.stderr, message);
  return result.stderr;
}

test('deployment requires main and a clean worktree while allowing ignored local configuration', () => {
  withRepository(({ local }) => {
    check(local);
    writeFileSync(path.join(local, '.dev.vars'), 'fixture-only\n');
    check(local);

    const untracked = path.join(local, 'untracked.txt');
    writeFileSync(untracked, 'untracked\n');
    check(local, /干净的工作树/);
    rmSync(untracked);

    writeFileSync(path.join(local, 'source.txt'), 'changed\n');
    check(local, /干净的工作树/);
    git(local, 'add', 'source.txt');
    check(local, /干净的工作树/);
    git(local, 'restore', '--source=HEAD', '--staged', '--worktree', 'source.txt');

    git(local, 'switch', '--quiet', '-c', 'feature');
    check(local, /只能从 main 分支/);
    git(local, 'switch', '--quiet', '--detach', 'main');
    check(local, /只能从 main 分支/);
  });
});

test('deployment checks the live origin main ref and rejects unconfirmed remotes', () => {
  withRepository(({ local, author, remote }) => {
    const initialHead = git(local, 'rev-parse', 'HEAD');
    git(local, 'commit', '--quiet', '--allow-empty', '-m', 'local-only');
    check(local, /与远端 main 不一致/);
    git(local, 'reset', '--quiet', '--hard', initialHead);

    git(author, 'commit', '--quiet', '--allow-empty', '-m', 'remote-only');
    git(remote, 'fetch', '--quiet', author, 'refs/heads/main:refs/heads/main');
    assert.equal(git(local, 'rev-parse', 'origin/main'), initialHead);
    check(local, /与远端 main 不一致/);

    git(local, 'pull', '--quiet', '--ff-only', 'origin', 'main');
    check(local);
    git(local, 'remote', 'set-url', 'origin', path.join(remote, 'missing-opaque-path'));
    const stderr = check(local, /无法确认远端 main/);
    assert.doesNotMatch(stderr, /missing-opaque-path/);
  });
});

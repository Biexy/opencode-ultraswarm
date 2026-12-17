// Isolated temporary git repository fixture helper for worktree/merge-gate tests.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function gitSync(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  }).trim();
}

export function createTempGitRepo(initialFiles = { 'README.md': '# test\n', 'src/a.txt': 'a\n', 'src/b.txt': 'b\n' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultraswarm-git-'));
  gitSync(dir, ['init', '-b', 'main']);
  gitSync(dir, ['config', 'user.email', 'test@example.test']);
  gitSync(dir, ['config', 'user.name', 'Test User']);
  gitSync(dir, ['config', 'commit.gpgsign', 'false']);
  gitSync(dir, ['config', 'core.autocrlf', 'false']);
  gitSync(dir, ['config', 'core.symlinks', 'false']);
  for (const [rel, content] of Object.entries(initialFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  gitSync(dir, ['add', '-A']);
  gitSync(dir, ['commit', '-m', 'init']);
  const baseSha = gitSync(dir, ['rev-parse', 'HEAD']);
  return {
    dir,
    baseSha,
    git: (...args) => gitSync(dir, args),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    },
  };
}

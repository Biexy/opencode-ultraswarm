// Isolated temporary git repository fixture helper with golden-template fs.cpSync caching.
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  GIT_CONFIG_NOSYSTEM: '1',
};

const templateCache = new Map();
let exitHookRegistered = false;

function registerExitCleanup() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once('exit', () => {
    for (const entry of templateCache.values()) {
      try { fs.rmSync(entry.dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    templateCache.clear();
  });
}

export function gitSync(cwd, args) {
  return execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
    env: GIT_ENV,
  }).trim();
}

function getOrCreateTemplate(initialFiles) {
  const entries = Object.entries(initialFiles).sort(([a], [b]) => a.localeCompare(b));
  const hash = crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex').slice(0, 12);
  const cached = templateCache.get(hash);
  if (cached && fs.existsSync(cached.dir)) return cached;

  registerExitCleanup();
  const tplDir = path.join(os.tmpdir(), `usw-git-tpl-${process.pid}-${hash}`);
  fs.rmSync(tplDir, { recursive: true, force: true });
  fs.mkdirSync(tplDir, { recursive: true });
  gitSync(tplDir, ['init', '-b', 'main']);

  // Patch .git/config in a single write (0 git config spawns; avoid duplicate keys for --unset).
  const cfgPath = path.join(tplDir, '.git', 'config');
  const existing = fs.readFileSync(cfgPath, 'utf8')
    .replace(/^\s*(?:autocrlf|symlinks|fsmonitor)\s*=.*\r?\n/gm, '');
  const patched = `${existing.trimEnd()}\n[core]\n\tautocrlf = false\n\tsymlinks = false\n\tfsmonitor = false\n[gc]\n\tauto = 0\n[commit]\n\tgpgsign = false\n[user]\n\tname = Test User\n\temail = test@example.test\n`;
  fs.writeFileSync(cfgPath, patched, 'utf8');

  for (const [rel, content] of entries) {
    const full = path.join(tplDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  gitSync(tplDir, ['add', '-A']);
  gitSync(tplDir, ['commit', '-m', 'init']);
  const baseSha = gitSync(tplDir, ['rev-parse', 'HEAD']);
  const entry = { dir: tplDir, baseSha };
  templateCache.set(hash, entry);
  return entry;
}

export function createTempGitRepo(initialFiles = { 'README.md': '# test\n', 'src/a.txt': 'a\n', 'src/b.txt': 'b\n' }) {
  const tpl = getOrCreateTemplate(initialFiles);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultraswarm-git-'));
  fs.cpSync(tpl.dir, dir, { recursive: true });
  return {
    dir,
    baseSha: tpl.baseSha,
    git: (...args) => gitSync(dir, args),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    },
  };
}

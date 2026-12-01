// Shared helpers for the independent review tests.
import { tmp } from '../helpers.js';
import { spawn, spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { BIN, cleanEnv, makeRepo, write, git, linkLocalInstall, fakeBin, readJsonl, BASE_CART } from '../helpers.js';

export const AGENT = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'review-agent.mjs');

export function cli(args, cwd, env) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8' });
}

// Run a command in its own process group; on timeout kill the whole group.
export function runAsync(cmd, args, { cwd, env, timeoutMs = 30000, stdin = 'ignore' }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(cmd, args, { cwd, env, detached: true, stdio: [stdin, 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
    }, timeoutMs);
    child.on('close', (status) => {
      clearTimeout(timer);
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
      resolve({ status, stdout: out, stderr: err, timedOut, ms: Date.now() - started });
    });
  });
}

export function commitAsync(repo, env, args = ['-m', 'change'], opts = {}) {
  return runAsync('git', ['commit', ...args], { cwd: repo, env, ...opts });
}

export function commitSync(repo, env, args = ['-m', 'change']) {
  return spawnSync('git', ['commit', ...args], { cwd: repo, env, encoding: 'utf8', timeout: 60000 });
}

// A repo with popquiz installed (local node_modules link), base commit done.
export function project({ agent = true, provider, mode = 'soft', config } = {}) {
  const { env, bin } = cleanEnv();
  if (agent) fakeBin(bin, 'claude', AGENT);
  env.REVIEW_LOG = join(tmp('popquiz-review-'), 'agent-calls.jsonl');
  const repo = makeRepo(env);
  linkLocalInstall(repo);
  write(repo, 'src/cart.js', BASE_CART);
  git(repo, ['add', '-A'], env);
  git(repo, ['commit', '-q', '-m', 'base'], env);
  // Builder change (H2): init no longer auto-picks an LLM, so tests that
  // expect the fake claude to be used now opt in explicitly.
  const chosen = provider || (agent ? 'claude' : undefined);
  const r = cli(['init', '--mode', mode, ...(chosen ? ['--provider', chosen] : [])], repo, env);
  if (r.status !== 0) throw new Error(r.stderr);
  if (config) {
    const cur = JSON.parse(readFileSync(join(repo, '.popquiz.json'), 'utf8'));
    write(repo, '.popquiz.json', JSON.stringify({ ...cur, ...config }, null, 2));
  }
  git(repo, ['add', '.popquiz.json'], env);
  git(repo, ['commit', '-q', '--no-verify', '-m', 'popquiz config'], env);
  return {
    env,
    bin,
    repo,
    head: () => git(repo, ['rev-parse', 'HEAD'], env).trim(),
    log: () => readJsonl(join(repo, '.popquiz/log.jsonl')),
    calls: () => (existsSync(env.REVIEW_LOG) ? readJsonl(env.REVIEW_LOG) : []),
  };
}

export { BIN, cleanEnv, makeRepo, write, git, linkLocalInstall, fakeBin, readJsonl };

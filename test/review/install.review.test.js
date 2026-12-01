// Independent review: installing into hooks that are in odd states.
// Tests named "FINDING" are expected to fail until the builder fixes them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import {
  writeFileSync, readFileSync, chmodSync, existsSync, symlinkSync, lstatSync, readlinkSync,
  mkdtempSync, mkdirSync, statSync, appendFileSync, readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { init, uninstall, MARKER } from '../../src/install.js';
import { NEW_CART, BASE_CART } from '../helpers.js';
import { cli, cleanEnv, makeRepo, write, git, linkLocalInstall, fakeBin, AGENT, commitSync, readJsonl } from './rhelpers.js';

const ANSWERS = '["it returns the cart","merges qty","applyDiscount"]';

function repoWithChange(env) {
  const repo = makeRepo(env);
  linkLocalInstall(repo);
  write(repo, 'src/cart.js', BASE_CART);
  git(repo, ['add', '-A'], env);
  git(repo, ['commit', '-q', '-m', 'base'], env);
  write(repo, 'src/cart.js', NEW_CART);
  git(repo, ['add', 'src/cart.js'], env);
  return repo;
}

const hasPreCommit = spawnSync('sh', ['-c', 'command -v pre-commit']).status === 0;
const PRE_COMMIT_CFG = 'repos:\n- repo: local\n  hooks:\n  - id: ok\n    name: ok\n    entry: "true"\n    language: system\n';

function preCommitEnv() {
  const { env, bin } = cleanEnv();
  env.PATH = `${env.PATH}:/usr/local/bin`;
  return { env, bin };
}

test('review: non-executable existing hook is kept (mode too), not run, and restored on uninstall', () => {
  const { env } = cleanEnv();
  const repo = repoWithChange(env);
  const hook = join(repo, '.git/hooks/pre-commit');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n');
  chmodSync(hook, 0o644);
  assert.equal(cli(['init', '--provider', 'none'], repo, env).status, 0);
  // Builder change (H1): popquiz's chained name is now pre-commit.popquiz-prev.
  assert.equal(statSync(join(repo, '.git/hooks/pre-commit.popquiz-prev')).mode & 0o777, 0o644);
  const r = commitSync(repo, { ...env, POPQUIZ_ANSWERS: ANSWERS });
  assert.equal(r.status, 0, 'git never ran the non-executable hook, popquiz should not start running it: ' + r.stderr);
  uninstall({ cwd: repo, env });
  assert.equal(readFileSync(hook, 'utf8'), '#!/bin/sh\nexit 1\n');
  assert.equal(statSync(hook).mode & 0o777, 0o644);
});

test('review: a symlinked hook stays a symlink to the same target, still runs, and is restored', () => {
  const { env } = cleanEnv();
  const repo = repoWithChange(env);
  write(repo, 'scripts/hook.sh', '#!/bin/sh\necho shared-hook-ran >&2\n');
  chmodSync(join(repo, 'scripts/hook.sh'), 0o755);
  const hook = join(repo, '.git/hooks/pre-commit');
  symlinkSync('../../scripts/hook.sh', hook);
  assert.equal(cli(['init', '--provider', 'none'], repo, env).status, 0);
  // Builder change (H1): popquiz's chained name is now pre-commit.popquiz-prev.
  const legacy = join(repo, '.git/hooks/pre-commit.popquiz-prev');
  assert.ok(lstatSync(legacy).isSymbolicLink());
  assert.equal(readlinkSync(legacy), '../../scripts/hook.sh');
  assert.equal(readFileSync(join(repo, 'scripts/hook.sh'), 'utf8'), '#!/bin/sh\necho shared-hook-ran >&2\n', 'symlink target untouched');
  const r = commitSync(repo, { ...env, POPQUIZ_ANSWERS: ANSWERS });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /shared-hook-ran/);
  uninstall({ cwd: repo, env });
  assert.ok(lstatSync(hook).isSymbolicLink());
  assert.equal(readlinkSync(hook), '../../scripts/hook.sh');
});

test('review FINDING: a dangling symlinked hook is not written through to its target', () => {
  const { env } = cleanEnv();
  const repo = repoWithChange(env);
  mkdirSync(join(repo, 'scripts'));
  symlinkSync('../../scripts/missing.sh', join(repo, '.git/hooks/pre-commit'));
  try { init({ cwd: repo, env, provider: 'none' }); } catch { /* refusing is fine */ }
  assert.ok(!existsSync(join(repo, 'scripts/missing.sh')), 'popquiz created a file inside the work tree by writing through a dangling symlink');
});

test('review FINDING: pre-commit framework installed first, then popquiz init: commits must still work', { skip: !hasPreCommit && 'pre-commit not installed' }, () => {
  const { env } = preCommitEnv();
  const repo = repoWithChange(env);
  write(repo, '.pre-commit-config.yaml', PRE_COMMIT_CFG);
  assert.equal(spawnSync('pre-commit', ['install'], { cwd: repo, env, encoding: 'utf8' }).status, 0);
  git(repo, ['add', '.pre-commit-config.yaml'], env);
  assert.equal(cli(['init', '--provider', 'none'], repo, env).status, 0);
  const r = commitSync(repo, { ...env, POPQUIZ_ANSWERS: ANSWERS });
  // Observed: pre-commit's hook-impl looks for <hook-dir>/pre-commit.legacy, finds
  // ITSELF there (popquiz renamed it), and fails with "bug: pre-commit's script is
  // installed in migration mode". Every commit is blocked.
  assert.equal(r.status, 0, r.stderr);
});

test('review FINDING: `pre-commit install` after popquiz init must not make the hook call itself', { skip: !hasPreCommit && 'pre-commit not installed' }, () => {
  const { env } = preCommitEnv();
  const repo = repoWithChange(env);
  write(repo, '.pre-commit-config.yaml', PRE_COMMIT_CFG);
  assert.equal(cli(['init', '--provider', 'none'], repo, env).status, 0);
  assert.equal(spawnSync('pre-commit', ['install'], { cwd: repo, env, encoding: 'utf8' }).status, 0);
  // pre-commit moved popquiz's hook to pre-commit.legacy. That script runs
  // "$(dirname "$0")/pre-commit.legacy", i.e. itself, forever. Running it for
  // real forks an unbounded chain of sh processes (observed: 500+ in 1.5 s), so
  // this test checks statically instead of committing.
  const legacy = readFileSync(join(repo, '.git/hooks/pre-commit.legacy'), 'utf8');
  // A guard would compare the legacy path with "$0" inside a test, or set an env var.
  const guarded = /\[\s[^\]]*"\$0"[^\]]*\]/.test(legacy) || /POPQUIZ_[A-Z_]*(RUNNING|DEPTH)/.test(legacy);
  const selfCalling = legacy.includes(MARKER) && /legacy="\$\(dirname "\$0"\)\/pre-commit\.legacy"/.test(legacy) && !guarded;
  assert.ok(!selfCalling, 'popquiz hook now lives at pre-commit.legacy and runs itself with no guard');
});

test('review FINDING: core.hooksPath outside the repo (a shared hooks dir) is not silently taken over', () => {
  const { env } = cleanEnv();
  const shared = mkdtempSync(join(tmpdir(), 'popquiz-shared-hooks-'));
  writeFileSync(join(env.HOME, '.gitconfig'), `[core]\n\thooksPath = ${shared}\n`);
  const repo = repoWithChange(env);
  let threw = false;
  let r;
  try { r = init({ cwd: repo, env, provider: 'none' }); } catch { threw = true; }
  const warned = r && r.notes.some((n) => /outside|shared|every repo|global/i.test(n));
  assert.ok(threw || warned, `init wrote ${join(shared, 'pre-commit')} (used by every repo of this user) without a word`);
});

test('review FINDING: with a global hooksPath, another repo with no .popquiz.json sends its diff to an auto-detected provider', () => {
  const { env, bin } = cleanEnv();
  fakeBin(bin, 'claude', AGENT);
  env.REVIEW_LOG = join(mkdtempSync(join(tmpdir(), 'popquiz-review-')), 'calls.jsonl');
  const shared = mkdtempSync(join(tmpdir(), 'popquiz-shared-hooks-'));
  writeFileSync(join(env.HOME, '.gitconfig'), `[core]\n\thooksPath = ${shared}\n`);
  // Repo A: the user installs popquiz and chooses NO LLM.
  const a = repoWithChange(env);
  // Builder change (H3): a shared hooks dir now needs explicit consent.
  assert.notEqual(cli(['init', '--provider', 'none'], a, env).status, 0, 'refused without --shared-hooks');
  assert.equal(cli(['init', '--provider', 'none', '--shared-hooks'], a, env).status, 0);
  // Repo B: never opted in to anything.
  const b = repoWithChange(env);
  const r = commitSync(b, { ...env, POPQUIZ_ANSWERS: ANSWERS });
  assert.equal(r.status, 0, r.stderr);
  const calls = existsSync(env.REVIEW_LOG) ? readJsonl(env.REVIEW_LOG) : [];
  assert.equal(calls.length, 0, `repo B's staged diff was sent to claude ${calls.length} time(s) though nobody configured a provider for it`);
});

test('review FINDING: uninstall keeps lines the user added to the popquiz hook', () => {
  for (const hadLegacy of [false, true]) {
    const { env } = cleanEnv();
    const repo = repoWithChange(env);
    const hook = join(repo, '.git/hooks/pre-commit');
    if (hadLegacy) { writeFileSync(hook, '#!/bin/sh\necho original\n'); chmodSync(hook, 0o755); }
    init({ cwd: repo, env, provider: 'none' });
    appendFileSync(hook, 'npm run lint # user-added-line\n');
    uninstall({ cwd: repo, env });
    const hooksDir = join(repo, '.git/hooks');
    const kept = readdirSync(hooksDir).some((f) => readFileSync(join(hooksDir, f), 'utf8').includes('user-added-line'));
    assert.ok(kept, `uninstall (legacy=${hadLegacy}) silently threw away the line the user added to the hook`);
  }
});

test('review: init from a linked worktree installs into the shared hooks dir; a commit there is quizzed; uninstall from the worktree removes it', () => {
  const { env } = cleanEnv();
  const repo = repoWithChange(env);
  git(repo, ['commit', '-q', '--no-verify', '-m', 'cart v2'], env);
  const wt = join(mkdtempSync(join(tmpdir(), 'popquiz-wt-')), 'wt');
  git(repo, ['worktree', 'add', '-q', '-b', 'feature', wt], env);
  linkLocalInstall(wt);
  assert.equal(cli(['init', '--provider', 'none'], wt, env).status, 0);
  assert.ok(readFileSync(join(repo, '.git/hooks/pre-commit'), 'utf8').includes(MARKER));
  write(wt, 'src/cart.js', BASE_CART);
  git(wt, ['add', 'src/cart.js'], env);
  const r = commitSync(wt, { ...env, POPQUIZ_ANSWERS: ANSWERS });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /popquiz/);
  assert.equal(readJsonl(join(wt, '.popquiz/log.jsonl'))[0].result, 'pass');
  uninstall({ cwd: wt, env });
  assert.ok(!existsSync(join(repo, '.git/hooks/pre-commit')));
});

test('review FINDING: init with an existing .popquiz.json reports the provider that will actually be used', () => {
  const { env, bin } = cleanEnv();
  fakeBin(bin, 'claude', AGENT);
  const repo = repoWithChange(env);
  write(repo, '.popquiz.json', '{"mode":"soft","provider":"none"}\n');
  const r = cli(['init', '--mode', 'strict'], repo, env);
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stdout, /Claude Code CLI/, 'says claude will get the diff, but the config says provider none');
  assert.doesNotMatch(r.stdout, /Diffs under 10 changed lines/, 'hard-coded threshold');
});

test('review FINDING: husky hook that ends in `exit 0` gets a popquiz block that can never run, with no warning', () => {
  const { env } = cleanEnv();
  const repo = repoWithChange(env);
  write(repo, '.husky/pre-commit', 'npx lint-staged\nexit 0\n');
  const r = init({ cwd: repo, env, provider: 'none' });
  const warned = r.notes.some((n) => /exit/i.test(n));
  assert.ok(warned, 'block appended after `exit 0`; the quiz silently never runs');
});

test('review: lefthook.yml with CRLF line endings round-trips byte for byte through init + uninstall', () => {
  const { env } = cleanEnv();
  const repo = repoWithChange(env);
  const original = 'pre-push:\r\n  commands:\r\n    test:\r\n      run: npm test\r\n';
  write(repo, 'lefthook.yml', original);
  init({ cwd: repo, env, provider: 'none' });
  uninstall({ cwd: repo, env });
  assert.equal(readFileSync(join(repo, 'lefthook.yml'), 'utf8'), original);
});

test('review: hook dir path with spaces and unicode works end to end', () => {
  const { env } = cleanEnv();
  const parent = mkdtempSync(join(tmpdir(), 'popquiz dir é '));
  const repo = join(parent, 'my répo 🚀');
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main'], env);
  linkLocalInstall(repo);
  write(repo, 'src/cart.js', BASE_CART);
  git(repo, ['add', '-A'], env);
  git(repo, ['commit', '-q', '-m', 'base'], env);
  const hook = join(repo, '.git/hooks/pre-commit');
  writeFileSync(hook, '#!/bin/sh\necho legacy-ran >&2\n');
  chmodSync(hook, 0o755);
  assert.equal(cli(['init', '--provider', 'none', '--mode', 'strict'], repo, env).status, 0);
  write(repo, 'src/cart.js', NEW_CART);
  git(repo, ['add', 'src/cart.js'], env);
  const r = commitSync(repo, { ...env, POPQUIZ_ANSWERS: ANSWERS });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /legacy-ran/);
  assert.match(r.stderr, /PASS/);
});

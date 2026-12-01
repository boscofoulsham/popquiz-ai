import { tmp } from './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync, chmodSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { init, uninstall, MARKER, RUNNER } from '../src/install.js';
import { cleanEnv, makeRepo, write, git } from './helpers.js';

function setup() {
  const { env } = cleanEnv();
  const repo = makeRepo(env);
  return { env, repo };
}

test('plain git: writes an executable pre-commit hook and a config', () => {
  const { env, repo } = setup();
  const r = init({ cwd: repo, env });
  assert.equal(r.manager, 'git');
  const hook = join(repo, '.git/hooks/pre-commit');
  assert.ok(readFileSync(hook, 'utf8').includes(RUNNER));
  assert.ok(statSync(hook).mode & 0o100, 'hook is executable');
  const cfg = JSON.parse(readFileSync(join(repo, '.popquiz.json'), 'utf8'));
  assert.equal(cfg.mode, 'soft');
  assert.equal(cfg.provider, 'none', 'no CLI or key in a clean env');
  assert.equal(readFileSync(join(repo, '.popquiz/.gitignore'), 'utf8').trim().split('\n').pop(), '*');
});

test('the log dir ignores itself: git status shows only the config', () => {
  const { env, repo } = setup();
  init({ cwd: repo, env });
  const status = git(repo, ['status', '--porcelain', '--untracked-files=all'], env);
  assert.equal(status.trim(), '?? .popquiz.json');
});

test('dry run writes nothing', () => {
  const { env, repo } = setup();
  const r = init({ cwd: repo, env, dryRun: true });
  assert.ok(r.steps.length >= 2);
  assert.ok(!existsSync(join(repo, '.git/hooks/pre-commit')));
  assert.ok(!existsSync(join(repo, '.popquiz.json')));
  assert.ok(!existsSync(join(repo, '.popquiz')));
});

test('existing hook is kept byte-for-byte as pre-commit.popquiz-prev and still runs first', () => {
  const { env, repo } = setup();
  const original = '#!/bin/sh\necho "legacy ran" > legacy-ran.txt\nexit 0\n';
  const hook = join(repo, '.git/hooks/pre-commit');
  writeFileSync(hook, original);
  chmodSync(hook, 0o755);

  init({ cwd: repo, env });
  assert.equal(readFileSync(join(repo, '.git/hooks/pre-commit.popquiz-prev'), 'utf8'), original);

  // Run the installed hook (popquiz itself is not resolvable here, so stub it via PATH).
  const stubDir = join(repo, '.stub');
  mkdirSync(stubDir);
  writeFileSync(join(stubDir, 'popquiz-ai'), '#!/bin/sh\necho popquiz-ran > popquiz-ran.txt\n');
  chmodSync(join(stubDir, 'popquiz-ai'), 0o755);
  execFileSync(hook, [], { cwd: repo, env: { ...env, PATH: `${stubDir}:${env.PATH}` } });
  assert.ok(existsSync(join(repo, 'legacy-ran.txt')));
  assert.ok(existsSync(join(repo, 'popquiz-ran.txt')));
});

test('a failing legacy hook still blocks the commit', () => {
  const { env, repo } = setup();
  const hook = join(repo, '.git/hooks/pre-commit');
  writeFileSync(hook, '#!/bin/sh\nexit 3\n');
  chmodSync(hook, 0o755);
  init({ cwd: repo, env });
  assert.throws(() => execFileSync(hook, [], { cwd: repo, env, stdio: 'ignore' }), (e) => e.status === 3);
});

test('init twice is a no-op the second time', () => {
  const { env, repo } = setup();
  init({ cwd: repo, env });
  const before = readFileSync(join(repo, '.git/hooks/pre-commit'), 'utf8');
  const r = init({ cwd: repo, env });
  assert.equal(r.steps.length, 0);
  assert.equal(readFileSync(join(repo, '.git/hooks/pre-commit'), 'utf8'), before);
  assert.ok(!existsSync(join(repo, '.git/hooks/pre-commit.popquiz-prev')));
});

test('refuses when both pre-commit and pre-commit.popquiz-prev already exist', () => {
  const { env, repo } = setup();
  writeFileSync(join(repo, '.git/hooks/pre-commit'), '#!/bin/sh\n');
  writeFileSync(join(repo, '.git/hooks/pre-commit.popquiz-prev'), '#!/bin/sh\n');
  assert.throws(() => init({ cwd: repo, env }), /Not touching either/);
  assert.equal(readFileSync(join(repo, '.git/hooks/pre-commit'), 'utf8'), '#!/bin/sh\n');
});

test('respects core.hooksPath', () => {
  const { env, repo } = setup();
  git(repo, ['config', 'core.hooksPath', '.githooks'], env);
  init({ cwd: repo, env });
  assert.ok(existsSync(join(repo, '.githooks/pre-commit')));
  assert.ok(!existsSync(join(repo, '.git/hooks/pre-commit')));
});

test('an existing .popquiz.json is left alone unless a flag asks for a change; then only that key changes', () => {
  const { env, repo } = setup();
  write(repo, '.popquiz.json', '{"mode":"strict","minLines":4}\n');
  let r = init({ cwd: repo, env });
  assert.equal(readFileSync(join(repo, '.popquiz.json'), 'utf8'), '{"mode":"strict","minLines":4}\n');
  assert.equal(r.mode, 'strict');
  assert.equal(r.minLines, 4);
  assert.equal(r.provider, 'none');
  r = init({ cwd: repo, env, mode: 'soft' });
  assert.deepEqual(JSON.parse(readFileSync(join(repo, '.popquiz.json'), 'utf8')), { mode: 'soft', minLines: 4 });
  assert.ok(r.steps.some((x) => x.includes('mode: strict -> soft')));
});

test('without --provider, init never picks an LLM, even when one is installed', () => {
  const { env, bin } = cleanEnv({ ANTHROPIC_API_KEY: 'k' });
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\n');
  chmodSync(join(bin, 'claude'), 0o755);
  const repo = makeRepo(env);
  const r = init({ cwd: repo, env });
  assert.equal(JSON.parse(readFileSync(join(repo, '.popquiz.json'), 'utf8')).provider, 'none');
  assert.ok(r.notes.some((n) => n.includes('--provider claude')), 'tells you how to opt in');
});

test('uninstall restores the original hook exactly', () => {
  const { env, repo } = setup();
  const original = '#!/bin/sh\necho mine\n';
  writeFileSync(join(repo, '.git/hooks/pre-commit'), original);
  init({ cwd: repo, env });
  uninstall({ cwd: repo, env });
  assert.equal(readFileSync(join(repo, '.git/hooks/pre-commit'), 'utf8'), original);
  assert.ok(!existsSync(join(repo, '.git/hooks/pre-commit.popquiz-prev')));
  assert.ok(existsSync(join(repo, '.popquiz.json')), 'settings are kept');
});

test('uninstall leaves a hook that is not ours alone', () => {
  const { env, repo } = setup();
  writeFileSync(join(repo, '.git/hooks/pre-commit'), '#!/bin/sh\necho mine\n');
  const r = uninstall({ cwd: repo, env });
  assert.equal(r.steps.length, 0);
  assert.equal(readFileSync(join(repo, '.git/hooks/pre-commit'), 'utf8'), '#!/bin/sh\necho mine\n');
});

test('husky: appends to .husky/pre-commit after existing commands; uninstall restores it', () => {
  const { env, repo } = setup();
  const original = 'npm test\nnpx lint-staged\n';
  write(repo, '.husky/pre-commit', original);
  const r = init({ cwd: repo, env });
  assert.equal(r.manager, 'husky');
  const after = readFileSync(join(repo, '.husky/pre-commit'), 'utf8');
  assert.ok(after.startsWith(original));
  assert.ok(after.includes(RUNNER));
  assert.ok(!existsSync(join(repo, '.git/hooks/pre-commit')), 'does not also install a plain hook');
  uninstall({ cwd: repo, env });
  assert.equal(readFileSync(join(repo, '.husky/pre-commit'), 'utf8'), original);
});

test('husky: creates .husky/pre-commit when the folder exists but the hook does not', () => {
  const { env, repo } = setup();
  mkdirSync(join(repo, '.husky'));
  init({ cwd: repo, env });
  assert.ok(readFileSync(join(repo, '.husky/pre-commit'), 'utf8').includes(MARKER));
  uninstall({ cwd: repo, env });
  assert.ok(!existsSync(join(repo, '.husky/pre-commit')));
});

test('lefthook: appends an interactive pre-commit command when there is none', () => {
  const { env, repo } = setup();
  const original = 'pre-push:\n  commands:\n    test:\n      run: npm test\n';
  write(repo, 'lefthook.yml', original);
  const r = init({ cwd: repo, env });
  assert.equal(r.manager, 'lefthook');
  const after = readFileSync(join(repo, 'lefthook.yml'), 'utf8');
  assert.ok(after.startsWith(original));
  assert.match(after, /^pre-commit:\n {2}commands:\n {4}popquiz:\n {6}run: '.*'\n {6}interactive: true$/m);
  uninstall({ cwd: repo, env });
  assert.equal(readFileSync(join(repo, 'lefthook.yml'), 'utf8'), original);
});

test('lefthook: leaves an existing pre-commit section alone and prints the snippet', () => {
  const { env, repo } = setup();
  const original = 'pre-commit:\n  commands:\n    lint:\n      run: npm run lint\n';
  write(repo, 'lefthook.yml', original);
  const r = init({ cwd: repo, env });
  assert.equal(readFileSync(join(repo, 'lefthook.yml'), 'utf8'), original);
  assert.ok(r.notes.some((n) => n.includes('interactive: true')));
});

test('outside a git repo init fails cleanly', () => {
  const { env } = cleanEnv();
  const dir = tmp('popquiz-nogit-');
  assert.throws(() => init({ cwd: dir, env: { ...env, GIT_CEILING_DIRECTORIES: tmpdir() } }), /not inside a git repository/);
});

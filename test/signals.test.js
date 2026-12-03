// popquiz itself killed mid-quiz (round-5 review, R5-L2 and R5-L3/N12).
// The fake agent sends the signal to its parent (popquiz) while popquiz is
// waiting for questions, so this needs no terminal and runs everywhere.
// Strict mode: SIGTERM/SIGHUP are logged and block the commit (exit 3).
// Soft mode: logged, popquiz exits 128 + n, and the hook lets it through
// saying it was stopped by a signal (not "could not run").
// SIGKILL can't be caught or logged: the hook lets it through in both modes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import {
  BIN, FIXTURES, cleanEnv, fakeBin, makeRepo, write, git, linkLocalInstall, readJsonl, BASE_CART, NEW_CART,
} from './helpers.js';

function project(mode) {
  const { env, bin } = cleanEnv();
  fakeBin(bin, 'claude', join(FIXTURES, 'fake-agent.mjs'));
  const repo = makeRepo(env);
  linkLocalInstall(repo);
  write(repo, 'src/cart.js', BASE_CART);
  git(repo, ['add', '-A'], env);
  git(repo, ['commit', '-q', '-m', 'base'], env);
  const r = spawnSync(process.execPath, [BIN, 'init', '--provider', 'claude', '--mode', mode], { cwd: repo, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  write(repo, 'src/cart.js', NEW_CART);
  git(repo, ['add', 'src/cart.js'], env);
  return {
    env, repo,
    head: () => git(repo, ['rev-parse', 'HEAD'], env).trim(),
    log: () => readJsonl(join(repo, '.popquiz/log.jsonl')),
    staged: () => git(repo, ['diff', '--cached', '--name-only'], env),
  };
}

const ANSWERS = JSON.stringify(['returns the cart unchanged', 'merges quantities', 'applyDiscount']);
const run = (p, signal) => spawnSync(process.execPath, [BIN, 'run'], {
  cwd: p.repo, env: { ...p.env, FAKE_KILL_PARENT: signal, POPQUIZ_ANSWERS: ANSWERS }, encoding: 'utf8', timeout: 30000,
});
const commit = (p, signal) => spawnSync('git', ['commit', '-m', 'change'], {
  cwd: p.repo, env: { ...p.env, FAKE_KILL_PARENT: signal, POPQUIZ_ANSWERS: ANSWERS }, encoding: 'utf8', timeout: 30000,
});

for (const [signal, n] of [['SIGTERM', 15], ['SIGHUP', 1]]) {
  test(`${signal} to popquiz: exit ${128 + n} in soft mode, exit 3 (blocked) in strict mode, logged as killed either way`, () => {
    const soft = project('soft');
    const s = run(soft, signal);
    assert.equal(s.status, 128 + n, s.stderr);
    assert.doesNotMatch(s.stderr, /blocked/);
    assert.deepEqual(
      soft.log().map((e) => [e.result, e.reason, e.signal, e.blocked]),
      [['skipped', 'killed', signal, false]],
    );

    const strict = project('strict');
    const t = run(strict, signal);
    assert.equal(t.status, 3, t.stderr);
    assert.match(t.stderr, new RegExp(`popquiz: stopped by ${signal} mid-quiz; commit blocked \\(strict mode\\)`));
    assert.deepEqual(
      strict.log().map((e) => [e.result, e.reason, e.signal, e.blocked]),
      [['skipped', 'killed', signal, true]],
    );
  });
}

test('SIGTERM to popquiz during `git commit`: strict blocks with the change still staged; soft commits and says it was stopped by a signal', () => {
  const strict = project('strict');
  const before = strict.head();
  const t = commit(strict, 'SIGTERM');
  assert.equal(t.status, 1, t.stderr);
  assert.match(t.stderr, /stopped by SIGTERM mid-quiz; commit blocked \(strict mode\)\. Your changes are still staged/);
  assert.doesNotMatch(t.stderr, /could not run/);
  assert.equal(strict.head(), before, 'no commit was made');
  assert.match(strict.staged(), /src\/cart\.js/);
  assert.equal(strict.log()[0].reason, 'killed');

  const soft = project('soft');
  const b2 = soft.head();
  const s = commit(soft, 'SIGTERM');
  assert.equal(s.status, 0, s.stderr);
  assert.match(s.stderr, /popquiz: stopped by a signal \(exit 143\), commit allowed/);
  assert.doesNotMatch(s.stderr, /could not run/);
  assert.notEqual(soft.head(), b2, 'the commit was made');
  assert.equal(soft.log()[0].blocked, false);
});

test('SIGKILL to popquiz cannot be caught: the hook lets the commit through with a warning, even in strict mode (README Limits)', () => {
  const p = project('strict');
  const before = p.head();
  const r = commit(p, 'SIGKILL');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /popquiz: stopped by a signal \(exit 137\), commit allowed/);
  assert.notEqual(p.head(), before);
  assert.deepEqual(p.log(), [], 'nothing could be logged');
});

// End to end: a real temp repo, the real CLI installing the real hook, and
// real `git commit` runs. The only fake is the agent CLI (test/fixtures/fake-agent.mjs).
import { tmp } from './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { writeFileSync, chmodSync, readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  BIN, FIXTURES, cleanEnv, fakeBin, makeRepo, write, git, linkLocalInstall, readJsonl, BASE_CART, NEW_CART,
} from './helpers.js';

function cli(args, cwd, env) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8' });
}

function commit(repo, env, args = ['-m', 'change']) {
  return spawnSync('git', ['commit', ...args], { cwd: repo, env, encoding: 'utf8' });
}

function project({ agent = true, mode } = {}) {
  const { env, bin } = cleanEnv();
  if (agent) fakeBin(bin, 'claude', join(FIXTURES, 'fake-agent.mjs'));
  env.FAKE_LOG = join(tmp('popquiz-e2e-'), 'agent-calls.jsonl');
  const repo = makeRepo(env);
  linkLocalInstall(repo);
  write(repo, 'src/cart.js', BASE_CART);
  git(repo, ['add', '-A'], env);
  git(repo, ['commit', '-q', '-m', 'base'], env);
  const r = cli(['init', ...(agent ? ['--provider', 'claude'] : []), ...(mode ? ['--mode', mode] : [])], repo, env);
  assert.equal(r.status, 0, r.stderr);
  git(repo, ['add', '.popquiz.json'], env);
  git(repo, ['commit', '-q', '-m', 'add popquiz config', '--no-verify'], env);
  return { env, repo, head: () => git(repo, ['rev-parse', 'HEAD'], env).trim(), log: () => readJsonl(join(repo, '.popquiz/log.jsonl')), agentCalls: () => readJsonl(env.FAKE_LOG) };
}

test('e2e: init --provider claude, and a good set of answers commits', () => {
  const p = project();
  const init = JSON.parse(readFileSync(join(p.repo, '.popquiz.json'), 'utf8'));
  assert.equal(init.provider, 'claude');

  write(p.repo, 'src/cart.js', NEW_CART);
  git(p.repo, ['add', 'src/cart.js'], p.env);
  const before = p.head();
  const r = commit(p.repo, { ...p.env, POPQUIZ_ANSWERS: JSON.stringify(['returns the cart unchanged', 'quantities are merged', 'applyDiscount']) });
  assert.equal(r.status, 0, r.stderr);
  assert.notEqual(p.head(), before, 'commit was created');
  assert.match(r.stderr, /What does addItem return if item is null\?/);
  assert.match(r.stderr, /PASS 3\/3 {2}You got 3 of 3\./);

  const calls = p.agentCalls();
  assert.equal(calls.length, 2, 'one call to write questions, one to grade');
  assert.match(calls[0].prompt, /\+ {2}if \(item == null\) \{/, 'the staged diff was sent to the configured agent');
  assert.match(calls[1].prompt, /Developer's answer: quantities are merged/);

  const [e] = p.log();
  assert.equal(e.result, 'pass');
  assert.equal(e.provider, 'claude');
  assert.equal(e.linesChanged, 15);
});

test('e2e: strict mode blocks a commit with wrong answers; nothing is committed', () => {
  const p = project({ mode: 'strict' });
  write(p.repo, 'src/cart.js', NEW_CART);
  git(p.repo, ['add', 'src/cart.js'], p.env);
  const before = p.head();
  const r = commit(p.repo, { ...p.env, POPQUIZ_ANSWERS: JSON.stringify(['idk', '', 'no']) });
  assert.notEqual(r.status, 0);
  assert.equal(p.head(), before, 'no commit was created');
  assert.match(r.stderr, /FAIL 0\/3/);
  assert.match(r.stderr, /commit blocked \(strict mode\)/);
  assert.equal(p.log()[0].blocked, true);
  // the change is still staged, ready to retry
  assert.match(git(p.repo, ['diff', '--cached', '--name-only'], p.env), /src\/cart\.js/);
});

test('e2e: soft mode lets a failed quiz through and logs it', () => {
  const p = project();
  write(p.repo, 'src/cart.js', NEW_CART);
  git(p.repo, ['add', 'src/cart.js'], p.env);
  const r = commit(p.repo, { ...p.env, POPQUIZ_ANSWERS: '["idk","",""]' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /commit allowed \(soft mode\)/);
  assert.equal(p.log()[0].result, 'fail');
});

test('e2e: `git commit -a` is quizzed on what it is about to commit (temporary index)', () => {
  const p = project();
  write(p.repo, 'src/cart.js', NEW_CART); // not staged
  const r = commit(p.repo, { ...p.env, POPQUIZ_ANSWERS: '["the cart back","merged","applyDiscount"]' }, ['-a', '-m', 'all']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(p.log()[0].linesChanged, 15);
  assert.match(p.agentCalls()[0].prompt, /applyDiscount/);
});

test('e2e: no agent and no key: built-in questions, any non-empty answer passes', () => {
  const p = project({ agent: false, mode: 'strict' });
  assert.equal(JSON.parse(readFileSync(join(p.repo, '.popquiz.json'), 'utf8')).provider, 'none');
  write(p.repo, 'src/cart.js', NEW_CART);
  git(p.repo, ['add', 'src/cart.js'], p.env);
  const r = commit(p.repo, { ...p.env, POPQUIZ_ANSWERS: '["returns the cart","",  "calls applyDiscount"]' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /What happens in `addItem` if `item` is null or missing\?/);
  assert.match(r.stderr, /PASS 2\/3/);
  assert.equal(p.agentCalls().length, 0);
});

test('e2e: a broken agent CLI falls back to built-in questions instead of blocking', () => {
  const p = project({ mode: 'strict' });
  write(p.repo, 'src/cart.js', NEW_CART);
  git(p.repo, ['add', 'src/cart.js'], p.env);
  const r = commit(p.repo, { ...p.env, FAKE_FAIL: '1', POPQUIZ_ANSWERS: '["a","b","c"]' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /claude failed \(claude: Authentication error/);
  assert.match(r.stderr, /Using built-in questions/);
});

test('e2e: CI=true and non-interactive commits are skipped and logged', () => {
  const p = project({ mode: 'strict' });
  write(p.repo, 'src/cart.js', NEW_CART);
  git(p.repo, ['add', 'src/cart.js'], p.env);
  let r = commit(p.repo, { ...p.env, CI: 'true' });
  assert.equal(r.status, 0, r.stderr);
  git(p.repo, ['reset', '-q', '--soft', 'HEAD~1'], p.env);
  // No POPQUIZ_ANSWERS and no controlling terminal (setsid where available).
  const env = { ...p.env };
  r = spawnSync('git', ['commit', '-m', 'x'], { cwd: p.repo, env, encoding: 'utf8', detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(p.log().map((e) => e.reason), ['ci', 'no-tty']);
  assert.equal(p.agentCalls().length, 0, 'nothing is sent anywhere when the quiz is skipped');
});

test('e2e: an existing hook is chained, and still runs first', () => {
  const { env } = cleanEnv();
  const repo = makeRepo(env);
  linkLocalInstall(repo);
  const hook = join(repo, '.git/hooks/pre-commit');
  writeFileSync(hook, '#!/bin/sh\necho "lint ok" >&2\n');
  chmodSync(hook, 0o755);
  assert.equal(cli(['init', '--provider', 'none'], repo, env).status, 0);
  write(repo, 'src/cart.js', NEW_CART);
  git(repo, ['add', 'src/cart.js'], env);
  const r = commit(repo, { ...env, POPQUIZ_ANSWERS: '["a","b","c"]' });
  assert.equal(r.status, 0, r.stderr);
  const lint = r.stderr.indexOf('lint ok');
  assert.ok(lint !== -1, 'legacy hook ran');
  assert.ok(lint < r.stderr.indexOf('popquiz'), 'legacy hook output comes first');
});

test('e2e: stats reads the log', () => {
  const p = project();
  write(p.repo, 'src/cart.js', NEW_CART);
  git(p.repo, ['add', 'src/cart.js'], p.env);
  commit(p.repo, { ...p.env, POPQUIZ_ANSWERS: '["the same cart","merges qty","applyDiscount"]' });
  write(p.repo, 'README.md', 'hi\n');
  git(p.repo, ['add', 'README.md'], p.env);
  commit(p.repo, p.env, ['-m', 'tiny']);
  const r = cli(['stats'], p.repo, p.env);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /quizzes: 1 {3}passed: 1/);
  assert.match(r.stdout, /not quizzed: 1 \(tiny-diff 1\)/);
  const j = JSON.parse(cli(['stats', '--json'], p.repo, p.env).stdout);
  assert.equal(j.passRate, 1);
});

test('e2e: uninstall removes the hook and commits go straight through', () => {
  const p = project({ mode: 'strict' });
  assert.equal(cli(['uninstall'], p.repo, p.env).status, 0);
  write(p.repo, 'src/cart.js', NEW_CART);
  git(p.repo, ['add', 'src/cart.js'], p.env);
  const r = commit(p.repo, { ...p.env, POPQUIZ_ANSWERS: '["","",""]' });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /popquiz/);
});

// The real thing: a pseudo-terminal, so the hook has to open /dev/tty itself
// because git gives hooks no stdin. Uses util-linux `script`.
const hasScript = process.platform === 'linux' && spawnSync('sh', ['-c', 'command -v script']).status === 0;
test('e2e: interactive answers typed into a real terminal', { skip: !hasScript && 'needs util-linux script' }, () => {
  const p = project();
  write(p.repo, 'src/cart.js', NEW_CART);
  git(p.repo, ['add', 'src/cart.js'], p.env);
  const before = p.head();
  // Type each answer once its question is on screen (not on a timer: on a
  // loaded machine the first answer could arrive before the first question).
  const screen = join(tmp('popquiz-e2e-'), 'screen');
  const typing = "w() { i=0; until grep -q \"$1\" \"$SCREEN\" 2>/dev/null || [ $i -ge 300 ]; do sleep 0.1; i=$((i+1)); done; sleep 0.3; }; "
    + "w 1/3; printf 'it returns the cart\\r'; w 2/3; printf 'merges quantities\\r'; w 3/3; printf 'applyDiscount\\r'";
  const out = execFileSync('sh', ['-c', `(${typing}) | script -qfec "git commit -m typed" /dev/null | tee "$SCREEN"`], { cwd: p.repo, env: { ...p.env, SCREEN: screen }, encoding: 'utf8', timeout: 60000 });
  assert.match(out, /PASS 3\/3/);
  assert.notEqual(p.head(), before);
  assert.equal(p.log()[0].questions[1].a, 'merges quantities');
});

test('e2e: if popquiz cannot run at all (no local install, no npx), the commit still goes through', () => {
  const { env } = cleanEnv(); // PATH has git and node, but no npx and no popquiz-ai
  for (const tool of ['npx', 'popquiz-ai']) {
    const found = spawnSync('sh', ['-c', `command -v ${tool}`], { env, encoding: 'utf8' });
    assert.notEqual(found.status, 0, `test setup: ${tool} must not be on PATH, found ${found.stdout.trim()}`);
  }
  const repo = makeRepo(env);
  assert.equal(cli(['init', '--mode', 'strict', '--provider', 'none'], repo, env).status, 0);
  write(repo, 'src/cart.js', NEW_CART);
  git(repo, ['add', 'src/cart.js'], env);
  const r = commit(repo, env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /popquiz: could not run \(exit 127\), commit allowed/);
});

test('e2e: the hook only blocks on exit 3 (strict) or 130 (Ctrl-C), not on npm-style exit 1', () => {
  for (const [code, blocked] of [[1, false], [3, true], [130, true]]) {
    const { env, bin } = cleanEnv();
    writeFileSync(join(bin, 'popquiz-ai'), `#!/bin/sh\nexit ${code}\n`);
    chmodSync(join(bin, 'popquiz-ai'), 0o755);
    const repo = makeRepo(env);
    assert.equal(cli(['init', '--provider', 'none'], repo, env).status, 0);
    write(repo, 'a.txt', 'a\n');
    git(repo, ['add', 'a.txt'], env);
    const r = commit(repo, env);
    assert.equal(r.status !== 0, blocked, `exit ${code}: ${r.stderr}`);
  }
});

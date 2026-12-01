// Tests for the fixes made after the independent review (test/review/).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { writeFileSync, chmodSync, readFileSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { run } from '../src/llm.js';
import { runHook, agentStatus, sanitize, llmGrade, EXIT_BLOCKED } from '../src/quiz.js';
import { buildPromptDiff, parseDiff, filterFiles, DEFAULT_IGNORE, isIgnored } from '../src/diff.js';
import { init, uninstall, gitHookScript, PREV } from '../src/install.js';
import { cleanEnv, makeRepo, write, git, repoWithStagedChange, readJsonl, scripted, sink, BIN, linkLocalInstall, NEW_CART, fakeBin, FIXTURES } from './helpers.js';

test('H5: a CLI that ignores SIGTERM is SIGKILLed; the call returns soon after the timeout', async () => {
  const { env, bin } = cleanEnv();
  writeFileSync(join(bin, 'stubborn'), `#!/bin/sh\nexec "${process.execPath}" -e "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"\n`);
  chmodSync(join(bin, 'stubborn'), 0o755);
  const t = Date.now();
  await assert.rejects(run(join(bin, 'stubborn'), [], '', { timeoutMs: 300, env, killGraceMs: 200 }), /timed out/);
  assert.ok(Date.now() - t < 2000);
});

test('H5: a wrapper whose grandchild keeps stdout open does not keep us waiting', async () => {
  const { env, bin } = cleanEnv();
  writeFileSync(join(bin, 'shim'), '#!/bin/sh\nsleep 30\n');
  chmodSync(join(bin, 'shim'), 0o755);
  const t = Date.now();
  await assert.rejects(run(join(bin, 'shim'), [], '', { timeoutMs: 300, env, killGraceMs: 200 }), /timed out/);
  assert.ok(Date.now() - t < 2000);
});

test('agent CLIs run in an empty temp dir, not in the repo', async () => {
  const { env, bin } = cleanEnv();
  writeFileSync(join(bin, 'pwdcat'), '#!/bin/sh\npwd; ls -A\n');
  chmodSync(join(bin, 'pwdcat'), 0o755);
  const out = await run(join(bin, 'pwdcat'), [], '', { timeoutMs: 5000, env });
  const [dir, ...listing] = out.trim().split('\n');
  assert.match(dir, /popquiz-run-/);
  assert.deepEqual(listing, []);
  assert.ok(!existsSync(dir), 'temp dir removed afterwards');
});

test('H6: agent detection', () => {
  assert.equal(agentStatus({ CLAUDE_CODE_CHILD_SESSION: '1' }), 'sure');
  assert.equal(agentStatus({ POPQUIZ_AGENT: '1' }), 'sure');
  assert.equal(agentStatus({ CLAUDECODE: '1' }), 'maybe');
  assert.equal(agentStatus({ CODEX_SANDBOX: 'seatbelt' }), 'maybe');
  assert.equal(agentStatus({ MY_BOT: '1' }, ['MY_BOT']), 'maybe');
  assert.equal(agentStatus({ CLAUDECODE: '0' }), null);
  assert.equal(agentStatus({}), null);
});

test('H6: a commit from inside a Claude Code tool call is skipped without asking or sending anything', async () => {
  const { env } = cleanEnv();
  const repo = repoWithStagedChange(env);
  write(repo, '.popquiz.json', '{"mode":"strict","provider":"claude"}');
  const { asker, out } = scripted(['a', 'b', 'c']);
  let called = false;
  const err = sink();
  const code = await runHook({ cwd: repo, env: { ...env, CLAUDE_CODE_CHILD_SESSION: '1' }, deps: { asker, llm: async () => { called = true; return ''; }, stderr: err } });
  assert.equal(code, 0);
  assert.equal(out.text, '');
  assert.equal(called, false);
  assert.match(err.text, /skipped \(a coding agent is committing\)/);
  assert.equal(readJsonl(join(repo, '.popquiz/log.jsonl'))[0].reason, 'agent');
});

test('H6: nobody answering within answerTimeoutSeconds skips instead of waiting forever (even strict)', async () => {
  const { env } = cleanEnv();
  const repo = repoWithStagedChange(env);
  write(repo, '.popquiz.json', '{"mode":"strict","provider":"none"}');
  const seen = [];
  const asker = { interactive: true, color: false, write: () => {}, close: () => {}, ask: async (_p, opts) => { seen.push(opts); return null; } };
  const code = await runHook({ cwd: repo, env, deps: { asker, stderr: sink() } });
  assert.equal(code, 0);
  assert.equal(seen[0].idleMs, 300000);
  assert.equal(readJsonl(join(repo, '.popquiz/log.jsonl'))[0].reason, 'idle');
});

test('H2: a checkout without .popquiz.json never calls an LLM, even with claude and keys present', async () => {
  const { env, bin } = cleanEnv({ ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k' });
  fakeBin(bin, 'claude', join(FIXTURES, 'fake-agent.mjs'));
  env.FAKE_LOG = join(mkdtempSync(join(tmpdir(), 'pq-')), 'calls.jsonl');
  const repo = repoWithStagedChange(env);
  const { asker, out } = scripted(['a', 'b', 'c']);
  assert.equal(await runHook({ cwd: repo, env, deps: { asker, stderr: sink() } }), 0);
  assert.ok(!existsSync(env.FAKE_LOG));
  assert.doesNotMatch(out.text, /writing questions with/);
  const e = readJsonl(join(repo, '.popquiz/log.jsonl'))[0];
  assert.equal(e.provider, 'built-in');
  assert.ok(e.notes[0].includes('no .popquiz.json'));
});

test('H2: provider "auto" only works when written explicitly', async () => {
  const { env, bin } = cleanEnv();
  fakeBin(bin, 'claude', join(FIXTURES, 'fake-agent.mjs'));
  env.FAKE_LOG = join(mkdtempSync(join(tmpdir(), 'pq-')), 'calls.jsonl');
  const repo = repoWithStagedChange(env);
  write(repo, '.popquiz.json', '{"mode":"soft"}');
  await runHook({ cwd: repo, env: { ...env, POPQUIZ_ANSWERS: '["a","b","c"]' }, deps: { stderr: sink() } });
  assert.ok(!existsSync(env.FAKE_LOG), 'no provider key means none');
  write(repo, '.popquiz.json', '{"mode":"soft","provider":"auto"}');
  await runHook({ cwd: repo, env: { ...env, POPQUIZ_ANSWERS: '["aaaaa","bbbbb","ccccc"]' }, deps: { stderr: sink() } });
  assert.equal(readJsonl(env.FAKE_LOG).length, 2);
});

test('H1: the pre-commit framework\'s hook is not chained; you get a repo: local snippet instead', () => {
  const { env } = cleanEnv();
  const repo = makeRepo(env);
  const hook = join(repo, '.git/hooks/pre-commit');
  const pc = '#!/usr/bin/env bash\n# File generated by pre-commit: https://pre-commit.com\n# ID: 138fd403232d2ddd5efb44317e38bf03\nexit 0\n';
  writeFileSync(hook, pc);
  const r = init({ cwd: repo, env });
  assert.equal(readFileSync(hook, 'utf8'), pc);
  assert.ok(!existsSync(join(repo, '.git/hooks', PREV)));
  assert.ok(r.notes.some((n) => n.includes('- repo: local') && n.includes('popquiz-ai@')));
});

test('H1: the hook refuses to run itself again (guard env var and same-file check)', () => {
  const s = gitHookScript();
  assert.match(s, /if \[ -n "\$POPQUIZ_HOOK_RUNNING" \]; then exit 0; fi/);
  assert.match(s, /! \[ "\$prev" -ef "\$0" \]/);
  assert.doesNotMatch(s, /pre-commit\.legacy/);
});

const hasPreCommit = spawnSync('sh', ['-c', 'command -v pre-commit']).status === 0;
test('H1: `pre-commit install` after popquiz init: a real commit runs both, once, and finishes', { skip: !hasPreCommit && 'pre-commit not installed' }, () => {
  const { env } = cleanEnv();
  env.PATH = `${env.PATH}:/usr/local/bin`;
  const repo = makeRepo(env);
  linkLocalInstall(repo);
  write(repo, '.pre-commit-config.yaml', 'repos:\n- repo: local\n  hooks:\n  - id: ok\n    name: ok\n    entry: "true"\n    language: system\n');
  assert.equal(spawnSync(process.execPath, [BIN, 'init', '--provider', 'none'], { cwd: repo, env }).status, 0);
  assert.equal(spawnSync('pre-commit', ['install'], { cwd: repo, env }).status, 0);
  write(repo, 'src/cart.js', NEW_CART);
  git(repo, ['add', '-A'], env);
  const r = spawnSync('git', ['commit', '-m', 'x'], { cwd: repo, env: { ...env, POPQUIZ_ANSWERS: '["a","b","c"]' }, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal((r.stderr.match(/questions about what you're committing/g) || []).length, 1, 'quizzed exactly once');
  const u = uninstall({ cwd: repo, env });
  assert.ok(u.steps.some((x) => x.includes('pre-commit.legacy')));
});

test('H3: init refuses a shared core.hooksPath without --shared-hooks, and warns with it', () => {
  const { env } = cleanEnv();
  const shared = mkdtempSync(join(tmpdir(), 'pq-shared-'));
  writeFileSync(join(env.HOME, '.gitconfig'), `[core]\n\thooksPath = ${shared}\n`);
  const repo = makeRepo(env);
  assert.throws(() => init({ cwd: repo, env }), /shared by every repo.*--shared-hooks/s);
  assert.ok(!existsSync(join(shared, 'pre-commit')));
  assert.ok(!existsSync(join(repo, '.popquiz.json')), 'nothing written');
  const r = init({ cwd: repo, env, sharedHooks: true });
  assert.ok(existsSync(join(shared, 'pre-commit')));
  assert.ok(r.notes.some((n) => /every repo using it/.test(n)));
});

test('H4: uninstall leaves an edited husky block alone and says so', () => {
  const { env } = cleanEnv();
  const repo = makeRepo(env);
  write(repo, '.husky/pre-commit', 'npm test\n');
  init({ cwd: repo, env });
  const p = join(repo, '.husky/pre-commit');
  writeFileSync(p, readFileSync(p, 'utf8').replace('# popquiz-ai end', 'echo mine\n# popquiz-ai end'));
  const before = readFileSync(p, 'utf8');
  const r = uninstall({ cwd: repo, env });
  assert.equal(readFileSync(p, 'utf8'), before);
  assert.ok(r.notes.some((n) => n.includes('was edited')));
});

test('L8: husky hook ending in `exit 0` gets the block above the exit; uninstall restores it exactly', () => {
  const { env } = cleanEnv();
  const repo = makeRepo(env);
  const original = 'npx lint-staged\nexit 0\n';
  write(repo, '.husky/pre-commit', original);
  init({ cwd: repo, env });
  const after = readFileSync(join(repo, '.husky/pre-commit'), 'utf8');
  assert.ok(after.indexOf('popquiz-ai start') < after.indexOf('exit 0'));
  uninstall({ cwd: repo, env });
  assert.equal(readFileSync(join(repo, '.husky/pre-commit'), 'utf8'), original);
});

test('M1: only kept files go to the LLM, and one huge file cannot crowd out the rest', () => {
  const big = 'x'.repeat(50000);
  const d = [
    'diff --git a/huge.txt b/huge.txt', '--- a/huge.txt', '+++ b/huge.txt', '@@ -1 +1 @@', '-a', `+${big}`,
    'diff --git a/src/a.js b/src/a.js', '--- a/src/a.js', '+++ b/src/a.js', '@@ -1 +1 @@', '-old', '+REAL_CHANGE',
    'diff --git a/package-lock.json b/package-lock.json', '--- a/package-lock.json', '+++ b/package-lock.json', '@@ -1 +1 @@', '-1', '+LOCKFILE',
    '',
  ].join('\n');
  const files = filterFiles(parseDiff(d), DEFAULT_IGNORE);
  const { text, truncated } = buildPromptDiff(files, 30000);
  assert.ok(truncated);
  assert.ok(text.length <= 30000);
  assert.match(text, /REAL_CHANGE/);
  assert.doesNotMatch(text, /LOCKFILE/);
  assert.match(text, /huge\.txt: cut at/);
});

test('M6: dependency and build folders are ignored by default, at any depth', () => {
  for (const p of ['node_modules/x/index.js', 'packages/a/node_modules/y.js', 'vendor/lib.go', 'dist/app.js', 'web/build/main.js', 'x.lock']) {
    assert.ok(isIgnored(p, DEFAULT_IGNORE), p);
  }
  for (const p of ['src/builder.js', 'src/distance.js', 'my_node_modules/a.js']) assert.ok(!isIgnored(p, DEFAULT_IGNORE), p);
});

test('L4/L5: string booleans count, and control characters from the model are stripped', async () => {
  const llm = async () => JSON.stringify({ results: [{ pass: 'true', why: 'ok\u001b[2J' }, { pass: 'false' }], verdict: 'hi \u001b]0;pwned\u0007there' });
  const g = await llmGrade(llm, 'diff', [{ q: 'a', a: 'x' }, { q: 'b', a: 'y' }]);
  assert.deepEqual(g.results.map((r) => r.pass), [true, false]);
  assert.equal(g.results[0].why, 'ok');
  assert.equal(g.verdict, 'hi there');
  assert.equal(sanitize('a\u009bb\u0007c'), 'abc');
});

test('L7: malformed POPQUIZ_ANSWERS skips (logged) instead of blocking strict mode', async () => {
  const { env } = cleanEnv();
  const repo = repoWithStagedChange(env);
  write(repo, '.popquiz.json', '{"mode":"strict"}');
  const err = sink();
  assert.equal(await runHook({ cwd: repo, env: { ...env, POPQUIZ_ANSWERS: 'nope' }, deps: { stderr: err } }), 0);
  assert.equal(readJsonl(join(repo, '.popquiz/log.jsonl'))[0].reason, 'bad-answers-env');
  assert.ok(EXIT_BLOCKED === 3);
});

test('L9/M7: init prints the real settings; a tiny-diff skip says why', async () => {
  const { env } = cleanEnv();
  const repo = repoWithStagedChange(env);
  write(repo, '.popquiz.json', '{"mode":"soft","provider":"none","minLines":40}\n');
  const r = spawnSync(process.execPath, [BIN, 'init'], { cwd: repo, env, encoding: 'utf8' });
  assert.match(r.stdout, /fewer than 40 changed lines/);
  assert.match(r.stdout, /Questions and grading: built-in/);
  const err = sink();
  await runHook({ cwd: repo, env, deps: { asker: null, stderr: err } });
  assert.match(err.text, /skipped \(15 changed lines, under minLines 40\)/);
});

test('M6: init warns when node_modules/ exists but is not ignored', () => {
  const { env } = cleanEnv();
  const repo = makeRepo(env);
  write(repo, 'node_modules/x/index.js', '1');
  const r = init({ cwd: repo, env });
  assert.ok(r.notes.some((n) => n.includes('node_modules/ is not in .gitignore')));
});

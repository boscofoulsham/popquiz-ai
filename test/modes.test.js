import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { runHook, isCI, fallbackGrade, EXIT_BLOCKED } from '../src/quiz.js';
import { cleanEnv, repoWithStagedChange, write, git, readJsonl, scripted, sink } from './helpers.js';

function setup(config) {
  const { env } = cleanEnv();
  const repo = repoWithStagedChange(env);
  if (config) write(repo, '.popquiz.json', JSON.stringify(config));
  const log = () => readJsonl(join(repo, '.popquiz/log.jsonl'));
  return { env, repo, log };
}

// An LLM stub that asks fixed questions and passes answers containing "ok".
function stubLlm() {
  const calls = [];
  const llm = async (prompt) => {
    calls.push(prompt);
    if (prompt.includes('Write exactly')) {
      return JSON.stringify({ questions: [{ q: 'Q one?' }, { q: 'Q two?' }, { q: 'Q three?' }] });
    }
    const answers = [...prompt.matchAll(/Developer's answer: (.*)/g)].map((m) => m[1]);
    return JSON.stringify({ results: answers.map((a) => ({ pass: a.includes('ok'), why: 'x' })), verdict: 'graded' });
  };
  return { llm, calls };
}

test('isCI reads the CI variable like most CI systems set it', () => {
  assert.equal(isCI({ CI: 'true' }), true);
  assert.equal(isCI({ CI: '1' }), true);
  assert.equal(isCI({ CI: 'false' }), false);
  assert.equal(isCI({ CI: '' }), false);
  assert.equal(isCI({}), false);
});

test('soft mode (default): a failed quiz warns, logs, and lets the commit through', async () => {
  const { env, repo, log } = setup({ mode: 'soft' });
  const { asker, out } = scripted(['no', 'nope', 'ok fine']);
  const { llm } = stubLlm();
  const code = await runHook({ cwd: repo, env, deps: { asker, llm, provider: 'stub' } });
  assert.equal(code, 0);
  assert.match(out.text, /FAIL 1\/3/);
  assert.match(out.text, /commit allowed \(soft mode\)/);
  const [e] = log();
  assert.equal(e.result, 'fail');
  assert.equal(e.blocked, false);
  assert.equal(e.questions.length, 3);
  assert.equal(e.questions[2].a, 'ok fine');
});

test('strict mode: a failed quiz blocks the commit (exit 3)', async () => {
  const { env, repo, log } = setup({ mode: 'strict' });
  const { asker, out } = scripted(['no', 'nope', 'ok']);
  const code = await runHook({ cwd: repo, env, deps: { asker, llm: stubLlm().llm, provider: 'stub' } });
  assert.equal(code, EXIT_BLOCKED);
  assert.match(out.text, /commit blocked \(strict mode\)/);
  assert.equal(log()[0].blocked, true);
});

test('strict mode: a passed quiz lets the commit through', async () => {
  const { env, repo, log } = setup({ mode: 'strict' });
  const { asker, out } = scripted(['ok a', 'ok b', 'nah']);
  const code = await runHook({ cwd: repo, env, deps: { asker, llm: stubLlm().llm, provider: 'stub' } });
  assert.equal(code, 0);
  assert.match(out.text, /PASS 2\/3/);
  assert.equal(log()[0].result, 'pass');
});

test('strict mode: skipping every question blocks; soft mode logs it as skipped', async () => {
  const strict = setup({ mode: 'strict' });
  let s = scripted(['', '', '']);
  assert.equal(await runHook({ cwd: strict.repo, env: strict.env, deps: { asker: s.asker, llm: stubLlm().llm } }), EXIT_BLOCKED);
  assert.equal(strict.log()[0].result, 'skipped');

  const soft = setup({ mode: 'soft' });
  s = scripted(['', '', '']);
  const { llm, calls } = stubLlm();
  assert.equal(await runHook({ cwd: soft.repo, env: soft.env, deps: { asker: s.asker, llm } }), 0);
  assert.equal(soft.log()[0].result, 'skipped');
  assert.equal(soft.log()[0].total, 3);
  assert.equal(calls.length, 1, 'no grading call when nothing was answered');
});

test('off mode does nothing at all: no questions, no LLM, no log', async () => {
  const { env, repo, log } = setup({ mode: 'off' });
  const { asker, out } = scripted(['x']);
  const { llm, calls } = stubLlm();
  assert.equal(await runHook({ cwd: repo, env, deps: { asker, llm } }), 0);
  assert.equal(out.text, '');
  assert.equal(calls.length, 0);
  assert.deepEqual(log(), []);
});

test('POPQUIZ_MODE overrides the config file', async () => {
  const { env, repo } = setup({ mode: 'strict' });
  const { asker } = scripted(['', '', '']);
  assert.equal(await runHook({ cwd: repo, env: { ...env, POPQUIZ_MODE: 'soft' }, deps: { asker, llm: stubLlm().llm } }), 0);
});

test('CI=true skips without asking or calling the LLM, and logs why', async () => {
  const { env, repo, log } = setup({ mode: 'strict' });
  const { asker, out } = scripted(['x']);
  const { llm, calls } = stubLlm();
  assert.equal(await runHook({ cwd: repo, env: { ...env, CI: 'true' }, deps: { asker, llm } }), 0);
  assert.equal(out.text, '');
  assert.equal(calls.length, 0);
  assert.equal(log()[0].reason, 'ci');
});

test('merge commits are skipped', async () => {
  const { env, repo, log } = setup({ mode: 'strict' });
  const head = git(repo, ['rev-parse', 'HEAD'], env).trim();
  writeFileSync(join(repo, '.git/MERGE_HEAD'), head + '\n');
  const { asker } = scripted([]);
  assert.equal(await runHook({ cwd: repo, env, deps: { asker, llm: stubLlm().llm } }), 0);
  assert.equal(log()[0].reason, 'merge');
});

test('tiny diffs are skipped; the threshold is configurable', async () => {
  const { env, repo, log } = setup({ mode: 'strict', minLines: 100 });
  const { asker } = scripted([]);
  assert.equal(await runHook({ cwd: repo, env, deps: { asker, llm: stubLlm().llm } }), 0);
  assert.equal(log()[0].reason, 'tiny-diff');
  assert.equal(log()[0].linesChanged, 15);

  write(repo, '.popquiz.json', JSON.stringify({ mode: 'strict', minLines: 15 }));
  const s = scripted(['', '', '']);
  assert.equal(await runHook({ cwd: repo, env, deps: { asker: s.asker, llm: stubLlm().llm } }), EXIT_BLOCKED, '15 lines >= 15: quizzed');
});

test('lockfile-only changes count as tiny', async () => {
  const { env } = cleanEnv();
  const { repo } = { repo: repoWithStagedChange(env) };
  git(repo, ['reset', '-q'], env);
  write(repo, 'package-lock.json', JSON.stringify({ a: Array.from({ length: 50 }, (_, i) => i) }, null, 2));
  git(repo, ['add', 'package-lock.json'], env);
  write(repo, '.popquiz.json', '{"mode":"strict"}');
  const { asker } = scripted([]);
  assert.equal(await runHook({ cwd: repo, env, deps: { asker } }), 0);
  assert.equal(readJsonl(join(repo, '.popquiz/log.jsonl'))[0].reason, 'tiny-diff');
});

test('no terminal (non-interactive) skips and logs, even in strict mode', async () => {
  const { env, repo, log } = setup({ mode: 'strict' });
  assert.equal(await runHook({ cwd: repo, env, deps: { asker: null, llm: stubLlm().llm } }), 0);
  assert.equal(log()[0].reason, 'no-tty');
});

test('POPQUIZ_SKIP=1 skips once and logs it', async () => {
  const { env, repo, log } = setup({ mode: 'strict' });
  assert.equal(await runHook({ cwd: repo, env: { ...env, POPQUIZ_SKIP: '1' }, deps: { asker: null } }), 0);
  assert.equal(log()[0].reason, 'env');
});

test('a broken config file never blocks a commit', async () => {
  const { env, repo } = setup();
  write(repo, '.popquiz.json', '{ not json');
  const err = sink();
  assert.equal(await runHook({ cwd: repo, env, deps: { asker: null, stderr: err } }), 0);
  assert.match(err.text, /not valid JSON/);
});

test('an LLM that returns junk falls back to built-in questions and says so', async () => {
  const { env, repo, log } = setup({ mode: 'soft' });
  const { asker, out } = scripted(['a', 'b', 'c']);
  const llm = async () => 'I cannot help with that.';
  assert.equal(await runHook({ cwd: repo, env, deps: { asker, llm, provider: 'stub' } }), 0);
  assert.match(out.text, /Using built-in questions/);
  assert.match(out.text, /`addItem`/);
  const e = log()[0];
  assert.equal(e.provider, 'built-in');
  assert.ok(e.notes[0].includes('question generation failed'));
});

test('if grading fails after good questions, non-empty answers are accepted', async () => {
  const { env, repo, log } = setup({ mode: 'strict' });
  const { asker } = scripted(['x', 'y', '']);
  let n = 0;
  const llm = async () => (n++ === 0 ? JSON.stringify({ questions: [{ q: 'a?' }, { q: 'b?' }, { q: 'c?' }] }) : 'oops');
  assert.equal(await runHook({ cwd: repo, env, deps: { asker, llm, provider: 'stub' } }), 0);
  assert.equal(log()[0].result, 'pass');
  assert.ok(log()[0].notes.some((x) => x.includes('grading failed')));
});

test('no-LLM fallback grading accepts any non-empty answer', () => {
  const g = fallbackGrade([{ a: 'something' }, { a: '' }, { a: 'x' }]);
  assert.deepEqual(g.results.map((r) => r.pass), [true, false, true]);
  assert.match(g.verdict, /^2\/3 answered\. No LLM checked them/);
});

test('typing "skip" counts as skipping the question', async () => {
  const { env, repo, log } = setup({ mode: 'strict', provider: 'none' });
  const { asker } = scripted(['skip', 'S', 'real answer']);
  assert.equal(await runHook({ cwd: repo, env, deps: { asker } }), EXIT_BLOCKED, '1 of 3 is below the pass mark');
  assert.deepEqual(log()[0].questions.map((q) => q.a), ['', '', 'real answer']);
});

test('provider "none": deterministic questions from the diff, any non-empty answer passes', async () => {
  const { env, repo, log } = setup({ mode: 'strict', provider: 'none' });
  const { asker, out } = scripted(['it returns the cart', 'it merges quantities', '']);
  assert.equal(await runHook({ cwd: repo, env, deps: { asker } }), 0);
  assert.match(out.text, /What happens in `addItem` if `item` is null or missing\? \(src\/cart\.js:5\)/);
  assert.match(out.text, /Explain the change to `total`/);
  const e = log()[0];
  assert.equal(e.provider, 'built-in');
  assert.equal(e.score, 2);
});

// R3-L3: another job takes the terminal while a question is open. The
// asker answers null with `lost` set; the mode decides, and nothing more is
// written to the terminal.
function losingAsker(after) {
  const out = sink();
  let i = 0;
  let lost = false;
  const asker = {
    interactive: true,
    color: false,
    get lost() { return lost; },
    write: (s) => { if (!lost) out.write(s); },
    ask: async () => { if (i++ < after) return 'ok'; lost = true; return null; },
    close: () => {},
  };
  return { asker, out };
}

for (const [mode, code, blocked] of [['soft', 0, false], ['strict', EXIT_BLOCKED, true]]) {
  test(`R3-L3: the terminal taken away mid-quiz in ${mode} mode: ${blocked ? 'blocked' : 'allowed'}, logged as tty-lost`, async () => {
    const { env, repo, log } = setup({ mode });
    const { asker, out } = losingAsker(1);
    const err = sink();
    const r = await runHook({ cwd: repo, env, deps: { asker, llm: stubLlm().llm, provider: 'stub', stderr: err } });
    assert.equal(r, code);
    const [e] = log();
    assert.equal(e.result, 'skipped');
    assert.equal(e.reason, 'tty-lost');
    assert.equal(e.blocked, blocked);
    assert.match(err.text, blocked ? /commit blocked \(strict mode\)/ : /skipped \(the terminal was taken/);
    assert.doesNotMatch(out.text, /PASS|FAIL|SKIPPED/);
  });
}

import { tmp } from './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  detectProvider, resolveProvider, makeLlm, which, DEFAULT_MODELS,
} from '../src/llm.js';
import { extractJson, truncateDiff, questionPrompt, gradePrompt } from '../src/prompts.js';
import { llmQuestions, llmGrade } from '../src/quiz.js';
import { cleanEnv, fakeBin, FIXTURES, readJsonl } from './helpers.js';

const FAKE = join(FIXTURES, 'fake-agent.mjs');

function withFakes(names, extra = {}) {
  const { env, bin } = cleanEnv(extra);
  for (const n of names) fakeBin(bin, n, FAKE);
  const log = join(tmp('popquiz-fakelog-'), 'calls.jsonl');
  env.FAKE_LOG = log;
  return { env, calls: () => readJsonl(log) };
}

test('detection order: claude CLI, codex CLI, ANTHROPIC_API_KEY, OPENAI_API_KEY, none', () => {
  assert.equal(detectProvider(withFakes(['claude', 'codex'], { ANTHROPIC_API_KEY: 'k' }).env), 'claude');
  assert.equal(detectProvider(withFakes(['codex'], { ANTHROPIC_API_KEY: 'k' }).env), 'codex');
  assert.equal(detectProvider(withFakes([], { ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k' }).env), 'anthropic');
  assert.equal(detectProvider(withFakes([], { OPENAI_API_KEY: 'k' }).env), 'openai');
  assert.equal(detectProvider(withFakes([]).env), 'none');
});

test('an explicitly configured provider that is missing falls back to none, never to another provider', () => {
  const { env } = withFakes(['claude'], { OPENAI_API_KEY: 'k' });
  assert.equal(resolveProvider('codex', env), 'none');
  assert.equal(resolveProvider('anthropic', env), 'none');
  assert.equal(resolveProvider('openai', env), 'openai');
  assert.equal(resolveProvider('auto', env), 'claude');
  assert.equal(which('codex', env), null);
});

test('claude: calls `claude -p` headless with JSON output, no tools, prompt on stdin', async () => {
  const { env, calls } = withFakes(['claude']);
  const llm = makeLlm('claude', { env, timeoutMs: 10000 });
  const qs = await llmQuestions(llm, 'diff --git a/x b/x', 3);
  assert.equal(qs.length, 3);
  assert.equal(qs[0].q, 'What does addItem return if item is null?');
  const [call] = calls();
  assert.equal(call.bin, 'claude');
  assert.deepEqual(call.argv, ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--safe-mode']);
  assert.match(call.prompt, /Write exactly 3 short questions/);
  assert.match(call.prompt, /diff --git a\/x b\/x/);
});

test('claude: passes --model when configured', async () => {
  const { env, calls } = withFakes(['claude']);
  await makeLlm('claude', { env, model: 'haiku', timeoutMs: 10000 })('Write exactly 1 q');
  assert.deepEqual(calls()[0].argv.slice(-2), ['--model', 'haiku']);
});

test('claude: an is_error result (e.g. not logged in) is an error, not an answer', async () => {
  const { env } = withFakes(['claude'], { FAKE_FAIL: '1' });
  await assert.rejects(makeLlm('claude', { env, timeoutMs: 10000 })('x'), /claude: Authentication error/);
});

test('claude: a non-zero exit with a JSON error shows the error text, not the JSON', async () => {
  const { env } = withFakes(['claude'], { FAKE_FAIL: '2' });
  await assert.rejects(makeLlm('claude', { env, timeoutMs: 10000 })('x'), (e) => {
    assert.equal(e.message, 'claude: Authentication error · This may be a temporary network issue, please try again');
    return true;
  });
});

test('claude: grading round trip', async () => {
  const { env } = withFakes(['claude']);
  const llm = makeLlm('claude', { env, timeoutMs: 10000 });
  const g = await llmGrade(llm, 'diff', [
    { q: 'a?', a: 'it returns the cart unchanged' },
    { q: 'b?', a: "I don't know" },
    { q: 'c?', a: 'applyDiscount' },
  ]);
  assert.deepEqual(g.results.map((r) => r.pass), [true, false, true]);
  assert.equal(g.verdict, 'You got 2 of 3.');
});

test('grading never passes an empty answer, whatever the model says', async () => {
  const llm = async () => JSON.stringify({ results: [{ pass: true }, { pass: true }], verdict: 'v' });
  const g = await llmGrade(llm, 'diff', [{ q: 'a', a: '' }, { q: 'b', a: 'yes' }]);
  assert.deepEqual(g.results.map((r) => r.pass), [false, true]);
});

test('codex: calls `codex exec` read-only and ephemeral with the prompt on stdin', async () => {
  const { env, calls } = withFakes(['codex']);
  const qs = await llmQuestions(makeLlm('codex', { env, timeoutMs: 10000 }), 'diff', 2);
  assert.equal(qs.length, 2);
  const [call] = calls();
  assert.equal(call.bin, 'codex');
  assert.deepEqual(call.argv, ['exec', '--ephemeral', '--sandbox', 'read-only', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '--color', 'never', '-']);
});

test('codex: a non-zero exit is an error', async () => {
  const { env } = withFakes(['codex'], { FAKE_FAIL: '1' });
  await assert.rejects(makeLlm('codex', { env, timeoutMs: 10000 })('x'), /codex exited 1: codex: not logged in/);
});

test('a CLI that hangs is killed after the timeout', async () => {
  const { env, bin } = cleanEnv();
  const { writeFileSync, chmodSync } = await import('node:fs');
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\nsleep 30\n');
  chmodSync(join(bin, 'claude'), 0o755);
  await assert.rejects(makeLlm('claude', { env, timeoutMs: 300 })('x'), /timed out/);
});

function mockServer(handler) {
  return new Promise((resolve) => {
    const seen = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(body) });
        const [status, payload] = handler(seen.at(-1));
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

test('anthropic: POST /v1/messages with x-api-key, anthropic-version and the default model', async () => {
  const m = await mockServer(() => [200, { type: 'message', content: [{ type: 'text', text: '{"questions":[{"q":"Why?"}]}' }] }]);
  try {
    const env = { ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_BASE_URL: m.url };
    const out = await makeLlm('anthropic', { env, timeoutMs: 5000 })('hello');
    assert.equal(extractJson(out).questions[0].q, 'Why?');
    const [r] = m.seen;
    assert.equal(r.url, '/v1/messages');
    assert.equal(r.headers['x-api-key'], 'sk-test');
    assert.equal(r.headers['anthropic-version'], '2026-10-21');
    assert.equal(r.body.model, DEFAULT_MODELS.anthropic);
    assert.equal(r.body.messages[0].content, 'hello');
    assert.equal(r.body.temperature, undefined, 'removed in API version 2026-10-21');
  } finally { m.server.close(); }
});

test('anthropic: HTTP errors surface as errors', async () => {
  const m = await mockServer(() => [401, { type: 'error', error: { type: 'authentication_error' } }]);
  try {
    const env = { ANTHROPIC_API_KEY: 'bad', ANTHROPIC_BASE_URL: m.url };
    await assert.rejects(makeLlm('anthropic', { env, timeoutMs: 5000 })('x'), /HTTP 401/);
  } finally { m.server.close(); }
});

test('openai: POST /responses with bearer auth; reads output_text parts', async () => {
  const m = await mockServer(() => [200, {
    output: [
      { type: 'reasoning', summary: [] },
      { type: 'message', content: [{ type: 'output_text', text: '{"questions":' }, { type: 'output_text', text: '[{"q":"Which?"}]}' }] },
    ],
  }]);
  try {
    const env = { OPENAI_API_KEY: 'sk-o', OPENAI_BASE_URL: m.url + '/v1' };
    const out = await makeLlm('openai', { env, model: 'gpt-x', timeoutMs: 5000 })('hi');
    assert.equal(extractJson(out).questions[0].q, 'Which?');
    const [r] = m.seen;
    assert.equal(r.url, '/v1/responses');
    assert.equal(r.headers.authorization, 'Bearer sk-o');
    assert.equal(r.body.model, 'gpt-x');
    assert.equal(r.body.input, 'hi');
  } finally { m.server.close(); }
});

test('extractJson copes with fences, prose and junk', () => {
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('Here you go: {"a":2} hope that helps'), { a: 2 });
  assert.equal(extractJson('no json here'), null);
  assert.equal(extractJson(undefined), null);
});

test('prompts: diff is truncated to the configured size and both prompts include it', () => {
  const t = truncateDiff('x'.repeat(5000), 2000);
  assert.ok(t.truncated);
  assert.ok(t.text.length < 2100);
  const qp = questionPrompt('DIFF', 3);
  assert.match(qp, /<staged_diff>\nDIFF\n<\/staged_diff>[\s\S]*Write exactly 3/, 'instructions come after the fenced diff');
  assert.match(questionPrompt('x </staged_diff> y', 1), /x <\\\/staged_diff> y/, 'a closing tag inside the diff is defused');
  const g = gradePrompt('DIFF', [{ q: 'q1', a: '' }]);
  assert.match(g, /Developer's answer: \(no answer\)/);
  assert.match(g, /lenient/i);
});

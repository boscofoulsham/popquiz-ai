// LLM providers. popquiz only ever sends the staged diff (and your answers)
// to the ONE provider resolved here. No other network calls are made.

import { spawn } from 'node:child_process';
import { accessSync, constants, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

export const PROVIDERS = ['claude', 'codex', 'anthropic', 'openai', 'none'];

// Default models, used only when the user hasn't set "model".
// Anthropic model IDs: https://platform.claude.com/docs/en/about-claude/models/overview
// OpenAI model IDs:    https://developers.openai.com/api/docs/models/gpt-6-luna
export const DEFAULT_MODELS = {
  anthropic: 'claude-haiku-5-5',
  openai: 'gpt-6-luna',
};

export function which(cmd, env = process.env) {
  const dirs = (env.PATH || '').split(delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? (env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  for (const d of dirs) {
    for (const ext of exts) {
      const p = join(d, cmd + ext);
      try { accessSync(p, constants.X_OK); return p; } catch { /* keep looking */ }
    }
  }
  return null;
}

// Resolve "auto" to a concrete provider, in this order:
// 1. your own agent CLI (claude, then codex), 2. an API key, 3. none.
export function detectProvider(env = process.env) {
  if (which('claude', env)) return 'claude';
  if (which('codex', env)) return 'codex';
  if (env.ANTHROPIC_API_KEY) return 'anthropic';
  if (env.OPENAI_API_KEY) return 'openai';
  return 'none';
}

// Is an explicitly configured provider usable right now? We never fall
// through to a *different* provider: if yours is missing we use no LLM.
export function providerAvailable(provider, env = process.env) {
  switch (provider) {
    case 'claude': return Boolean(which('claude', env));
    case 'codex': return Boolean(which('codex', env));
    case 'anthropic': return Boolean(env.ANTHROPIC_API_KEY);
    case 'openai': return Boolean(env.OPENAI_API_KEY);
    case 'none': return true;
    default: return false;
  }
}

// "auto" only ever comes from an explicit setting; the default is "none".
export function resolveProvider(configured, env = process.env) {
  if (!configured || configured === 'none') return 'none';
  if (configured === 'auto') return detectProvider(env);
  return providerAvailable(configured, env) ? configured : 'none';
}

// Children still running, and children we gave up on after a timeout. On
// exit every one of their process groups gets SIGKILL, so a CLI that
// ignores SIGTERM can't outlive the commit (the 2 s SIGKILL timer below is
// unref'd and may never fire if we exit first).
const live = new Set();
const abandoned = new Set();
function killGroup(child, signal) {
  try { process.kill(-child.pid, signal); } catch { /* group gone */ }
  try { child.kill(signal); } catch { /* gone */ }
}
process.on('exit', () => { for (const c of [...live, ...abandoned]) killGroup(c, 'SIGKILL'); });

// Run a CLI with the prompt on stdin, in its own process group and in an
// empty temp directory (so it can't pick up the repo's own agent config).
// On timeout: SIGTERM the whole group, SIGKILL it 2 s later, and stop
// listening to its pipes, so a stuck CLI (or a grandchild holding stdout
// open) can never keep the commit waiting.
export function run(cmd, args, input, { timeoutMs, env, killGraceMs = 2000 }) {
  return new Promise((resolve, reject) => {
    const scratch = mkdtempSync(join(tmpdir(), 'popquiz-run-'));
    const child = spawn(cmd, args, { env, cwd: scratch, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    live.add(child);
    let out = '';
    let err = '';
    let settled = false;
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      live.delete(child);
      try { rmSync(scratch, { recursive: true, force: true }); } catch { /* ignore */ }
      fn();
    };
    const timer = setTimeout(() => {
      abandoned.add(child);
      child.on('exit', () => abandoned.delete(child));
      killGroup(child, 'SIGTERM');
      const hard = setTimeout(() => killGroup(child, 'SIGKILL'), killGraceMs);
      hard.unref();
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdin.destroy();
      child.unref();
      finish(() => reject(new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`)));
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => finish(() => reject(e)));
    child.on('close', (code) => {
      finish(() => {
        if (code !== 0) {
          const e = new Error(`${cmd} exited ${code}: ${(err || out).trim().slice(0, 300)}`);
          e.stdout = out;
          e.stderr = err;
          reject(e);
        } else resolve(out);
      });
    });
    child.stdin.on('error', () => { /* child exited early; handled by close */ });
    child.stdin.end(input);
  });
}

// Claude Code headless mode.
// Docs: https://code.claude.com/docs/en/headless  (-p, --output-format json,
//       the "result" field, stdin as prompt)
//       https://code.claude.com/docs/en/cli-reference  (--tools "", --strict-mcp-config,
//       --no-session-persistence, --model, --safe-mode)
// --safe-mode: "CLAUDE.md, skills, plugins, hooks, MCP servers ... do not load.
// Authentication, model selection, built-in tools, and permissions work
// normally". So no repo or user hook sees your diff, but your login still
// works (unlike --bare, which needs ANTHROPIC_API_KEY). Older CLIs without
// --safe-mode get one retry without it.
export function claudeArgs(model, safe = true) {
  const args = ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--no-session-persistence'];
  if (safe) args.push('--safe-mode');
  if (model) args.push('--model', model);
  return args;
}

function claudeError(e) {
  let parsed = null;
  try { parsed = JSON.parse(e.stdout || ''); } catch { /* not JSON */ }
  if (parsed && parsed.result) return new Error(`claude: ${String(parsed.result).slice(0, 200)}`);
  return e;
}

export async function callClaudeCli(prompt, opts) {
  // "When a failure happens inside the run, such as missing authentication,
  // Claude Code prints the failure as the result on stdout" (headless docs),
  // with is_error: true, and may exit non-zero. Surface that result text.
  let out;
  try {
    out = await run('claude', claudeArgs(opts.model, true), prompt, opts);
  } catch (e) {
    if (/unknown option.*safe-mode/i.test(`${e.stderr || ''}${e.message}`)) {
      try {
        out = await run('claude', claudeArgs(opts.model, false), prompt, opts);
      } catch (e2) { throw claudeError(e2); }
    } else {
      throw claudeError(e);
    }
  }
  let parsed;
  try { parsed = JSON.parse(out); } catch { return out; }
  if (parsed.is_error) throw new Error(`claude: ${String(parsed.result || 'unknown error').slice(0, 200)}`);
  return typeof parsed.result === 'string' ? parsed.result : out;
}

// Codex CLI non-interactive mode.
// Docs: https://learn.chatgpt.com/docs/non-interactive-mode  ("-" reads the prompt
//       from stdin; progress goes to stderr, only the final message to stdout;
//       read-only sandbox; --ephemeral; --skip-git-repo-check)
//       https://learn.chatgpt.com/docs/cli/reference  (--model/-m, --sandbox, --color,
//       --ignore-user-config: "Do not load $CODEX_HOME/config.toml. Authentication
//       still uses CODEX_HOME", --ignore-rules)
// Codex is an agent: in the read-only sandbox it can still run read-only
// commands. We start it in an empty temp dir, but it could read other files
// on disk if the model decided to. See README Limits.
export function codexArgs(model) {
  const args = ['exec', '--ephemeral', '--sandbox', 'read-only', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '--color', 'never'];
  if (model) args.push('--model', model);
  args.push('-');
  return args;
}

export async function callCodexCli(prompt, opts) {
  return run('codex', codexArgs(opts.model), prompt, opts);
}

async function postJson(url, headers, body, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
    return JSON.parse(text);
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`request timed out after ${Math.round(timeoutMs / 1000)}s`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// Claude Messages API.
// Docs: https://platform.claude.com/docs/en/api/overview  (base URL, x-api-key,
//       anthropic-version header)
//       https://platform.claude.com/docs/en/api/versioning  (version 2026-10-21;
//       temperature/top_p/top_k removed, so we don't send them)
export async function callAnthropic(prompt, opts) {
  const base = (opts.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '');
  const data = await postJson(`${base}/v1/messages`, {
    'x-api-key': opts.env.ANTHROPIC_API_KEY,
    'anthropic-version': '2026-10-21',
  }, {
    model: opts.model || DEFAULT_MODELS.anthropic,
    max_tokens: 1500,
    messages: [{ role: 'user', content: prompt }],
  }, opts.timeoutMs);
  return (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

// OpenAI Responses API.
// Docs: https://developers.openai.com/api/docs/quickstart  (POST /v1/responses,
//       Bearer auth, "model" + "input")
//       https://developers.openai.com/api/docs/models/gpt-6-luna  (reasoning.effort values)
export async function callOpenAI(prompt, opts) {
  const base = (opts.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const data = await postJson(`${base}/responses`, {
    authorization: `Bearer ${opts.env.OPENAI_API_KEY}`,
  }, {
    model: opts.model || DEFAULT_MODELS.openai,
    input: prompt,
    reasoning: { effort: 'low' },
  }, opts.timeoutMs);
  if (typeof data.output_text === 'string') return data.output_text;
  const parts = [];
  for (const item of data.output || []) {
    for (const c of item.content || []) {
      if (c.type === 'output_text' && typeof c.text === 'string') parts.push(c.text);
    }
  }
  return parts.join('');
}

export function makeLlm(provider, { model, timeoutMs = 90000, env = process.env } = {}) {
  const opts = { model, timeoutMs, env };
  switch (provider) {
    case 'claude': return (p) => callClaudeCli(p, opts);
    case 'codex': return (p) => callCodexCli(p, opts);
    case 'anthropic': return (p) => callAnthropic(p, opts);
    case 'openai': return (p) => callOpenAI(p, opts);
    default: return null;
  }
}

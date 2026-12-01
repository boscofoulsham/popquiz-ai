// LLM providers. popquiz only ever sends the staged diff (and your answers)
// to the ONE provider resolved here. No other network calls are made.

import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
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

export function resolveProvider(configured, env = process.env) {
  if (!configured || configured === 'auto') return detectProvider(env);
  return providerAvailable(configured, env) ? configured : 'none';
}

function run(cmd, args, input, { timeoutMs, env, cwd }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const e = new Error(`${cmd} exited ${code}: ${(err || out).trim().slice(0, 300)}`);
        e.stdout = out;
        reject(e);
      } else resolve(out);
    });
    child.stdin.on('error', () => { /* child exited early; handled by close */ });
    child.stdin.end(input);
  });
}

// Claude Code headless mode.
// Docs: https://code.claude.com/docs/en/headless  (-p, --output-format json,
//       the "result" field, stdin as prompt)
//       https://code.claude.com/docs/en/cli-reference  (--tools "", --strict-mcp-config,
//       --no-session-persistence, --model)
// We don't pass --bare: bare mode skips your subscription login and needs
// ANTHROPIC_API_KEY, which defeats the point of using your own CLI.
export async function callClaudeCli(prompt, opts) {
  const args = ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--no-session-persistence'];
  if (opts.model) args.push('--model', opts.model);
  // "When a failure happens inside the run, such as missing authentication,
  // Claude Code prints the failure as the result on stdout" (headless docs),
  // with is_error: true, and may exit non-zero. Surface that result text.
  let out;
  try {
    out = await run('claude', args, prompt, opts);
  } catch (e) {
    let parsed = null;
    try { parsed = JSON.parse(e.stdout || ''); } catch { /* not JSON */ }
    if (parsed && parsed.result) throw new Error(`claude: ${String(parsed.result).slice(0, 200)}`);
    throw e;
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
//       https://learn.chatgpt.com/docs/cli/reference  (--model/-m, --sandbox, --color)
export async function callCodexCli(prompt, opts) {
  const args = ['exec', '--ephemeral', '--sandbox', 'read-only', '--skip-git-repo-check', '--color', 'never'];
  if (opts.model) args.push('--model', opts.model);
  args.push('-');
  return run('codex', args, prompt, opts);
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

export function makeLlm(provider, { model, timeoutMs = 90000, env = process.env, cwd } = {}) {
  const opts = { model, timeoutMs, env, cwd };
  switch (provider) {
    case 'claude': return (p) => callClaudeCli(p, opts);
    case 'codex': return (p) => callCodexCli(p, opts);
    case 'anthropic': return (p) => callAnthropic(p, opts);
    case 'openai': return (p) => callOpenAI(p, opts);
    default: return null;
  }
}

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { PROVIDERS } from './llm.js';

export const CONFIG_FILE = '.popquiz.json';
export const MODES = ['strict', 'soft', 'off'];

export const DEFAULTS = Object.freeze({
  mode: 'soft', // strict: block on fail | soft: warn and log | off: do nothing
  // No code leaves your machine unless you name a provider. "auto" is
  // accepted only when written explicitly.
  provider: 'none', // none | claude | codex | anthropic | openai | auto
  model: null, // provider default when null
  questions: 3,
  passMark: 2, // answers that must pass (capped at the number of questions)
  minLines: 10, // skip the quiz when fewer changed lines than this are staged
  maxDiffChars: 30000, // diff sent to the LLM is cut at this length
  timeoutSeconds: 90,
  ignore: [], // extra globs to leave out of the quiz and out of what is sent
  ignoreDefaults: true, // false = don't skip lockfiles, node_modules/, dist/ etc.
  answerTimeoutSeconds: 300, // no keypress for this long: the quiz is skipped
  agentWaitSeconds: 10, // when an agent session is suspected: first keypress deadline
  agentEnv: [], // extra env var names that mean "an agent is committing"
});

function intOr(v, fallback) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function loadConfig(root, env = process.env) {
  let file = {};
  const p = join(root, CONFIG_FILE);
  const exists = existsSync(p);
  if (exists) {
    try {
      file = JSON.parse(readFileSync(p, 'utf8'));
    } catch (e) {
      throw new Error(`${CONFIG_FILE} is not valid JSON: ${e.message}`);
    }
  }
  const c = { ...DEFAULTS, ...file, exists };

  // Environment overrides, handy for one-off commits and CI.
  if (env.POPQUIZ_MODE) c.mode = env.POPQUIZ_MODE;
  if (env.POPQUIZ_PROVIDER) c.provider = env.POPQUIZ_PROVIDER;
  if (env.POPQUIZ_MODEL) c.model = env.POPQUIZ_MODEL;
  if (env.POPQUIZ_MIN_LINES) c.minLines = env.POPQUIZ_MIN_LINES;

  if (!MODES.includes(c.mode)) throw new Error(`mode must be one of ${MODES.join(', ')} (got "${c.mode}")`);
  if (c.provider !== 'auto' && !PROVIDERS.includes(c.provider)) {
    throw new Error(`provider must be auto or one of ${PROVIDERS.join(', ')} (got "${c.provider}")`);
  }
  c.questions = Math.max(1, Math.min(5, intOr(c.questions, DEFAULTS.questions)));
  c.passMark = Math.max(1, intOr(c.passMark, DEFAULTS.passMark));
  c.minLines = intOr(c.minLines, DEFAULTS.minLines);
  c.maxDiffChars = Math.max(2000, intOr(c.maxDiffChars, DEFAULTS.maxDiffChars));
  c.timeoutSeconds = Math.max(5, intOr(c.timeoutSeconds, DEFAULTS.timeoutSeconds));
  c.answerTimeoutSeconds = Math.max(10, intOr(c.answerTimeoutSeconds, DEFAULTS.answerTimeoutSeconds));
  c.agentWaitSeconds = Math.max(1, intOr(c.agentWaitSeconds, DEFAULTS.agentWaitSeconds));
  if (!Array.isArray(c.ignore)) c.ignore = [];
  if (!Array.isArray(c.agentEnv)) c.agentEnv = [];
  c.ignoreDefaults = c.ignoreDefaults !== false;
  return c;
}

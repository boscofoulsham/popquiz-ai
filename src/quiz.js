// The pre-commit flow: decide whether to quiz, ask, grade, log, exit code.

import { openSync, closeSync } from 'node:fs';
import { loadConfig } from './config.js';
import { parseDiff, filterFiles, countChangedLines, buildPromptDiff, DEFAULT_IGNORE } from './diff.js';
import { selectQuestions } from './questions.js';
import { questionPrompt, gradePrompt, extractJson } from './prompts.js';
import { resolveProvider, makeLlm } from './llm.js';
import { repoRoot, stagedDiff, inProgressOperation, currentBranch } from './git.js';
import { appendLog } from './log.js';
import { makeAsker, paint, inForeground } from './io.js';

// Exit code that means "strict mode blocked this commit". Distinct from 1 so
// the hook can tell a real block from npx/npm failing (which also exit 1).
export const EXIT_BLOCKED = 3;

const PROVIDER_LABEL = {
  claude: 'your Claude Code CLI',
  codex: 'your Codex CLI',
  anthropic: 'the Claude API (ANTHROPIC_API_KEY)',
  openai: 'the OpenAI API (OPENAI_API_KEY)',
  none: 'no LLM (built-in questions)',
};

// Set in shells that a coding agent runs. Only CLAUDE_CODE_CHILD_SESSION is
// documented as "only set by Claude Code itself when it launches a
// subprocess" (https://code.claude.com/docs/en/env-vars), so it's the only
// one that skips straight away. CLAUDECODE is also set in IDE terminals,
// where a person may be typing; the Codex and Gemini names are seen in
// practice but not documented (AI_AGENT too: set by Claude Code shells we
// observed). For those we wait for a first keypress for
// agentWaitSeconds, then skip.
export const AGENT_ENV_SURE = ['CLAUDE_CODE_CHILD_SESSION', 'POPQUIZ_AGENT'];
export const AGENT_ENV_MAYBE = ['CLAUDECODE', 'AI_AGENT', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'GEMINI_CLI'];

// Is there a controlling terminal at all? (Opening it doesn't read or write.)
function hasTty() {
  try { closeSync(openSync('/dev/tty', 'r')); return true; } catch { return false; }
}

const isSet = (v) => v !== undefined && v !== '' && v !== '0' && String(v).toLowerCase() !== 'false';

export function isCI(env) {
  return isSet(env.CI);
}

export function agentStatus(env, extra = []) {
  if (AGENT_ENV_SURE.some((k) => isSet(env[k]))) return 'sure';
  if ([...AGENT_ENV_MAYBE, ...extra].some((k) => isSet(env[k]))) return 'maybe';
  return null;
}

// Strip terminal control characters from model text before printing it:
// no escape sequences (title changes, screen clears, clipboard writes).
export function sanitize(s) {
  // eslint-disable-next-line no-control-regex
  return String(s ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)?/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

function passed(v) {
  if (v === true) return true;
  if (typeof v === 'string') return ['true', 'pass', 'passed', 'yes'].includes(v.trim().toLowerCase());
  return false;
}

export async function llmQuestions(llm, diffText, count) {
  const reply = await llm(questionPrompt(diffText, count));
  const data = extractJson(reply);
  const qs = Array.isArray(data?.questions) ? data.questions : null;
  if (!qs) throw new Error('model reply had no "questions" array');
  const clean = qs
    .filter((q) => q && typeof q.q === 'string' && sanitize(q.q).trim())
    .slice(0, count)
    .map((q) => ({ q: sanitize(q.q).trim().slice(0, 400), file: q.file ? sanitize(q.file) : null, expected: sanitize(q.expected || '') }));
  if (!clean.length) throw new Error('model returned no usable questions');
  return clean;
}

export async function llmGrade(llm, diffText, items) {
  const reply = await llm(gradePrompt(diffText, items));
  const data = extractJson(reply);
  if (!Array.isArray(data?.results) || data.results.length < items.length) {
    throw new Error('model reply had no usable "results" array');
  }
  return {
    results: items.map((it, i) => ({
      // An empty answer never passes, whatever the model says.
      pass: it.a.trim() ? passed(data.results[i]?.pass) : false,
      why: sanitize(data.results[i]?.why || '').slice(0, 200),
    })),
    verdict: sanitize(String(data.verdict || '').split('\n')[0]).slice(0, 200),
  };
}

// No-LLM grading: any non-empty answer counts.
export function fallbackGrade(items) {
  const results = items.map((it) => ({ pass: Boolean(it.a.trim()), why: it.a.trim() ? 'answered' : 'no answer' }));
  const n = results.filter((r) => r.pass).length;
  return {
    results,
    verdict: `${n === items.length ? 'All' : `${n}/${items.length}`} answered. No LLM checked them, so any answer counts.`,
  };
}

const SKIP_TEXT = {
  env: 'POPQUIZ_SKIP is set',
  ci: 'CI is set',
  merge: 'merge commit',
  'cherry-pick': 'cherry-pick',
  revert: 'revert',
  rebase: 'rebase in progress',
  'no-tty': 'no terminal to ask in',
  background: 'running in the background, the terminal belongs to another job',
  'tty-lost': 'the terminal was taken by another job mid-quiz',
  killed: 'popquiz was stopped by a signal',
  agent: 'a coding agent is committing',
  idle: 'nobody answered',
  'diff-too-large': 'staged diff is too large to read',
  'no-questions': 'nothing to ask about',
};

/**
 * Run the hook. Returns the process exit code (0 lets the commit through).
 * deps lets tests inject an asker or an llm function.
 */
export async function runHook({ cwd = process.cwd(), env = process.env, deps = {} } = {}) {
  const errOut = deps.stderr || process.stderr;
  const root = repoRoot(cwd, env);
  if (!root) {
    errOut.write('popquiz: not inside a git repository, skipping.\n');
    return 0;
  }

  let config;
  try {
    config = loadConfig(root, env);
  } catch (e) {
    errOut.write(`popquiz: ${e.message}. Skipping the quiz.\n`);
    return 0;
  }
  if (config.mode === 'off') return 0;

  // loadConfig only ever returns a provider chosen on this machine
  // (git config --local popquiz.provider, or POPQUIZ_PROVIDER). A provider
  // suggested by a committed .popquiz.json is mentioned, never used.
  const notes = [];
  if (!config.exists && !env.POPQUIZ_PROVIDER) {
    notes.push('no .popquiz.json in this checkout: built-in questions, nothing sent');
  }
  const suggestion = config.provider === 'none' && config.exists && !config.localProvider && !env.POPQUIZ_PROVIDER
    && config.suggestedProvider !== 'none' ? config.suggestedProvider : null;
  if (suggestion) notes.push(`.popquiz.json suggests provider ${suggestion}; not used until chosen on this machine`);

  const base = { ts: (deps.now ? deps.now() : new Date()).toISOString(), mode: config.mode, branch: currentBranch(root, env) };
  const skip = (reason, extra = {}) => {
    appendLog(root, { ...base, result: 'skipped', reason, ...extra });
    const why = reason === 'tiny-diff'
      ? `${extra.linesChanged} changed line${extra.linesChanged === 1 ? '' : 's'}, under minLines ${config.minLines}`
      : SKIP_TEXT[reason] || reason;
    errOut.write(`popquiz: skipped (${why}).\n`);
    return 0;
  };

  if (isSet(env.POPQUIZ_SKIP)) return skip('env');
  if (isCI(env)) return skip('ci');
  const op = inProgressOperation(root, env);
  if (op) return skip(op);
  const agent = agentStatus(env, config.agentEnv);
  if (agent === 'sure') return skip('agent');

  let rawDiff;
  try {
    rawDiff = stagedDiff(root, env);
  } catch (e) {
    if (/ENOBUFS|maxBuffer/i.test(`${e.code} ${e.message}`)) return skip('diff-too-large');
    throw e;
  }
  const ignore = [...(config.ignoreDefaults ? DEFAULT_IGNORE : ['.popquiz/**', '.popquiz.json']), ...config.ignore];
  const files = filterFiles(parseDiff(rawDiff), ignore);
  const lines = countChangedLines(files);
  const stat = { files: files.length, linesChanged: lines };
  if (lines < config.minLines) return skip('tiny-diff', stat);

  // A background job must not touch the terminal at all (see inForeground).
  if (deps.asker === undefined && env.POPQUIZ_ANSWERS === undefined && process.platform !== 'win32' && !inForeground()) {
    return skip(hasTty() ? 'background' : 'no-tty', stat);
  }

  let asker;
  try {
    asker = deps.asker !== undefined ? deps.asker : makeAsker(env);
  } catch (e) {
    // Bad POPQUIZ_ANSWERS: that's a scripting mistake, not a failed quiz.
    errOut.write(`popquiz: ${e.message}. Skipping the quiz.\n`);
    appendLog(root, { ...base, result: 'skipped', reason: 'bad-answers-env', ...stat });
    return 0;
  }
  if (!asker) return skip('no-tty', stat);

  const c = paint(asker.color);
  const say = (s) => asker.write(s);
  // Another job took the terminal while a question was open (see io.js).
  // The quiz can't finish, so the mode decides: soft lets the commit
  // through, strict blocks it (your changes stay staged; commit again).
  // Not a word more goes to the terminal: it isn't ours any more.
  const terminalLost = () => {
    const blocked = config.mode === 'strict';
    appendLog(root, { ...base, result: 'skipped', reason: 'tty-lost', blocked, ...stat });
    errOut.write(blocked
      ? 'popquiz: the terminal was taken by another job mid-quiz; commit blocked (strict mode). Commit again to retry.\n'
      : `popquiz: skipped (${SKIP_TEXT['tty-lost']}).\n`);
    return blocked ? EXIT_BLOCKED : 0;
  };
  // SIGTERM or SIGHUP to popquiz itself while it writes questions, asks or
  // grades. (Killing the whole job, or closing the terminal, kills git too,
  // so nothing is committed then.) Log it and let the mode decide, as for a
  // lost terminal: strict blocks (exit 3, changes still staged), soft exits
  // the way the signal would have (128 + n), which the hook reports as
  // "stopped by a signal" and lets through. process.exit runs io.js's exit
  // handler, which puts the terminal mode back. SIGKILL can't be caught: the
  // hook lets it through with the same warning in both modes.
  const onSignal = (name, n) => () => {
    const blocked = config.mode === 'strict';
    try { appendLog(root, { ...base, result: 'skipped', reason: 'killed', signal: name, blocked, ...stat }); } catch { /* still exit */ }
    try { say('\n'); } catch { /* terminal gone */ } // off the "> " line
    if (blocked) errOut.write(`popquiz: stopped by ${name} mid-quiz; commit blocked (strict mode). Your changes are still staged: commit again to retry.\n`);
    process.exit(blocked ? EXIT_BLOCKED : 128 + n);
  };
  const onTerm = onSignal('SIGTERM', 15);
  const onHup = onSignal('SIGHUP', 1);
  process.once('SIGTERM', onTerm);
  process.once('SIGHUP', onHup);
  try {
    const provider = deps.llm ? (deps.provider || 'test') : resolveProvider(config.provider, env);
    const llm = deps.llm || makeLlm(provider, { model: config.model, timeoutMs: config.timeoutSeconds * 1000, env });
    // Only the kept files are sent: never ignored files, lockfiles or binaries.
    const { text: diffText } = buildPromptDiff(files, config.maxDiffChars);

    let items;
    let source = 'built-in';
    if (llm) {
      say(c.dim(`popquiz: writing questions with ${PROVIDER_LABEL[provider] || provider}...\n`));
      try {
        items = await llmQuestions(llm, diffText, config.questions);
        source = provider;
      } catch (e) {
        const msg = sanitize(e.message);
        notes.push(`question generation failed (${msg}); used built-in questions`);
        say(c.yellow(`popquiz: ${provider} failed (${msg}). Using built-in questions.\n`));
      }
    }
    if (!items) items = selectQuestions(files, config.questions).map((q) => ({ ...q, expected: '' }));
    if (!items.length) return skip('no-questions', stat);

    const added = files.reduce((n, f) => n + f.added, 0);
    const removed = files.reduce((n, f) => n + f.removed, 0);
    say(`\n${c.bold('popquiz')}: ${items.length} question${items.length > 1 ? 's' : ''} about what you're committing (+${added}/-${removed} in ${files.length} file${files.length > 1 ? 's' : ''}). Press Enter (or type skip) to skip one.\n`);
    if (agent === 'maybe' && asker.interactive) {
      say(c.dim(`popquiz: this looks like an agent's shell. Press any key within ${config.agentWaitSeconds}s or the quiz is skipped.\n`));
    }
    if (suggestion) {
      say(c.dim(`popquiz: this repo suggests ${suggestion} for questions. Nothing is sent until you choose it here: npx popquiz-ai init --provider ${suggestion}\n`));
    }
    say('\n');

    for (let i = 0; i < items.length; i++) {
      say(`${c.cyan(`${i + 1}/${items.length}`)}  ${items[i].q}\n`);
      const a = await asker.ask(c.bold('> '), {
        idleMs: config.answerTimeoutSeconds * 1000,
        firstKeyMs: agent === 'maybe' ? config.agentWaitSeconds * 1000 : 0,
      });
      if (a === null && asker.lost) return terminalLost();
      if (a === null) {
        say('\n');
        return skip(agent === 'maybe' ? 'agent' : 'idle', stat);
      }
      items[i].a = (a ?? '').trim();
      if (/^(skip|s)$/i.test(items[i].a)) items[i].a = '';
      say('\n');
    }

    const answered = items.filter((it) => it.a).length;
    let grade;
    let result;
    if (answered === 0) {
      grade = { results: items.map(() => ({ pass: false, why: 'skipped' })), verdict: 'You skipped every question.' };
      result = 'skipped';
    } else {
      if (llm && source !== 'built-in') {
        say(c.dim('popquiz: checking your answers...\n'));
        try {
          grade = await llmGrade(llm, diffText, items);
        } catch (e) {
          const msg = sanitize(e.message);
          notes.push(`grading failed (${msg}); accepted non-empty answers`);
          say(c.yellow(`popquiz: grading failed (${msg}). Accepting any non-empty answer.\n`));
        }
      }
      if (!grade) grade = fallbackGrade(items);
      const passes = grade.results.filter((r) => r.pass).length;
      result = passes >= Math.min(config.passMark, items.length) ? 'pass' : 'fail';
    }

    const score = grade.results.filter((r) => r.pass).length;
    const blocked = config.mode === 'strict' && result !== 'pass';

    const label = result === 'pass' ? c.green('PASS') : result === 'fail' ? c.red('FAIL') : c.yellow('SKIPPED');
    say(`${label} ${score}/${items.length}  ${grade.verdict || ''}\n`);
    if (result !== 'pass') {
      grade.results.forEach((r, i) => {
        if (!r.pass && r.why && r.why !== 'skipped' && r.why !== 'no answer') say(c.dim(`  Q${i + 1}: ${r.why}\n`));
      });
      if (blocked) {
        say(c.red('popquiz: commit blocked (strict mode). Read `git diff --cached`, then commit again to retry.\n'));
      } else {
        say(c.dim('popquiz: commit allowed (soft mode). Logged to .popquiz/log.jsonl\n'));
      }
    }

    appendLog(root, {
      ...base,
      result,
      score,
      total: items.length,
      blocked,
      provider: source,
      verdict: grade.verdict,
      ...stat,
      questions: items.map((it, i) => ({ q: it.q, a: it.a, pass: grade.results[i].pass, why: grade.results[i].why })),
      ...(notes.length ? { notes } : {}),
    });
    return blocked ? EXIT_BLOCKED : 0;
  } catch (e) {
    // A bug in popquiz should never stop you committing.
    errOut.write(`popquiz: internal error (${e.message}). Letting the commit through.\n`);
    try { appendLog(root, { ...base, result: 'error', error: e.message }); } catch { /* ignore */ }
    return 0;
  } finally {
    process.off('SIGTERM', onTerm);
    process.off('SIGHUP', onHup);
    asker.close();
  }
}

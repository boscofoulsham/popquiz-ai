// The pre-commit flow: decide whether to quiz, ask, grade, log, exit code.

import { loadConfig } from './config.js';
import { parseDiff, filterFiles, countChangedLines, DEFAULT_IGNORE } from './diff.js';
import { selectQuestions } from './questions.js';
import { questionPrompt, gradePrompt, truncateDiff, extractJson } from './prompts.js';
import { resolveProvider, makeLlm } from './llm.js';
import { repoRoot, stagedDiff, inProgressOperation, currentBranch } from './git.js';
import { appendLog } from './log.js';
import { makeAsker, paint } from './io.js';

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

export function isCI(env) {
  const v = env.CI;
  return v !== undefined && v !== '' && v !== '0' && v.toLowerCase() !== 'false';
}

export async function llmQuestions(llm, diffText, count) {
  const reply = await llm(questionPrompt(diffText, count));
  const data = extractJson(reply);
  const qs = Array.isArray(data?.questions) ? data.questions : null;
  if (!qs) throw new Error('model reply had no "questions" array');
  const clean = qs
    .filter((q) => q && typeof q.q === 'string' && q.q.trim())
    .slice(0, count)
    .map((q) => ({ q: q.q.trim(), file: q.file || null, expected: q.expected || '' }));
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
      pass: it.a.trim() ? data.results[i].pass === true : false,
      why: String(data.results[i].why || '').slice(0, 200),
    })),
    verdict: String(data.verdict || '').split('\n')[0].slice(0, 200),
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

  const base = { ts: (deps.now ? deps.now() : new Date()).toISOString(), mode: config.mode, branch: currentBranch(root, env) };
  const skip = (reason, extra = {}) => {
    appendLog(root, { ...base, result: 'skipped', reason, ...extra });
    return 0;
  };

  if (env.POPQUIZ_SKIP && env.POPQUIZ_SKIP !== '0') return skip('env');
  if (isCI(env)) return skip('ci');
  const op = inProgressOperation(root, env);
  if (op) return skip(op);

  const rawDiff = stagedDiff(root, env);
  const files = filterFiles(parseDiff(rawDiff), [...DEFAULT_IGNORE, ...config.ignore]);
  const lines = countChangedLines(files);
  const stat = { files: files.length, linesChanged: lines };
  if (lines < config.minLines) return skip('tiny-diff', stat);

  let asker;
  try {
    asker = deps.asker !== undefined ? deps.asker : makeAsker(env);
  } catch (e) {
    errOut.write(`popquiz: ${e.message}\n`);
    return config.mode === 'strict' ? EXIT_BLOCKED : 0;
  }
  if (!asker) return skip('no-tty', stat);

  const c = paint(asker.color);
  const say = (s) => asker.write(s);
  try {
    const provider = deps.llm ? (deps.provider || 'test') : resolveProvider(config.provider, env);
    const llm = deps.llm || makeLlm(provider, { model: config.model, timeoutMs: config.timeoutSeconds * 1000, env, cwd: root });
    const { text: diffText } = truncateDiff(rawDiff, config.maxDiffChars);
    const notes = [];

    let items;
    let source = 'built-in';
    if (llm) {
      say(c.dim(`popquiz: writing questions with ${PROVIDER_LABEL[provider] || provider}...\n`));
      try {
        items = await llmQuestions(llm, diffText, config.questions);
        source = provider;
      } catch (e) {
        notes.push(`question generation failed (${e.message}); used built-in questions`);
        say(c.yellow(`popquiz: ${provider} failed (${e.message}). Using built-in questions.\n`));
      }
    }
    if (!items) items = selectQuestions(files, config.questions).map((q) => ({ ...q, expected: '' }));
    if (!items.length) return skip('no-questions', stat);

    const added = files.reduce((n, f) => n + f.added, 0);
    const removed = files.reduce((n, f) => n + f.removed, 0);
    say(`\n${c.bold('popquiz')}: ${items.length} question${items.length > 1 ? 's' : ''} about what you're committing (+${added}/-${removed} in ${files.length} file${files.length > 1 ? 's' : ''}). Press Enter (or type skip) to skip one.\n\n`);

    for (let i = 0; i < items.length; i++) {
      say(`${c.cyan(`${i + 1}/${items.length}`)}  ${items[i].q}\n`);
      const a = await asker.ask(c.bold('> '));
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
          notes.push(`grading failed (${e.message}); accepted non-empty answers`);
          say(c.yellow(`popquiz: grading failed (${e.message}). Accepting any non-empty answer.\n`));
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
    asker.close();
  }
}

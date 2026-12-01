import { readFileSync } from 'node:fs';
import { init, uninstall } from './install.js';
import { runHook } from './quiz.js';
import { stats, formatStats } from './stats.js';
import { repoRoot } from './git.js';
import { MODES } from './config.js';
import { PROVIDERS } from './llm.js';

const HELP = `popquiz-ai: answer 3 questions about your staged diff before the commit goes through.

Usage:
  npx popquiz-ai init [--mode soft|strict|off] [--provider auto|claude|codex|anthropic|openai|none]
                      [--hook git|husky|lefthook] [--dry-run]
  npx popquiz-ai run          run the quiz now (this is what the hook calls)
  npx popquiz-ai stats [--json]
  npx popquiz-ai uninstall [--dry-run]

Settings live in .popquiz.json. The log lives in .popquiz/log.jsonl and stays out of git.
Skip once: POPQUIZ_SKIP=1 git commit ...   Skip the hook entirely: git commit --no-verify`;

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const [k, v] = a.slice(2).split('=');
    if (v !== undefined) flags[k] = v;
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
    else flags[k] = true;
  }
  return flags;
}

function version() {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  return pkg.version;
}

export async function main(argv, { cwd = process.cwd(), env = process.env, out = process.stdout, err = process.stderr } = {}) {
  const [cmd, ...rest] = argv;
  const flags = parseFlags(rest);
  const print = (s) => out.write(s + '\n');

  try {
    switch (cmd) {
      case 'init': {
        if (flags.mode && !MODES.includes(flags.mode)) throw new Error(`--mode must be one of ${MODES.join(', ')}`);
        if (flags.provider && flags.provider !== 'auto' && !PROVIDERS.includes(flags.provider)) throw new Error(`--provider must be auto or one of ${PROVIDERS.join(', ')}`);
        if (flags.hook && !['git', 'husky', 'lefthook'].includes(flags.hook)) throw new Error('--hook must be git, husky or lefthook');
        const provider = flags.provider && flags.provider !== 'auto' ? flags.provider : undefined;
        const r = init({ cwd, env, dryRun: Boolean(flags['dry-run']), mode: flags.mode, provider, hook: flags.hook });
        print(`popquiz: ${r.dryRun ? 'would install' : 'installing'} into ${r.root} (${r.manager === 'git' ? 'plain git hook' : r.manager})`);
        for (const s of r.steps) print(`  - ${s}`);
        for (const n of r.notes) print(`  ! ${n}`);
        const where = {
          claude: 'your Claude Code CLI (`claude -p`)',
          codex: 'your Codex CLI (`codex exec`)',
          anthropic: 'the Claude API, using ANTHROPIC_API_KEY',
          openai: 'the OpenAI API, using OPENAI_API_KEY',
          none: 'built-in. No agent CLI or API key found, so questions come from the diff itself and any non-empty answer passes',
        }[r.provider];
        print(`\nQuestions and grading: ${where}.`);
        if (r.provider !== 'none') print('Your staged diff and your answers go there and nowhere else.');
        if (r.dryRun) print('\nDry run: nothing was written. Run again without --dry-run to install.');
        else print('\nDone. Commit as usual. Diffs under 10 changed lines are skipped (minLines in .popquiz.json).');
        return 0;
      }
      case 'uninstall': {
        const r = uninstall({ cwd, env, dryRun: Boolean(flags['dry-run']) });
        if (!r.steps.length) print('popquiz: no popquiz hook found. Nothing to do.');
        for (const s of r.steps) print(`  - ${r.dryRun ? '(dry run) ' : ''}${s}`);
        if (r.kept.length) print(`Kept ${r.kept.join(' and ')} (your settings and log). Delete them yourself if you want.`);
        return 0;
      }
      case 'run':
        return await runHook({ cwd, env, deps: { stderr: err } });
      case 'stats': {
        const root = repoRoot(cwd, env);
        if (!root) throw new Error('not inside a git repository');
        const s = stats(root);
        print(flags.json ? JSON.stringify(s, null, 2) : formatStats(s));
        return 0;
      }
      case '--version':
      case '-v':
        print(version());
        return 0;
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        print(HELP);
        return 0;
      default:
        err.write(`popquiz: unknown command "${cmd}"\n\n${HELP}\n`);
        return 2;
    }
  } catch (e) {
    err.write(`popquiz: ${e.message}\n`);
    return 1;
  }
}

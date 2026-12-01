// Installing and removing the hook. Never overwrites anything:
// - plain git: an existing pre-commit hook is renamed to pre-commit.legacy
//   and our hook runs it first (same chaining approach as the pre-commit
//   framework's "migration mode", see pre_commit/commands/install_uninstall.py:
//   https://github.com/pre-commit/pre-commit/blob/main/pre_commit/commands/install_uninstall.py).
// - husky: we append a marked block to .husky/pre-commit, a plain shell
//   script per https://typicode.github.io/husky/get-started.html
// - lefthook: we append a marked `pre-commit` block to lefthook.yml when it
//   has none; otherwise we print the snippet for you to add.
//   Config names and `interactive`: https://lefthook.dev/configuration/
//   and https://lefthook.dev/configuration/interactive/

import { existsSync, readFileSync, writeFileSync, renameSync, chmodSync, mkdirSync, unlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import { repoRoot, gitPath } from './git.js';
import { CONFIG_FILE, DEFAULTS } from './config.js';
import { detectProvider } from './llm.js';
import { ensureLogDir } from './log.js';

export const MARKER = 'popquiz-ai';
const START = `# ${MARKER} start`;
const END = `# ${MARKER} end`;

// Prefer a local install, then a global one, then npx. Only exit code 3
// (strict mode said no) or 130 (Ctrl-C) stops the commit. Any other failure,
// such as node or npx missing or offline, lets the commit through with a
// warning: popquiz must never be the reason you can't commit.
export const RUNNER = 's=0; '
  + 'if [ -x node_modules/.bin/popquiz-ai ]; then node_modules/.bin/popquiz-ai run || s=$?; '
  + 'elif command -v popquiz-ai >/dev/null 2>&1; then popquiz-ai run || s=$?; '
  + 'else npx --yes popquiz-ai run || s=$?; fi; '
  + 'if [ "$s" = 3 ] || [ "$s" = 130 ]; then exit 1; '
  + 'elif [ "$s" != 0 ]; then echo "popquiz: could not run (exit $s), commit allowed" >&2; fi';

export const LEFTHOOK_FILES = [
  'lefthook.yml', 'lefthook.yaml', '.lefthook.yml', '.lefthook.yaml', '.config/lefthook.yml', '.config/lefthook.yaml',
  'lefthook.toml', '.lefthook.toml', '.config/lefthook.toml',
  'lefthook.json', '.lefthook.json', '.config/lefthook.json',
  'lefthook.jsonc', '.lefthook.jsonc', '.config/lefthook.jsonc',
];

export function gitHookScript() {
  return `#!/bin/sh
# ${MARKER}: quiz on the staged diff before committing.
# Installed by \`npx popquiz-ai init\`. Remove with \`npx popquiz-ai uninstall\`.
# Any hook that was here before is kept as pre-commit.legacy and runs first.
legacy="$(dirname "$0")/pre-commit.legacy"
if [ -x "$legacy" ]; then
  "$legacy" "$@" || exit $?
fi
${RUNNER}
`;
}

export function huskyBlock() {
  return `${START}\n${RUNNER}\n${END}\n`;
}

export function lefthookBlock() {
  return `${START}
pre-commit:
  commands:
    popquiz:
      run: '${RUNNER}'
      interactive: true
${END}
`;
}

export function detectManager(root) {
  const lefthook = LEFTHOOK_FILES.find((f) => existsSync(join(root, f)));
  if (lefthook) return { kind: 'lefthook', file: lefthook };
  if (existsSync(join(root, '.husky'))) return { kind: 'husky', file: '.husky/pre-commit' };
  return { kind: 'git' };
}

export function removeBlock(text) {
  const re = new RegExp(`\\n?${START}\\n[\\s\\S]*?${END}\\n?`, 'g');
  return text.replace(re, '\n').replace(/\n{3,}$/, '\n');
}

// Each planned step is { action, path, describe, apply() }.
function planHook(root, manager, env) {
  const steps = [];
  const notes = [];

  if (manager.kind === 'git') {
    const hooksDir = gitPath('hooks', root, env);
    const hook = join(hooksDir, 'pre-commit');
    const legacy = join(hooksDir, 'pre-commit.legacy');
    const rel = relative(root, hook) || hook;
    if (existsSync(hook)) {
      const cur = readFileSync(hook, 'utf8');
      if (cur.includes(MARKER)) {
        notes.push(`${rel} already runs popquiz. Nothing to do.`);
        return { steps, notes };
      }
      if (existsSync(legacy)) {
        throw new Error(`${rel} exists and so does ${relative(root, legacy)}. Not touching either; add this line to your hook by hand:\n  ${RUNNER}`);
      }
      steps.push({
        describe: `keep your existing hook: ${rel} -> ${relative(root, legacy)} (it still runs first)`,
        apply: () => renameSync(hook, legacy),
      });
    }
    steps.push({
      describe: `write ${rel}`,
      apply: () => {
        mkdirSync(hooksDir, { recursive: true });
        writeFileSync(hook, gitHookScript());
        chmodSync(hook, 0o755);
      },
    });
  }

  if (manager.kind === 'husky') {
    const hook = join(root, '.husky', 'pre-commit');
    if (existsSync(hook) && readFileSync(hook, 'utf8').includes(MARKER)) {
      notes.push('.husky/pre-commit already runs popquiz. Nothing to do.');
      return { steps, notes };
    }
    if (existsSync(hook)) {
      steps.push({
        describe: 'append popquiz to .husky/pre-commit (your existing commands run first)',
        apply: () => {
          const cur = readFileSync(hook, 'utf8');
          writeFileSync(hook, cur + (cur.endsWith('\n') || !cur ? '' : '\n') + huskyBlock());
        },
      });
    } else {
      steps.push({
        describe: 'create .husky/pre-commit',
        apply: () => { writeFileSync(hook, huskyBlock()); chmodSync(hook, 0o755); },
      });
    }
    notes.push('husky runs hooks from .husky/ once `husky` has been set up (the "prepare" script). If commits skip the quiz, run `npx husky`.');
  }

  if (manager.kind === 'lefthook') {
    const p = join(root, manager.file);
    const cur = readFileSync(p, 'utf8');
    const isYaml = /\.ya?ml$/.test(manager.file);
    if (cur.includes(MARKER)) {
      notes.push(`${manager.file} already runs popquiz. Nothing to do.`);
    } else if (isYaml && !/^pre-commit\s*:/m.test(cur)) {
      steps.push({
        describe: `append a pre-commit block to ${manager.file}`,
        apply: () => writeFileSync(p, cur + (cur.endsWith('\n') || !cur ? '' : '\n') + lefthookBlock()),
      });
      notes.push('Run `npx lefthook install` if lefthook is not installed in this clone yet.');
    } else {
      notes.push(`${manager.file} already has a pre-commit section (or isn't YAML), so it was left alone. Add this command to it:\n`
        + `  name: popquiz\n  run: ${RUNNER}\n  interactive: true`);
    }
  }
  return { steps, notes };
}

export function init({ cwd = process.cwd(), env = process.env, dryRun = false, mode, provider, hook } = {}) {
  const root = repoRoot(cwd, env);
  if (!root) throw new Error('not inside a git repository (run `git init` first)');

  const manager = hook ? { kind: hook, file: hook === 'husky' ? '.husky/pre-commit' : LEFTHOOK_FILES.find((f) => existsSync(join(root, f))) } : detectManager(root);
  if (manager.kind === 'lefthook' && !manager.file) throw new Error('--hook lefthook given but no lefthook config file found');
  if (manager.kind === 'husky' && !existsSync(join(root, '.husky'))) throw new Error('--hook husky given but there is no .husky/ directory');

  const { steps, notes } = planHook(root, manager, env);

  const cfgPath = join(root, CONFIG_FILE);
  const chosenProvider = provider || detectProvider(env);
  if (!existsSync(cfgPath)) {
    const cfg = {
      mode: mode || DEFAULTS.mode,
      provider: chosenProvider,
      questions: DEFAULTS.questions,
      passMark: DEFAULTS.passMark,
      minLines: DEFAULTS.minLines,
    };
    steps.push({ describe: `write ${CONFIG_FILE} (mode: ${cfg.mode}, provider: ${cfg.provider})`, apply: () => writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n') });
  } else {
    notes.push(`${CONFIG_FILE} already exists, left as is.`);
  }
  if (!existsSync(join(root, '.popquiz', '.gitignore'))) {
    steps.push({ describe: 'create .popquiz/ for the local log (it ignores itself, your .gitignore is not touched)', apply: () => ensureLogDir(root) });
  }

  if (!dryRun) for (const s of steps) s.apply();
  return { root, manager: manager.kind, steps: steps.map((s) => s.describe), notes, provider: chosenProvider, dryRun };
}

export function uninstall({ cwd = process.cwd(), env = process.env, dryRun = false } = {}) {
  const root = repoRoot(cwd, env);
  if (!root) throw new Error('not inside a git repository');
  const steps = [];

  const hooksDir = gitPath('hooks', root, env);
  const hook = join(hooksDir, 'pre-commit');
  const legacy = join(hooksDir, 'pre-commit.legacy');
  if (existsSync(hook) && readFileSync(hook, 'utf8').includes(`${MARKER}: quiz on the staged diff`)) {
    if (existsSync(legacy)) {
      steps.push({ describe: `restore ${relative(root, legacy)} -> ${relative(root, hook)}`, apply: () => renameSync(legacy, hook) });
    } else {
      steps.push({ describe: `remove ${relative(root, hook)}`, apply: () => unlinkSync(hook) });
    }
  }

  const husky = join(root, '.husky', 'pre-commit');
  if (existsSync(husky)) {
    const cur = readFileSync(husky, 'utf8');
    if (cur.includes(START)) {
      const next = removeBlock(cur);
      if (!next.trim()) steps.push({ describe: 'remove .husky/pre-commit (it only ran popquiz)', apply: () => unlinkSync(husky) });
      else steps.push({ describe: 'remove the popquiz block from .husky/pre-commit', apply: () => writeFileSync(husky, next.replace(/^\n+/, '')) });
    }
  }

  for (const f of LEFTHOOK_FILES) {
    const p = join(root, f);
    if (!existsSync(p)) continue;
    const cur = readFileSync(p, 'utf8');
    if (cur.includes(START)) {
      steps.push({ describe: `remove the popquiz block from ${f}`, apply: () => writeFileSync(p, removeBlock(cur).replace(/^\n+/, '')) });
    }
  }

  if (!dryRun) for (const s of steps) s.apply();
  return { root, steps: steps.map((s) => s.describe), dryRun, kept: [CONFIG_FILE, '.popquiz/'].filter((x) => existsSync(join(root, x))) };
}

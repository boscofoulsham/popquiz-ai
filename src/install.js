// Installing and removing the hook. Never overwrites anything:
// - plain git: an existing pre-commit hook is renamed to
//   pre-commit.popquiz-prev and our hook runs it first. The name is ours
//   alone: the pre-commit framework uses pre-commit.legacy for the same
//   trick (pre_commit/commands/install_uninstall.py,
//   https://github.com/pre-commit/pre-commit/blob/main/pre_commit/commands/install_uninstall.py),
//   so sharing that name made the two tools run each other forever.
//   If the existing hook IS the pre-commit framework's, we don't chain at all
//   and print a `repo: local` entry for .pre-commit-config.yaml instead.
// - husky: we add a marked block to .husky/pre-commit, a plain shell
//   script per https://typicode.github.io/husky/get-started.html
// - lefthook: we append a marked `pre-commit` block to lefthook.yml when it
//   has none; otherwise we print the snippet for you to add.
//   Config names and `interactive`: https://lefthook.dev/configuration/
//   and https://lefthook.dev/configuration/interactive/
// - uninstall removes only what we wrote, byte for byte. If you edited our
//   hook or block, it is left alone and you're told what to remove.

import { existsSync, readFileSync, writeFileSync, renameSync, chmodSync, mkdirSync, unlinkSync, lstatSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { repoRoot, gitPath, git } from './git.js';
import { CONFIG_FILE, DEFAULTS, MODES, LOCAL_KEY, localProvider } from './config.js';
import { detectProvider, which } from './llm.js';
import { ensureLogDir } from './log.js';

export const MARKER = 'popquiz-ai';
export const PREV = 'pre-commit.popquiz-prev';
const START = `# ${MARKER} start`;
const END = `# ${MARKER} end`;

export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// Prefer the project's own install, then a global one, then npx pinned to
// this version (no "latest from npm" on each commit). The npx fallback gets
// NPX_WAIT seconds to find or fetch the package (a black-holed registry
// would otherwise hold the commit for minutes), then runs it offline from
// npm's cache, so the quiz itself has no time limit.
// Only exit code 3 (strict mode said no, including popquiz itself being sent
// SIGTERM or SIGHUP in strict mode) or 130 (Ctrl-C) stops the commit.
// Any other failure, such as node or npx missing or offline, or popquiz
// killed by a signal (128 + n: soft mode, or SIGKILL), lets the commit
// through with a warning: popquiz must never be the reason you can't commit.
// No single quotes in here: it is pasted inside single-quoted YAML and sh -c.
export const NPX_WAIT = 8;
export function runner(version = VERSION) {
  return 's=0; '
    + 'if [ -x node_modules/.bin/popquiz-ai ]; then node_modules/.bin/popquiz-ai run || s=$?; '
    + 'elif command -v popquiz-ai >/dev/null 2>&1; then popquiz-ai run || s=$?; '
    + `else npx --yes --prefer-offline popquiz-ai@${version} --version >/dev/null 2>&1 </dev/null & p=$!; i=0; `
    + `while kill -0 $p 2>/dev/null && [ $i -lt ${NPX_WAIT * 10} ]; do sleep 0.1; i=$((i+1)); done; `
    + 'if kill -0 $p 2>/dev/null; then kill $p 2>/dev/null; wait $p 2>/dev/null; s=124; '
    + `elif wait $p; then npm_config_offline=true npx --yes popquiz-ai@${version} run || s=$?; else s=127; fi; fi; `
    + 'if [ "$s" = 3 ] || [ "$s" = 130 ]; then exit 1; '
    + 'elif [ "$s" -gt 128 ]; then echo "popquiz: stopped by a signal (exit $s), commit allowed" >&2; '
    + 'elif [ "$s" != 0 ]; then echo "popquiz: could not run (exit $s), commit allowed" >&2; fi';
}
export const RUNNER = runner();

export const LEFTHOOK_FILES = [
  'lefthook.yml', 'lefthook.yaml', '.lefthook.yml', '.lefthook.yaml', '.config/lefthook.yml', '.config/lefthook.yaml',
  'lefthook.toml', '.lefthook.toml', '.config/lefthook.toml',
  'lefthook.json', '.lefthook.json', '.config/lefthook.json',
  'lefthook.jsonc', '.lefthook.jsonc', '.config/lefthook.jsonc',
];

export function gitHookScript(version = VERSION) {
  return `#!/bin/sh
# ${MARKER}: quiz on the staged diff before committing.
# Installed by \`npx popquiz-ai init\`. Remove with \`npx popquiz-ai uninstall\`.
# A hook that was here before is kept as ${PREV} and runs first.
# POPQUIZ_HOOK_RUNNING stops this hook from ever running itself again
# (for example if another tool renames it and chains back to it).
if [ -n "$POPQUIZ_HOOK_RUNNING" ]; then exit 0; fi
POPQUIZ_HOOK_RUNNING=1
export POPQUIZ_HOOK_RUNNING
prev="$(dirname "$0")/${PREV}"
if [ -x "$prev" ] && ! [ "$prev" -ef "$0" ]; then
  "$prev" "$@" || exit $?
fi
${runner(version)}
`;
}

export function huskyBlock(version = VERSION) {
  return `${START}\n${runner(version)}\n${END}\n`;
}

export function lefthookBlock(version = VERSION) {
  return `${START}
pre-commit:
  commands:
    popquiz:
      run: '${runner(version)}'
      interactive: true
${END}
`;
}

// For repos managed by the pre-commit framework (https://pre-commit.com).
// The entry runs the same shell runner as the git hook, so popquiz failing
// to start lets the commit through, and only a strict-mode fail blocks it.
// YAML single-quoted scalar: inner single quotes are doubled.
export function preCommitSnippet(version = VERSION) {
  const entry = `sh -c '${runner(version)}'`.replace(/'/g, "''");
  return `  - repo: local
    hooks:
      - id: popquiz
        name: popquiz
        entry: '${entry}'
        language: system
        pass_filenames: false
        always_run: true
        stages: [pre-commit]`;
}

// For a lefthook config that already has a pre-commit section: both the
// `commands:` map form and the lefthook 1.10+ `jobs:` list form, ready to
// paste as printed (no editing), with the run value single-quoted so the
// YAML stays valid. The indentation follows the existing config when it has
// a jobs:/commands: entry under pre-commit:, else lefthook's own style.
export function lefthookSnippet(version = VERSION, existing = '') {
  const run = `'${runner(version)}'`;
  const job = lefthookIndent(existing, 'jobs') || { lead: '    ', step: 2 };
  const cmd = lefthookIndent(existing, 'commands') || { lead: '    ', step: 2 };
  const jobBody = ' '.repeat(job.lead.length + 2);
  const cmdBody = ' '.repeat(cmd.lead.length + cmd.step);
  return `If your pre-commit: section uses jobs: (lefthook 1.10+), paste this item into the list as is:
${job.lead}- name: popquiz
${jobBody}run: ${run}
${jobBody}interactive: true
If it uses commands:, paste this under commands: as is:
${cmd.lead}popquiz:
${cmdBody}run: ${run}
${cmdBody}interactive: true`;
}

// The indentation of the first entry under `pre-commit:` -> `<key>:` in a
// lefthook YAML file: { lead, step } where lead is the spaces before the
// entry ("- " for a list item excluded) and step is how much deeper it sits
// than <key>:. null when there is no such entry.
function lefthookIndent(yml, key) {
  const lines = yml.split(/\r?\n/);
  const top = lines.findIndex((l) => /^pre-commit\s*:\s*(#.*)?$/.test(l));
  if (top < 0) return null;
  const ind = (l) => l.match(/^ */)[0].length;
  const blank = (l) => /^\s*(#.*)?$/.test(l);
  let k = -1;
  for (let i = top + 1; i < lines.length && (blank(lines[i]) || ind(lines[i]) > 0); i++) {
    if (new RegExp(`^ +${key}\\s*:\\s*(#.*)?$`).test(lines[i])) { k = i; break; }
  }
  if (k < 0) return null;
  const base = ind(lines[k]);
  for (let i = k + 1; i < lines.length; i++) {
    const l = lines[i];
    if (blank(l)) continue;
    const n = ind(l);
    const item = /^ *- /.test(l);
    if (n > base || (key === 'jobs' && n === base && item)) return { lead: ' '.repeat(n), step: n - base || 2 };
    return null;
  }
  return null;
}

// "Already runs popquiz": the hook calls `popquiz-ai ... run`, not just
// mentions the name somewhere.
export const RUNS_POPQUIZ = /popquiz-ai(@[\w.+-]+)?\s+run\b/;

// Same text whatever version wrote it, so uninstall recognises older hooks.
const normalize = (s) => s.replace(/popquiz-ai@[\w.+-]+/g, 'popquiz-ai@V');
const isOurScript = (s) => normalize(s) === normalize(gitHookScript());

function lexists(p) {
  try { lstatSync(p); return true; } catch { return false; }
}

function readMaybe(p) {
  try { return readFileSync(p, 'utf8'); } catch { return null; } // dangling link, unreadable
}

export function detectManager(root) {
  const lefthook = LEFTHOOK_FILES.find((f) => existsSync(join(root, f)));
  if (lefthook) return { kind: 'lefthook', file: lefthook };
  if (existsSync(join(root, '.husky'))) return { kind: 'husky', file: '.husky/pre-commit' };
  return { kind: 'git' };
}

function real(p) {
  try { return realpathSync(p); } catch { return p; }
}

// A hooks dir outside this repo (a global core.hooksPath) is shared by
// every repo that uses it.
export function hooksDirIsShared(root, env) {
  const hooksDir = real(gitPath('hooks', root, env));
  const common = real(resolve(root, git(['rev-parse', '--git-common-dir'], root, env).trim()));
  const inside = (d) => hooksDir === d || hooksDir.startsWith(d + sep);
  return !(inside(real(root)) || inside(common));
}

function planHook(root, manager, env, { sharedHooks }) {
  const steps = [];
  const notes = [];

  if (manager.kind === 'git') {
    const hooksDir = gitPath('hooks', root, env);
    const hook = join(hooksDir, 'pre-commit');
    const prev = join(hooksDir, PREV);
    const rel = relative(root, hook).startsWith('..') ? hook : relative(root, hook);

    if (hooksDirIsShared(root, env)) {
      if (!sharedHooks) {
        throw new Error(`core.hooksPath points to ${hooksDir}, which is shared by every repo that uses it, not just this one. `
          + 'popquiz would run on every commit in all of them. Nothing was written. '
          + 'If that is what you want, run init again with --shared-hooks.');
      }
      notes.push(`Installed into the shared hooks dir ${hooksDir}: every repo using it now runs popquiz. `
        + 'Repos without a .popquiz.json get built-in questions and send nothing anywhere.');
    }

    if (lexists(hook)) {
      const cur = readMaybe(hook);
      if (cur !== null && RUNS_POPQUIZ.test(cur)) {
        notes.push(`${rel} already runs popquiz. Nothing to do.`);
        return { steps, notes };
      }
      if (cur !== null && /File generated by pre-commit/.test(cur)) {
        // `pre-commit install` after popquiz moves our hook to
        // pre-commit.legacy and runs it from there ("migration mode").
        const pcLegacy = readMaybe(join(hooksDir, 'pre-commit.legacy'));
        if (pcLegacy !== null && RUNS_POPQUIZ.test(pcLegacy)) {
          notes.push('popquiz already runs here: the pre-commit framework chains to it from pre-commit.legacy (its "migration mode"). '
            + 'Nothing to do. Do not also add a popquiz entry to .pre-commit-config.yaml, or every commit is quizzed twice.');
          return { steps, notes };
        }
        const pcCfg = readMaybe(join(root, '.pre-commit-config.yaml'));
        if (pcCfg !== null && /popquiz-ai/.test(pcCfg)) {
          notes.push('.pre-commit-config.yaml already has a popquiz entry. Nothing to do.');
          return { steps, notes };
        }
        notes.push('This repo uses the pre-commit framework (pre-commit.com), so popquiz did not touch its hook. '
          + `Add this to the repos: list in .pre-commit-config.yaml, then run \`pre-commit install\`:\n${preCommitSnippet()}`);
        return { steps, notes, preCommitFramework: true };
      }
      if (lexists(prev)) {
        throw new Error(`${rel} exists and so does ${relative(root, prev)}. Not touching either; add this line to your hook by hand:\n  ${RUNNER}`);
      }
      steps.push({
        describe: `keep your existing hook: ${rel} -> ${PREV} (it still runs first)`,
        apply: () => renameSync(hook, prev), // renames a symlink itself, never its target
      });
    }
    if (existsSync(join(root, '.pre-commit-config.yaml'))) {
      notes.push('Found .pre-commit-config.yaml. If you run `pre-commit install` later, popquiz keeps working (pre-commit chains to it), '
        + `but the cleaner setup is a local hook:\n${preCommitSnippet()}`);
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
    const cur = existsSync(hook) ? readFileSync(hook, 'utf8') : null;
    if (cur !== null && RUNS_POPQUIZ.test(cur)) {
      notes.push('.husky/pre-commit already runs popquiz. Nothing to do.');
      return { steps, notes };
    }
    if (cur !== null) {
      // A hook ending in `exit 0` would never reach a block added after it.
      const m = cur.match(/(^|\n)([ \t]*exit\b[^\n]*\n?)\s*$/);
      if (m) {
        const at = m.index + m[1].length;
        steps.push({
          describe: 'add popquiz to .husky/pre-commit, before its final `exit` line',
          apply: () => writeFileSync(hook, cur.slice(0, at) + huskyBlock() + cur.slice(at)),
        });
        notes.push('.husky/pre-commit ends with an `exit` line, so the popquiz block went just above it (after your other commands).');
      } else {
        steps.push({
          describe: 'append popquiz to .husky/pre-commit (your existing commands run first)',
          apply: () => writeFileSync(hook, cur + (cur.endsWith('\n') || !cur ? '' : '\n') + huskyBlock()),
        });
      }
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
    if (RUNS_POPQUIZ.test(cur)) {
      notes.push(`${manager.file} already runs popquiz. Nothing to do.`);
    } else if (isYaml && !/^pre-commit\s*:/m.test(cur)) {
      steps.push({
        describe: `append a pre-commit block to ${manager.file}`,
        apply: () => writeFileSync(p, cur + (cur.endsWith('\n') || !cur ? '' : '\n') + lefthookBlock()),
      });
      notes.push('Run `npx lefthook install` if lefthook is not installed in this clone yet.');
    } else {
      notes.push(`${manager.file} already has a pre-commit section (or isn't YAML), so it was left alone. Add popquiz to it yourself.\n${lefthookSnippet(VERSION, cur)}`);
    }
  }
  return { steps, notes };
}

function readConfig(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

export function init({ cwd = process.cwd(), env = process.env, dryRun = false, mode, provider, hook, sharedHooks = false } = {}) {
  const root = repoRoot(cwd, env);
  if (!root) throw new Error('not inside a git repository (run `git init` first)');
  if (mode && !MODES.includes(mode)) throw new Error(`mode must be one of ${MODES.join(', ')}`);

  const manager = hook ? { kind: hook, file: hook === 'husky' ? '.husky/pre-commit' : LEFTHOOK_FILES.find((f) => existsSync(join(root, f))) } : detectManager(root);
  if (manager.kind === 'lefthook' && !manager.file) throw new Error('--hook lefthook given but no lefthook config file found');
  if (manager.kind === 'husky' && !existsSync(join(root, '.husky'))) throw new Error('--hook husky given but there is no .husky/ directory');

  const { steps, notes } = planHook(root, manager, env, { sharedHooks });

  // Settings. Where code goes is decided on this machine only:
  // --provider is saved with `git config --local popquiz.provider`, outside
  // the work tree, so nobody can opt you in by committing .popquiz.json.
  // The file's "provider" is just a suggestion for the team.
  const cfgPath = join(root, CONFIG_FILE);
  let effective;
  let suggested = 'none';
  if (!existsSync(cfgPath)) {
    const cfg = {
      mode: mode || DEFAULTS.mode,
      provider: provider || 'none',
      questions: DEFAULTS.questions,
      passMark: DEFAULTS.passMark,
      minLines: DEFAULTS.minLines,
    };
    effective = { ...cfg };
    steps.push({ describe: `write ${CONFIG_FILE} (mode: ${cfg.mode}, suggested provider: ${cfg.provider})`, apply: () => writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n') });
  } else {
    const cur = readConfig(cfgPath);
    if (!cur) throw new Error(`${CONFIG_FILE} is not valid JSON; fix it and run init again`);
    suggested = typeof cur.provider === 'string' ? cur.provider : 'none';
    const changes = {};
    if (mode && mode !== (cur.mode || DEFAULTS.mode)) changes.mode = mode;
    effective = { ...DEFAULTS, ...cur, ...changes };
    if (Object.keys(changes).length) {
      const desc = Object.entries(changes).map(([k, v]) => `${k}: ${cur[k] ?? DEFAULTS[k]} -> ${v}`).join(', ');
      steps.push({ describe: `update ${CONFIG_FILE} (${desc}; other settings kept)`, apply: () => writeFileSync(cfgPath, JSON.stringify({ ...cur, ...changes }, null, 2) + '\n') });
    } else {
      notes.push(`${CONFIG_FILE} already exists and is kept as is (mode: ${effective.mode}, suggested provider: ${suggested}).`);
    }
  }

  const local = localProvider(root, env);
  if (provider) {
    if (provider !== local) {
      steps.push({
        describe: `choose provider ${provider} for this clone (git config --local ${LOCAL_KEY} ${provider})`,
        apply: () => git(['config', '--local', LOCAL_KEY, provider], root, env),
      });
    }
    effective.provider = provider;
  } else {
    effective.provider = local || 'none';
    if (!local && suggested !== 'none') {
      notes.push(`.popquiz.json suggests provider ${suggested}, but nothing is sent until you choose it on this machine: npx popquiz-ai init --provider ${suggested}`);
    }
  }

  if (!existsSync(join(root, '.popquiz', '.gitignore'))) {
    steps.push({ describe: 'create .popquiz/ for the local log (it ignores itself, your .gitignore is not touched)', apply: () => ensureLogDir(root) });
  }

  // `npm i -D popquiz-ai` in a repo that doesn't ignore node_modules/ means
  // `git add -A` commits the whole dependency tree.
  if (existsSync(join(root, 'node_modules'))) {
    let ignored = true;
    try { git(['check-ignore', '-q', 'node_modules'], root, env); } catch { ignored = false; }
    if (!ignored) notes.push('node_modules/ is not in .gitignore, so `git add -A` would commit it. Add a line `node_modules/` to .gitignore.');
  }

  const detected = detectProvider(env);
  if (effective.provider === 'none' && suggested === 'none' && detected !== 'none') {
    notes.push(`Found ${detected === 'claude' || detected === 'codex' ? `the ${detected} CLI` : `${detected === 'anthropic' ? 'ANTHROPIC' : 'OPENAI'}_API_KEY`}. `
      + `To have it write and grade the questions (your staged diff is then sent to it), run: npx popquiz-ai init --provider ${detected}`);
  }
  if (effective.provider === 'claude') {
    notes.push('Check that `claude -p` works on this machine (try: echo hi | claude -p). If it fails, every quiz falls back to built-in questions.');
  }
  if (effective.provider === 'codex') {
    notes.push('Check that `codex exec` works on this machine (try: echo hi | codex exec -). If it fails, every quiz falls back to built-in questions.');
  }
  if ((effective.provider === 'claude' || effective.provider === 'codex') && !which(effective.provider, env)) {
    notes.push(`${effective.provider} is not on PATH right now; until it is, quizzes use built-in questions.`);
  }

  if (!dryRun) for (const s of steps) s.apply();
  return { root, manager: manager.kind, steps: steps.map((s) => s.describe), notes, provider: effective.provider, mode: effective.mode, minLines: effective.minLines, dryRun };
}

// Remove exactly the block we wrote (any version of it) from text, or
// return null if it isn't there unchanged.
function removeExact(text, makeBlock) {
  const TOKEN = 'VERSIONTOKEN0';
  const pattern = makeBlock(TOKEN).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').split(TOKEN).join('[\\w.+-]+');
  const m = new RegExp(pattern).exec(text);
  if (!m) return null;
  return text.slice(0, m.index) + text.slice(m.index + m[0].length);
}

export function uninstall({ cwd = process.cwd(), env = process.env, dryRun = false } = {}) {
  const root = repoRoot(cwd, env);
  if (!root) throw new Error('not inside a git repository');
  const steps = [];
  const notes = [];

  const rel = (p) => (relative(root, p).startsWith('..') ? p : relative(root, p));
  // Look in the active hooks dir and in .git/hooks (husky and others point
  // core.hooksPath elsewhere, leaving our old hook behind in .git/hooks).
  const dirs = [...new Set([
    gitPath('hooks', root, env),
    resolve(root, git(['rev-parse', '--git-common-dir'], root, env).trim(), 'hooks'),
  ].map(real))];
  for (const hooksDir of dirs) {
    const hook = join(hooksDir, 'pre-commit');
    const prev = join(hooksDir, PREV);
    let prevHandled = false;
    const cur = lexists(hook) ? readMaybe(hook) : null;
    if (cur !== null && cur.includes(`${MARKER}: quiz on the staged diff`)) {
      prevHandled = true;
      if (!isOurScript(cur)) {
        notes.push(`${rel(hook)} has been edited since popquiz installed it, so it was left alone. `
          + `Remove the popquiz lines from it yourself${lexists(prev) ? `, and the hook you had before is in ${rel(prev)}` : ''}.`);
      } else if (lexists(prev)) {
        steps.push({ describe: `restore ${rel(prev)} -> ${rel(hook)}`, apply: () => renameSync(prev, hook) });
      } else {
        steps.push({ describe: `remove ${rel(hook)}`, apply: () => unlinkSync(hook) });
      }
    }
    // Other hook tools that move an existing hook aside: the pre-commit
    // framework (pre-commit.legacy, which it still runs) and lefthook
    // (pre-commit.old, which it puts back on `lefthook uninstall`).
    for (const [name, who] of [['pre-commit.legacy', "the pre-commit framework's chained hook"], ['pre-commit.old', "lefthook's saved hook"]]) {
      const moved = join(hooksDir, name);
      const text = lexists(moved) ? readMaybe(moved) : null;
      if (text === null || !isOurScript(text)) continue;
      prevHandled = true;
      if (lexists(prev)) {
        steps.push({ describe: `restore ${rel(prev)} -> ${rel(moved)} (${who})`, apply: () => renameSync(prev, moved) });
      } else {
        steps.push({ describe: `remove ${rel(moved)} (popquiz, as ${who})`, apply: () => unlinkSync(moved) });
      }
    }
    // popquiz's hook is gone (deleted by hand, overwritten by another tool)
    // but the hook you had before is still parked here.
    if (!prevHandled && lexists(prev)) {
      if (!lexists(hook)) {
        steps.push({ describe: `restore your earlier hook ${rel(prev)} -> ${rel(hook)}`, apply: () => renameSync(prev, hook) });
      } else {
        notes.push(`Your earlier pre-commit hook is still in ${rel(prev)}, and ${rel(hook)} now belongs to something else, so neither was touched. `
          + `If you want the earlier hook back, move ${rel(prev)} to ${rel(hook)} yourself.`);
      }
    }
  }

  const blockFiles = [['.husky/pre-commit', huskyBlock], ...LEFTHOOK_FILES.map((f) => [f, lefthookBlock])];
  for (const [f, make] of blockFiles) {
    const p = join(root, f);
    if (!existsSync(p)) continue;
    const text = readFileSync(p, 'utf8');
    if (!text.includes(START)) continue;
    const next = removeExact(text, make);
    if (next === null) {
      notes.push(`${f}: the popquiz block was edited, so it was left alone. Delete the lines between "${START}" and "${END}" yourself.`);
    } else if (f === '.husky/pre-commit' && !next.trim()) {
      steps.push({ describe: 'remove .husky/pre-commit (it only ran popquiz)', apply: () => unlinkSync(p) });
    } else {
      steps.push({ describe: `remove the popquiz block from ${f}`, apply: () => writeFileSync(p, next) });
    }
  }

  if (!dryRun) for (const s of steps) s.apply();
  return { root, steps: steps.map((s) => s.describe), notes, dryRun, kept: [CONFIG_FILE, '.popquiz/'].filter((x) => existsSync(join(root, x))), localProvider: localProvider(root, env) };
}

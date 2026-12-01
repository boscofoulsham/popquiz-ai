import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export function git(args, cwd, env = process.env) {
  return execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function repoRoot(cwd, env) {
  try {
    return git(['rev-parse', '--show-toplevel'], cwd, env).trim();
  } catch {
    return null;
  }
}

// `git rev-parse --git-path <name>` honours core.hooksPath for "hooks" and
// worktrees for everything else. https://git-scm.com/docs/git-rev-parse
export function gitPath(name, cwd, env) {
  return resolve(cwd, git(['rev-parse', '--git-path', name], cwd, env).trim());
}

// The staged diff. Inside a hook git exports GIT_INDEX_FILE (e.g. for
// `git commit -a` or `git commit <paths>`), and we inherit it, so this is
// exactly what is about to be committed.
// core.quotePath=false keeps non-ASCII paths readable; explicit prefixes
// override diff.noprefix / diff.mnemonicPrefix from the user's git config.
export function stagedDiff(cwd, env) {
  return git(['-c', 'core.quotePath=false', 'diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv',
    '--find-renames', '--src-prefix=a/', '--dst-prefix=b/', '-U3'], cwd, env);
}

export function currentBranch(cwd, env) {
  try {
    return git(['symbolic-ref', '--short', '-q', 'HEAD'], cwd, env).trim() || null;
  } catch {
    return null;
  }
}

// Commits that replay or combine existing work rather than add new code.
export function inProgressOperation(cwd, env) {
  if (existsSync(gitPath('MERGE_HEAD', cwd, env))) return 'merge';
  if (existsSync(gitPath('CHERRY_PICK_HEAD', cwd, env))) return 'cherry-pick';
  if (existsSync(gitPath('REVERT_HEAD', cwd, env))) return 'revert';
  if (existsSync(gitPath('rebase-merge', cwd, env)) || existsSync(gitPath('rebase-apply', cwd, env))) return 'rebase';
  return null;
}

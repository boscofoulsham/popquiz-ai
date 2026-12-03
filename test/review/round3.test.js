// Independent review, round 3: attacks on the round-2 fixes.
// Tests named "round3 FINDING" fail on purpose until the builder fixes them;
// every other test here should pass.
//
// Optional tools (tests skip without them): util-linux `script`, python3
// 3.11+, `pre-commit`, and husky / lefthook
// binaries on PATH or in the dir named by POPQUIZ_HOOK_TOOLS (for example
// node_modules/.bin of a scratch `npm i husky lefthook simple-git-hooks`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { writeFileSync, readFileSync, chmodSync, existsSync, symlinkSync, readdirSync } from 'node:fs';
import { tmp, ROOT, NEW_CART, BASE_CART } from '../helpers.js';
import { NPX_WAIT, VERSION } from '../../src/install.js';
import { project, cli, cleanEnv, makeRepo, write, git, linkLocalInstall, commitSync, commitAsync, readJsonl } from './rhelpers.js';
import { startRegistry } from './fixtures/mock-registry.mjs';

const ANSWERS = JSON.stringify(['returns the cart unchanged', 'merges the quantities', 'calls applyDiscount']);
const ORIGINAL = '#!/bin/sh\necho ORIGINAL-HOOK-RAN >&2\n';
const has = (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`]).status === 0;
const hasScript = has('script') && process.platform === 'linux';
const pyOk = spawnSync('python3', ['-I', '-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)']).status === 0;
const hasPreCommit = has('pre-commit');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logOf = (repo) => readJsonl(join(repo, '.popquiz/log.jsonl'));

function toolDir(name) {
  const d = process.env.POPQUIZ_HOOK_TOOLS;
  if (d && existsSync(join(d, name))) return d;
  const r = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' });
  return r.status === 0 ? dirname(r.stdout.trim()) : null;
}

function repoWithChange(env, { local = true } = {}) {
  const repo = makeRepo(env);
  if (local) linkLocalInstall(repo);
  else write(repo, '.gitignore', 'node_modules/\n');
  write(repo, 'src/cart.js', BASE_CART);
  git(repo, ['add', '-A'], env);
  git(repo, ['commit', '-q', '-m', 'base'], env);
  write(repo, 'src/cart.js', NEW_CART);
  git(repo, ['add', 'src/cart.js'], env);
  return repo;
}

// ---------------------------------------------------------------------------
// R2-M3: the npx fallback with the real npm, against a local registry
// ---------------------------------------------------------------------------

// An env whose PATH has node, npm and npx but no popquiz-ai anywhere, and a
// private npm cache pointed at `registry`.
function npxEnv(registry) {
  const { env, bin } = cleanEnv();
  for (const t of ['npm', 'npx']) symlinkSync(join(dirname(process.execPath), t), join(bin, t));
  env.npm_config_registry = registry;
  env.npm_config_cache = join(env.HOME, '.npm');
  env.npm_config_update_notifier = 'false';
  env.npm_config_audit = 'false';
  env.npm_config_fund = 'false';
  return env;
}

function packTarball() {
  const dir = tmp('pq-r3-pack-');
  const r = spawnSync('npm', ['pack', '--silent', '--pack-destination', dir], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return join(dir, r.stdout.trim().split('\n').pop());
}

test('round3: npx fallback with the real npm: the quiz runs when the registry answers, and again from cache once it is gone', async () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const reg = await startRegistry({ mode: 'serve', tgz: packTarball(), pkg });
  const env = npxEnv(reg.url);
  const repo = repoWithChange(env, { local: false });
  assert.equal(cli(['init'], repo, env).status, 0);
  // R4-L4: this test is about the fetch-then-cache path, not the hook's
  // NPX_WAIT limit (the black-hole test below covers that). On a loaded
  // machine a cold `npx` start can take longer than NPX_WAIT, so give the
  // installed hook a 60 s wait here. The product's hook is unchanged.
  const hookPath = join(repo, '.git/hooks/pre-commit');
  const hook = readFileSync(hookPath, 'utf8');
  const limit = `[ $i -lt ${NPX_WAIT * 10} ]`;
  assert.equal(hook.split(limit).length, 2, 'the hook has one NPX_WAIT loop');
  writeFileSync(hookPath, hook.replace(limit, '[ $i -lt 600 ]'));
  let r = await commitAsync(repo, { ...env, POPQUIZ_ANSWERS: ANSWERS }, ['-q', '-m', 'one'], { timeoutMs: 120000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /PASS/, r.stderr);
  assert.ok(reg.hits() >= 2, 'packument and tarball fetched');
  await reg.close();
  write(repo, 'src/more.js', Array.from({ length: 15 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n');
  git(repo, ['add', '-A'], env);
  r = await commitAsync(repo, { ...env, POPQUIZ_ANSWERS: ANSWERS }, ['-q', '-m', 'two'], { timeoutMs: 120000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /PASS/, `registry gone: should run from npm's cache\n${r.stderr}`);
  assert.equal(logOf(repo).filter((e) => e.result === 'pass').length, 2);
});

test('round3: npx fallback against a registry that never answers lets the commit through within NPX_WAIT, with no npx left running', async () => {
  const reg = await startRegistry({ mode: 'blackhole' });
  try {
    const env = npxEnv(reg.url);
    const repo = repoWithChange(env, { local: false });
    assert.equal(cli(['init'], repo, env).status, 0);
    const r = await commitAsync(repo, { ...env, POPQUIZ_ANSWERS: ANSWERS }, ['-q', '-m', 'one'], { timeoutMs: 60000 });
    assert.ok(!r.timedOut, 'commit still running after 60 s');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /could not run \(exit 124\), commit allowed/);
    assert.ok(r.ms < NPX_WAIT * 1000 + 5000, `took ${r.ms} ms`);
    await sleep(500);
    const ps = spawnSync('ps', ['-eo', 'args='], { encoding: 'utf8' }).stdout;
    assert.ok(!ps.split('\n').some((l) => l.includes(`popquiz-ai@${VERSION}`) && l.includes(env.HOME)), 'an npx process is still running');
  } finally { await reg.close(); }
});

// ---------------------------------------------------------------------------
// R2-M4: lefthook snippets, pasted the way the output says, with real lefthook
// ---------------------------------------------------------------------------

function lefthookRepo(yml) {
  const { env } = cleanEnv();
  env.PATH = `${toolDir('lefthook')}:${env.PATH}`;
  const repo = repoWithChange(env);
  write(repo, 'lefthook.yml', yml);
  assert.equal(spawnSync('lefthook', ['install'], { cwd: repo, env }).status, 0);
  const out = cli(['init', '--provider', 'none'], repo, env).stdout;
  return { env, repo, out: out.split('\n') };
}

test('round3: the lefthook `commands:` snippet, pasted as printed under an existing commands: map, runs popquiz once', { skip: !toolDir('lefthook') && 'lefthook not available' }, () => {
  const { env, repo, out } = lefthookRepo('pre-commit:\n  commands:\n    lint:\n      run: echo LINT-RAN >&2\n');
  const at = out.findIndex((l) => /^ {4}popquiz:$/.test(l));
  assert.ok(at > 0, out.join('\n'));
  write(repo, 'lefthook.yml', readFileSync(join(repo, 'lefthook.yml'), 'utf8') + out.slice(at, at + 3).join('\n') + '\n');
  const r = commitSync(repo, { ...env, POPQUIZ_ANSWERS: ANSWERS });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout + r.stderr, /LINT-RAN/);
  assert.equal(logOf(repo).length, 1);
});

test('round3 FINDING (low): the lefthook `jobs:` snippet, edited exactly as the output says ("put \\"- \\" before name:"), breaks every commit', { skip: !toolDir('lefthook') && 'lefthook not available' }, () => {
  const { env, repo, out } = lefthookRepo('pre-commit:\n  jobs:\n    - name: lint\n      run: echo LINT-RAN >&2\n');
  const at = out.findIndex((l) => /^\s*(- )?name: popquiz$/.test(l));
  assert.ok(at > 0, out.join('\n'));
  // Do exactly what the output says: add "- " only if it still asks for that.
  const edit = /put "- " before name:/.test(out.join('\n'));
  const pasted = [edit ? out[at].replace('name:', '- name:') : out[at], out[at + 1], out[at + 2]];
  write(repo, 'lefthook.yml', readFileSync(join(repo, 'lefthook.yml'), 'utf8') + pasted.join('\n') + '\n');
  const r = commitSync(repo, { ...env, POPQUIZ_ANSWERS: ANSWERS });
  // Observed with lefthook 2.2.4: "Error: yaml: line 2: did not find expected
  // key", exit 1, for every commit. The printed lines are indented 6 spaces,
  // so the "- " lands two columns too deep. Printing the item ready to paste
  // ("    - name: popquiz" / "      run: ..." / "      interactive: true")
  // avoids the guesswork.
  assert.equal(r.status, 0, `commit failed after following the printed instruction:\n${r.stderr}\n${pasted.join('\n').slice(0, 200)}`);
});

// ---------------------------------------------------------------------------
// R2-M5: uninstall after other hook tools took over, with the real tools
// ---------------------------------------------------------------------------

test('round3: original hook -> popquiz -> `lefthook install` -> popquiz uninstall -> `lefthook uninstall` gives the original hook back byte for byte', { skip: !toolDir('lefthook') && 'lefthook not available' }, () => {
  const { env } = cleanEnv();
  env.PATH = `${toolDir('lefthook')}:${env.PATH}`;
  const repo = repoWithChange(env);
  const hook = join(repo, '.git/hooks/pre-commit');
  writeFileSync(hook, ORIGINAL);
  chmodSync(hook, 0o755);
  assert.equal(cli(['init', '--provider', 'none'], repo, env).status, 0);
  write(repo, 'lefthook.yml', 'pre-commit:\n  commands:\n    lint:\n      run: echo LINT-RAN\n');
  assert.equal(spawnSync('lefthook', ['install'], { cwd: repo, env }).status, 0);
  assert.ok(existsSync(join(repo, '.git/hooks/pre-commit.old')), 'lefthook moved the existing hook to pre-commit.old');
  const u = cli(['uninstall'], repo, env);
  assert.equal(u.status, 0, u.stdout + u.stderr);
  assert.equal(spawnSync('lefthook', ['uninstall'], { cwd: repo, env }).status, 0);
  assert.equal(readFileSync(hook, 'utf8'), ORIGINAL);
  assert.ok(!readdirSync(join(repo, '.git/hooks')).some((f) => f.includes('popquiz')));
});

test('round3: original hook -> popquiz -> husky takes over core.hooksPath -> popquiz uninstall restores .git/hooks/pre-commit and leaves husky alone', { skip: !toolDir('husky') && 'husky not available' }, () => {
  const { env } = cleanEnv();
  env.PATH = `${toolDir('husky')}:${env.PATH}`;
  const repo = repoWithChange(env);
  const hook = join(repo, '.git/hooks/pre-commit');
  writeFileSync(hook, ORIGINAL);
  chmodSync(hook, 0o755);
  assert.equal(cli(['init', '--provider', 'none'], repo, env).status, 0);
  assert.equal(spawnSync('husky', [], { cwd: repo, env }).status, 0); // sets core.hooksPath=.husky/_
  write(repo, '.husky/pre-commit', 'echo HUSKY-RAN >&2\n');
  const huskyHook = readFileSync(join(repo, '.husky/pre-commit'), 'utf8');
  const huskyInternal = readFileSync(join(repo, '.husky/_/pre-commit'), 'utf8');
  const u = cli(['uninstall'], repo, env);
  assert.equal(u.status, 0, u.stdout + u.stderr);
  assert.equal(readFileSync(hook, 'utf8'), ORIGINAL);
  assert.equal(readFileSync(join(repo, '.husky/pre-commit'), 'utf8'), huskyHook);
  assert.equal(readFileSync(join(repo, '.husky/_/pre-commit'), 'utf8'), huskyInternal);
  assert.equal(git(repo, ['config', 'core.hooksPath'], env).trim(), '.husky/_');
});

// ---------------------------------------------------------------------------
// R2-H1: only a choice made on this machine, for this clone, sends code
// ---------------------------------------------------------------------------

test('round3: a GLOBAL git config popquiz.provider does not opt a clone in; only --local does', () => {
  const p = project({ agent: true, provider: 'none' });
  git(p.repo, ['config', '--global', 'popquiz.provider', 'claude'], p.env);
  write(p.repo, 'src/cart.js', NEW_CART);
  git(p.repo, ['add', 'src/cart.js'], p.env);
  const r = commitSync(p.repo, { ...p.env, POPQUIZ_ANSWERS: ANSWERS });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(p.calls().length, 0, 'sent with only a global setting');
});

test('round3: `init --provider none` after `--provider claude` stops sending at once', () => {
  const p = project({ agent: true }); // chose claude
  assert.equal(cli(['init', '--provider', 'none'], p.repo, p.env).status, 0);
  write(p.repo, 'src/cart.js', NEW_CART);
  git(p.repo, ['add', 'src/cart.js'], p.env);
  const r = commitSync(p.repo, { ...p.env, POPQUIZ_ANSWERS: ANSWERS });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(p.calls().length, 0);
  assert.equal(git(p.repo, ['config', '--local', 'popquiz.provider'], p.env).trim(), 'none');
});

test('round3: a local choice holds in a linked worktree that has .popquiz.json (positive control)', () => {
  const p = project({ agent: true });
  const wt = join(tmp('pq-r3-wt-'), 'w');
  git(p.repo, ['worktree', 'add', '-q', '-b', 'w', wt], p.env);
  linkLocalInstall(wt);
  write(wt, 'src/cart.js', NEW_CART);
  git(wt, ['add', 'src/cart.js'], p.env);
  const r = commitSync(wt, { ...p.env, POPQUIZ_ANSWERS: ANSWERS });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(p.calls().length, 2, 'questions + grading through the chosen provider');
});

test('round3 FINDING (low): `--help` still says setting the provider in .popquiz.json sends code; since R2-H1 it never does', () => {
  const { env } = cleanEnv();
  const h = cli(['--help'], tmp('pq-r3-help-'), env).stdout;
  assert.doesNotMatch(h, /or set it in \.popquiz\.json/, h);
});

// ---------------------------------------------------------------------------
// R2-H2: background jobs. The race guard (SIGTTOU/SIGTTIN handlers)
// ---------------------------------------------------------------------------

const RACE_PY = `
import os, sys, signal, time, subprocess
signal.signal(signal.SIGTTOU, signal.SIG_IGN)
fd = os.open('/dev/tty', os.O_RDWR)
me = os.getpgrp()
log = open(sys.argv[2], 'w')
child = subprocess.Popen([sys.argv[3], sys.argv[1]], process_group=0, stdin=subprocess.DEVNULL, stdout=log, stderr=log)
os.tcsetpgrp(fd, child.pid)   # the commit's job owns the terminal
time.sleep(1.5)               # popquiz checks the foreground, sets raw mode, asks
os.tcsetpgrp(fd, me)          # the terminal goes to another job
try:
    child.wait(timeout=8)
    print('EXITED', child.returncode)
except subprocess.TimeoutExpired:
    st = open('/proc/%d/stat' % child.pid).read().rsplit(')', 1)[1].split()[0]
    print('STUCK', st)
    child.kill()
`;

test('round3 FINDING (low): if the terminal moves to another job while popquiz is asking, closing the prompt spins forever instead of finishing', { skip: !(hasScript && pyOk) && 'needs script + python3.11' }, () => {
  const dir = tmp('pq-r3-race-');
  writeFileSync(join(dir, 'race.py'), RACE_PY);
  writeFileSync(join(dir, 'child.mjs'), `import { terminalAsker } from ${JSON.stringify(join(ROOT, 'src/io.js'))};
const a = terminalAsker({});
if (!a) { console.error('NO-ASKER'); process.exit(5); }
const v = await a.ask('> ', { idleMs: 2000 }); // nobody types: times out
console.error('ANSWER', JSON.stringify(v));
a.close();                                     // restores the terminal mode
console.error('CLOSED');
process.exit(0);
`);
  const r = spawnSync('script', ['-qec', `python3 -I ${dir}/race.py ${dir}/child.mjs ${dir}/child.log ${process.execPath}`, '/dev/null'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 40000 });
  const childLog = readFileSync(join(dir, 'child.log'), 'utf8');
  // Observed: "STUCK R" (running, not stopped). The idle timeout fires, then
  // close() turns raw mode off with tcsetattr from a background process
  // group; the kernel sends SIGTTOU, the no-op handler from io.js catches
  // it, tcsetattr fails with EINTR and libuv retries forever. Without the
  // handler the job would be stopped (state T) instead. Either way the commit
  // never finishes. Fix: check inForeground() again before close()/setRawMode
  // and skip the terminal reset when in the background.
  assert.match(r.stdout, /EXITED 0/, `terminal asker did not finish: ${r.stdout.trim()} / child: ${childLog.trim()}`);
});

// ---------------------------------------------------------------------------
// R2-M2: the pre-commit framework entry, success and strict paths
// ---------------------------------------------------------------------------

function preCommitRepo(mode) {
  const { env } = cleanEnv();
  env.PATH = `${env.PATH}:/usr/local/bin`;
  const repo = repoWithChange(env);
  write(repo, '.pre-commit-config.yaml', 'repos:\n- repo: local\n  hooks:\n  - id: ok\n    name: ok\n    entry: "true"\n    language: system\n');
  assert.equal(spawnSync('pre-commit', ['install'], { cwd: repo, env }).status, 0);
  const out = cli(['init', '--provider', 'none', '--mode', mode], repo, env).stdout;
  const at = out.split('\n').findIndex((l) => /- repo: local/.test(l));
  assert.ok(at >= 0, out);
  const snippet = out.split('\n').slice(at, at + 8).map((l) => l.replace(/^ {2}/, '')).join('\n');
  write(repo, '.pre-commit-config.yaml', readFileSync(join(repo, '.pre-commit-config.yaml'), 'utf8') + snippet + '\n');
  git(repo, ['add', '.pre-commit-config.yaml', '.popquiz.json'], env);
  return { env, repo };
}

test('round3: the printed pre-commit framework entry, pasted into the config, quizzes once and lets a passing commit through', { skip: !hasPreCommit && 'pre-commit not installed' }, () => {
  const { env, repo } = preCommitRepo('soft');
  const r = commitSync(repo, { ...env, POPQUIZ_ANSWERS: ANSWERS });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(logOf(repo).length, 1);
  assert.equal(logOf(repo)[0].result, 'pass');
});

test('round3: the printed pre-commit framework entry blocks a failed quiz in strict mode', { skip: !hasPreCommit && 'pre-commit not installed' }, () => {
  const { env, repo } = preCommitRepo('strict');
  const before = git(repo, ['rev-parse', 'HEAD'], env);
  const r = commitSync(repo, { ...env, POPQUIZ_ANSWERS: '["","",""]' });
  assert.notEqual(r.status, 0, 'strict fail should block');
  assert.equal(git(repo, ['rev-parse', 'HEAD'], env), before);
  assert.equal(logOf(repo).at(-1).blocked, true);
});

// ---------------------------------------------------------------------------
// Settings bounds from a cloned config
// ---------------------------------------------------------------------------

test('round3: hostile numbers in a committed .popquiz.json are clamped', async () => {
  const { loadConfig } = await import('../../src/config.js');
  const { env } = cleanEnv();
  const repo = makeRepo(env);
  write(repo, '.popquiz.json', JSON.stringify({ timeoutSeconds: -5, answerTimeoutSeconds: '1e9', agentWaitSeconds: 1e12, questions: 1000, passMark: 99, maxDiffChars: 1e12, minLines: 'abc' }));
  const c = loadConfig(repo, env);
  assert.equal(c.timeoutSeconds, 90);
  assert.ok(c.answerTimeoutSeconds >= 10 && c.answerTimeoutSeconds <= 600);
  assert.equal(c.agentWaitSeconds, 60);
  assert.equal(c.questions, 5);
  assert.equal(c.maxDiffChars, 200000);
  assert.equal(c.minLines, 10);
});

// ---------------------------------------------------------------------------
// Project rules (AGENT-RULES.md rule 4, 3 Dec 2026)
// ---------------------------------------------------------------------------

test('round3 FINDING (medium): engines and the CI matrix follow the Node 22+ rule (engines ">=22", CI node [22, 24])', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  assert.equal(pkg.engines?.node, '>=22', `engines.node is "${pkg.engines?.node}"`);
  assert.match(ci, /node:\s*\[\s*22\s*,\s*24\s*\]/, 'CI matrix is not [22, 24]');
});


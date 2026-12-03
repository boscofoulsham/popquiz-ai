// Real-terminal tests for the round-4 review findings (R4-M1, R4-L2, R4-L3).
// Each test starts an interactive bash with job control in a real
// pseudo-terminal (Python's pty.fork) and types keys the way a person
// does: Ctrl-Z, `fg`, `bg`, Ctrl-C, Ctrl-D. Every `git commit` runs with
// `2>/dev/null`, so Node's own exit-time terminal reset (which only acts
// when stderr is the terminal) can't hide a mode popquiz failed to restore.
//
// Needs Linux, bash and python3 (skipped otherwise).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { writeFileSync, readFileSync } from 'node:fs';
import { init } from '../src/install.js';
import { tmp, cleanEnv, repoWithStagedChange, write, git, linkLocalInstall, readJsonl } from './helpers.js';

const which = (cmd) => { try { return execFileSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).trim(); } catch { return ''; } };
const PY = which('python3');
const canPty = process.platform === 'linux' && Boolean(which('bash')) && Boolean(PY);
const skip = !canPty && 'needs Linux, bash and python3';

// Steps: ["expect", regex, secs] waits for new output matching regex;
// ["send", text]; ["sleep", secs]; ["signal", "SIGTERM", text] signals
// every process in bash's session whose command line contains text.
// Prints DONE, or TIMEOUT and FAILED. The transcript goes to argv[2].
const DRIVER_PY = `
import os, pty, sys, time, select, json, re, signal
steps = json.load(open(sys.argv[1]))
env = dict(os.environ, PS1='PQ$ ', TERM='xterm', PROMPT_COMMAND='')
pid, fd = pty.fork()
if pid == 0:
    os.execvpe('bash', ['bash', '--norc', '--noprofile', '-i'], env)
buf = b''
seen = 0
def pump(t):
    global buf
    r, _, _ = select.select([fd], [], [], t)
    if r:
        try:
            buf += os.read(fd, 65536)
        except OSError:
            return False
    return True
def in_session(text):
    out = []
    for d in os.listdir('/proc'):
        if not d.isdigit():
            continue
        try:
            stat = open('/proc/%s/stat' % d).read()
            sid = int(stat.rsplit(')', 1)[1].split()[3])
            cmd = open('/proc/%s/cmdline' % d, 'rb').read().replace(b'\\0', b' ').decode()
        except OSError:
            continue
        if sid == pid and text in cmd:
            out.append(int(d))
    return out
ok = True
for st in steps:
    if st[0] == 'send':
        os.write(fd, st[1].encode())
    elif st[0] == 'sleep':
        end = time.time() + st[1]
        while time.time() < end:
            pump(end - time.time())
    elif st[0] == 'signal':
        pids = in_session(st[2])
        if not pids:
            print('NO PROCESS matching', repr(st[2]))
            ok = False
        for p in pids:
            os.kill(p, getattr(signal, st[1]))
    elif st[0] == 'expect':
        rx = re.compile(st[1].encode())
        end = time.time() + st[2]
        while True:
            m = rx.search(buf, seen)
            if m:
                seen = m.end()
                break
            if time.time() > end or not pump(min(0.2, max(0, end - time.time()))):
                print('TIMEOUT waiting for', repr(st[1]))
                ok = False
                break
    if not ok:
        break
os.write(fd, b'\\x03exit\\n')
end = time.time() + 3
while time.time() < end and pump(0.2):
    pass
open(sys.argv[2], 'wb').write(buf)
# Hang up on anything still running in the session (a stuck quiz).
for p in in_session(''):
    try:
        os.kill(p, signal.SIGKILL)
    except OSError:
        pass
print('DONE' if ok else 'FAILED')
`;

const PROMPT = ['expect', 'PQ\\$ ', 15];
const sh = (cmd) => [['send', `${cmd}\r`], PROMPT];
// readline (re)drawing the answer prompt: clear the line, then "> ".
const ANSWER_PROMPT = ['expect', '\x1b\\[0J(\x1b\\[1m)?> ', 10];
// A question is open: its number, then the answer prompt.
const question = (n) => [['expect', `${n}/3`, 30], ANSWER_PROMPT];
const COMMIT = 'git commit -q -m quiz 2>/dev/null';

// A repo with a staged change and the real hook installed (init + a local
// install, as the README's Quickstart does), in a clean environment.
function setup(config) {
  const { env } = cleanEnv();
  const repo = repoWithStagedChange(env);
  linkLocalInstall(repo);
  init({ cwd: repo, env });
  write(repo, '.popquiz.json', JSON.stringify(config));
  const dir = tmp('pq-term-');
  writeFileSync(join(dir, 'drive.py'), DRIVER_PY);
  return { env, repo, dir, head: git(repo, ['rev-parse', 'HEAD'], env).trim() };
}

function drive({ env, repo, dir }, steps) {
  writeFileSync(join(dir, 'steps.json'), JSON.stringify([PROMPT, ...sh(`cd ${JSON.stringify(repo)}`), ...sh(`stty -g > ${JSON.stringify(join(dir, 'mode.0'))}`), ...steps]));
  const r = spawnSync(PY, ['-I', join(dir, 'drive.py'), join(dir, 'steps.json'), join(dir, 'transcript')], { cwd: dir, env, encoding: 'utf8', timeout: 120000 });
  let transcript = '';
  try { transcript = readFileSync(join(dir, 'transcript'), 'latin1'); } catch { /* none */ }
  // Strip escape sequences so a failure message is readable.
  const plain = transcript.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '');
  assert.match(r.stdout, /DONE/, `driver: ${r.stdout}${r.stderr}\n--- terminal ---\n${plain.slice(-3000)}`);
  return plain;
}

// The terminal mode bash saw before the commit, compared with a later one.
function sameMode(dir, label) {
  const before = readFileSync(join(dir, 'mode.0'), 'utf8').trim();
  const now = readFileSync(join(dir, `mode.${label}`), 'utf8').trim();
  assert.ok(before.length > 10, 'stty -g gave a mode');
  assert.equal(now, before, `terminal mode after ${label} is not the one from before the commit`);
}
const saveMode = (dir, label) => sh(`stty -g > ${JSON.stringify(join(dir, `mode.${label}`))}`);
const status = (label) => [['send', `echo RC-${label}=$?\r`], ['expect', `RC-${label}=\\d+`, 10], PROMPT];
const rc = (out, label) => Number(out.match(new RegExp(`RC-${label}=(\\d+)`))[1]);

test('R4-M1: Ctrl-Z mid-question stops the whole commit; `fg` brings the question back, typing works, and the answer timer does not run while stopped (strict mode)', { skip }, () => {
  // answerTimeoutSeconds is 10 (the minimum) and the job stays stopped for
  // 11 s. If the timer kept running, `fg` would end in "nobody answered",
  // which lets a strict commit through unanswered.
  const t = setup({ mode: 'strict', answerTimeoutSeconds: 10 });
  const out = drive(t, [
    ['send', `${COMMIT}\r`], ...question(1),
    ['send', 'returns the '], ['sleep', 0.3],
    ['send', '\x1a'], // Ctrl-Z
    ['expect', 'Stopped', 10], PROMPT, // the shell has the terminal back
    ...sh('jobs -l'),
    ['sleep', 11],
    ['send', 'fg\r'], ['expect', 'returns the ', 10], // prompt and typed text redrawn
    ['send', 'cart unchanged\r'], ...question(2),
    ['send', 'merges the quantities\r'], ...question(3),
    ['send', 'calls applyDiscount\r'], PROMPT,
    ...status('fg'), ...saveMode(t.dir, 'fg'),
  ]);
  assert.match(out, /Stopped +git commit/, 'the whole job (git, not just popquiz) is stopped');
  assert.doesNotMatch(out, /nobody answered/);
  assert.match(out, /PASS 3\/3/);
  assert.equal(rc(out, 'fg'), 0);
  const [e] = readJsonl(join(t.repo, '.popquiz/log.jsonl'));
  assert.equal(e.result, 'pass');
  assert.equal(e.questions[0].a, 'returns the cart unchanged');
  assert.notEqual(git(t.repo, ['rev-parse', 'HEAD'], t.env).trim(), t.head, 'the commit was made');
  sameMode(t.dir, 'fg');
});

test('R4-M1: after Ctrl-Z and `fg`, Ctrl-C still cancels the commit; after Ctrl-Z and `bg`, strict mode blocks it as tty-lost', { skip }, () => {
  const t = setup({ mode: 'strict' });
  const out = drive(t, [
    ['send', `${COMMIT}\r`], ...question(1),
    ['send', '\x1a'], ['expect', 'Stopped', 10], PROMPT,
    ['send', 'fg\r'], ANSWER_PROMPT, // raw mode is back on before the redraw
    ['send', '\x03'], // Ctrl-C
    ['expect', 'commit cancelled', 10], PROMPT,
    ...status('int'), ...saveMode(t.dir, 'int'),
    ['send', `${COMMIT}\r`], ...question(1),
    ['send', '\x1a'], ['expect', 'Stopped', 10], PROMPT,
    ...sh('bg'),
    ['send', 'wait %1\r'], PROMPT, // `wait` is bounded: the open question gives up within 0.5 s
    ...status('bg'), ...saveMode(t.dir, 'bg'),
  ]);
  assert.equal(rc(out, 'int'), 1, 'Ctrl-C after fg cancels the commit');
  assert.equal(rc(out, 'bg'), 1, 'strict blocks a quiz whose terminal was lost to bg');
  assert.equal(git(t.repo, ['rev-parse', 'HEAD'], t.env).trim(), t.head, 'no commit was made');
  assert.match(git(t.repo, ['diff', '--cached', '--name-only'], t.env), /src\/cart\.js/, 'the change is still staged');
  const log = readJsonl(join(t.repo, '.popquiz/log.jsonl'));
  assert.equal(log.length, 1, 'Ctrl-C logs nothing; the bg run logs once');
  assert.equal(log[0].reason, 'tty-lost');
  assert.equal(log[0].blocked, true);
  sameMode(t.dir, 'int');
  sameMode(t.dir, 'bg');
});

test('R4-L3/R4-L2: the terminal mode is put back after a quiz that ends normally, with Ctrl-C, with Ctrl-D, and on SIGTERM (stderr not on the terminal)', { skip }, () => {
  const t = setup({ mode: 'soft' });
  const undo = sh('git reset -q --soft HEAD~1'); // the same change staged again
  const out = drive(t, [
    // Answered normally (close() restores the mode).
    ['send', `${COMMIT}\r`], ...question(1),
    ['send', 'a\r'], ...question(2), ['send', 'b\r'], ...question(3), ['send', 'c\r'], PROMPT,
    ...status('ok'), ...saveMode(t.dir, 'ok'), ...undo,
    // Ctrl-C (the SIGINT handler closes, then exits).
    ['send', `${COMMIT}\r`], ...question(1), ['send', '\x03'], ['expect', 'commit cancelled', 10], PROMPT,
    ...status('int'), ...saveMode(t.dir, 'int'),
    // Ctrl-D (every question skipped; soft lets it through).
    ['send', `${COMMIT}\r`], ...question(1), ['send', '\x04'], PROMPT,
    ...status('eof'), ...saveMode(t.dir, 'eof'), ...undo,
    // SIGTERM to popquiz mid-question (only the exit handler restores).
    ['send', `${COMMIT}\r`], ...question(1), ['signal', 'SIGTERM', 'popquiz-ai run'], PROMPT,
    ...saveMode(t.dir, 'term'),
  ]);
  assert.equal(rc(out, 'ok'), 0);
  assert.equal(rc(out, 'int'), 1);
  assert.equal(rc(out, 'eof'), 0);
  for (const label of ['ok', 'int', 'eof', 'term']) sameMode(t.dir, label);
});

// R5-L1: after Ctrl-Z and `bg`, popquiz must not read the terminal at all.
// If libuv's read were still armed, the next key typed into the shell would
// stop the whole commit again with SIGTTIN ("Stopped (tty input)") until
// `fg`. Keys go in one at a time, 40 ms apart, as a person types.
test('R5-L1: after Ctrl-Z and `bg`, typing the next command does not stop the commit again; soft mode commits by itself', { skip }, () => {
  const t = setup({ mode: 'soft' });
  const typing = [...'echo TYPED$((40+2))'].flatMap((ch) => [['send', ch], ['sleep', 0.04]]);
  const out = drive(t, [
    ['send', `${COMMIT}\r`], ...question(1),
    ['send', '\x1a'], ['expect', 'Stopped', 10], PROMPT,
    ['send', 'bg\r'], ...typing, ['send', '\r'], ['expect', 'TYPED42', 10], PROMPT,
    ['sleep', 2],
    ...sh('jobs -l'),
  ]);
  assert.doesNotMatch(out, /tty input/, 'the commit was stopped by a terminal read');
  assert.notEqual(git(t.repo, ['rev-parse', 'HEAD'], t.env).trim(), t.head, 'the commit finished by itself');
  const [e] = readJsonl(join(t.repo, '.popquiz/log.jsonl'));
  assert.equal(e.reason, 'tty-lost');
  assert.equal(e.blocked, false);
});

// R5-L3 (N6): in an orphaned process group (here: `script`, which runs the
// commit in its own session with no job-control shell) Linux drops the
// SIGTSTP, so no SIGCONT ever comes. The 1 s fallback must resume the
// question: raw mode, prompt, reading and the answer timer.
const hasScript = Boolean(which('script'));
test('R5-L3: Ctrl-Z where the stop is dropped (orphaned group under `script`): the question resumes after 1 s and the answers commit', { skip: skip || (!hasScript && 'needs util-linux script') }, () => {
  const t = setup({ mode: 'strict', answerTimeoutSeconds: 10 });
  const out = drive(t, [
    ['send', 'script -qec "git commit -q -m quiz" /dev/null\r'], ...question(1),
    ['send', 'returns the '], ['sleep', 0.3],
    ['send', '\x1a'], ['sleep', 1.5],
    ['expect', 'returns the ', 10], // redrawn by the fallback
    ['send', 'cart unchanged\r'], ...question(2),
    ['send', 'merges the quantities\r'], ...question(3),
    ['send', 'calls applyDiscount\r'], PROMPT,
    ...status('orphan'),
  ]);
  assert.doesNotMatch(out, /Stopped/);
  assert.match(out, /PASS 3\/3/);
  assert.equal(rc(out, 'orphan'), 0);
  assert.equal(readJsonl(join(t.repo, '.popquiz/log.jsonl'))[0].questions[0].a, 'returns the cart unchanged');
  assert.notEqual(git(t.repo, ['rev-parse', 'HEAD'], t.env).trim(), t.head, 'the commit was made');
});

// R5-L2 in a real terminal: SIGTERM to popquiz mid-question in strict mode
// blocks, and the message starts on its own line (not after "> ").
test('R5-L2: SIGTERM to popquiz mid-question in strict mode blocks the commit with a clear message on its own line, and the terminal mode comes back', { skip }, () => {
  const t = setup({ mode: 'strict' });
  const out = drive(t, [
    ['send', 'git commit -q -m quiz\r'], ...question(1),
    ['signal', 'SIGTERM', 'popquiz-ai run'],
    ['expect', 'commit blocked', 10], PROMPT,
    ...status('term'), ...saveMode(t.dir, 'term'),
  ]);
  assert.match(out, /\npopquiz: stopped by SIGTERM mid-quiz; commit blocked \(strict mode\)/);
  assert.equal(rc(out, 'term'), 1);
  assert.equal(git(t.repo, ['rev-parse', 'HEAD'], t.env).trim(), t.head);
  assert.match(git(t.repo, ['diff', '--cached', '--name-only'], t.env), /src\/cart\.js/);
  const [e] = readJsonl(join(t.repo, '.popquiz/log.jsonl'));
  assert.deepEqual([e.reason, e.signal, e.blocked], ['killed', 'SIGTERM', true]);
  sameMode(t.dir, 'term');
});

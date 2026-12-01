// Talking to the person at the keyboard.
//
// Git runs pre-commit with stdin not connected to your terminal, so we open
// /dev/tty directly (the same approach lefthook's `interactive` option uses:
// https://lefthook.dev/configuration/interactive/). If there is no terminal
// (GUI git clients, agents committing for you, cron), we return null and the
// quiz is skipped and logged.

import { openSync, closeSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import tty from 'node:tty';
import readline from 'node:readline';

export function scriptedAsker(json, out = process.stderr) {
  let answers;
  try {
    answers = JSON.parse(json);
  } catch {
    throw new Error('POPQUIZ_ANSWERS must be a JSON array of strings');
  }
  if (!Array.isArray(answers)) throw new Error('POPQUIZ_ANSWERS must be a JSON array of strings');
  let i = 0;
  return {
    interactive: false,
    color: false,
    write: (s) => out.write(s),
    ask: async (prompt) => {
      const a = answers[i++];
      const text = a == null ? '' : String(a);
      out.write(prompt + text + '\n');
      return text;
    },
    close: () => {},
  };
}

// Are we in the terminal's foreground process group? A commit run from a
// background job that still owns the terminal (`git gui &`, an IDE started
// with `&`) is not: touching /dev/tty there gets the whole job stopped with
// SIGTTOU/SIGTTIN, and a stopped process can't even time out.
// Linux: /proc/self/stat fields pgrp (5) and tpgid (8), see proc(5).
// Elsewhere: `ps -o tpgid=,pgid=`. Returns false when there is no
// controlling terminal, true when we can't tell.
export function inForeground(pid = process.pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const pgrp = Number(f[2]);
    const tpgid = Number(f[5]);
    return tpgid > 0 && tpgid === pgrp;
  } catch { /* no /proc: macOS, BSD */ }
  try {
    const [tpgid, pgid] = execFileSync('ps', ['-o', 'tpgid=,pgid=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim().split(/\s+/).map(Number);
    if (!Number.isFinite(tpgid) || !Number.isFinite(pgid)) return true;
    return tpgid > 0 && tpgid === pgid;
  } catch {
    return true;
  }
}

// ask(prompt, { idleMs, firstKeyMs }) resolves to the typed line, '' after
// Ctrl-D (and for every later question), or null when nobody typed for
// idleMs, or pressed any key within firstKeyMs (used when an agent session
// is suspected). null means "nobody is there": the quiz is skipped.
export function terminalAsker(env = process.env) {
  if (process.platform === 'win32') return null;
  if (!inForeground()) return null;
  // If we ever race into the background, don't let the kernel stop us.
  process.on('SIGTTOU', () => {});
  process.on('SIGTTIN', () => {});
  let rfd;
  let wfd;
  try {
    rfd = openSync('/dev/tty', 'r');
    wfd = openSync('/dev/tty', 'w');
  } catch {
    if (rfd !== undefined) closeSync(rfd);
    return null;
  }
  if (!tty.isatty(rfd)) {
    closeSync(rfd);
    closeSync(wfd);
    return null;
  }
  const input = new tty.ReadStream(rfd);
  const output = new tty.WriteStream(wfd);
  const rl = readline.createInterface({ input, output, terminal: true });
  let pending = null;
  let closed = false;
  let typedEver = false;
  rl.on('SIGINT', () => {
    output.write('\npopquiz: aborted, commit cancelled.\n');
    rl.close();
    input.destroy();
    output.destroy();
    process.exit(130);
  });
  rl.on('close', () => {
    // Ctrl-D: this question and every later one count as skipped.
    closed = true;
    if (pending) { const p = pending; pending = null; p(''); }
  });
  return {
    interactive: true,
    color: !env.NO_COLOR && output.hasColors?.(),
    write: (s) => output.write(s),
    ask: (prompt, { idleMs = 0, firstKeyMs = 0 } = {}) => new Promise((resolve) => {
      if (closed) { resolve(''); return; }
      const ac = new AbortController();
      let timer = null;
      let settled = false;
      const done = (v) => {
        if (settled) return;
        settled = true;
        pending = null;
        clearTimeout(timer);
        input.off('data', onData);
        resolve(v);
      };
      const arm = (ms) => {
        clearTimeout(timer);
        if (ms > 0) timer = setTimeout(() => { ac.abort(); done(null); }, ms);
      };
      const onData = () => { typedEver = true; arm(idleMs); };
      pending = done;
      input.on('data', onData);
      arm(!typedEver && firstKeyMs > 0 ? firstKeyMs : idleMs);
      rl.question(prompt, { signal: ac.signal }, (a) => done(a));
    }),
    close: () => {
      rl.close();
      input.destroy();
      output.destroy();
    },
  };
}

export function makeAsker(env = process.env) {
  if (env.POPQUIZ_ANSWERS !== undefined) return scriptedAsker(env.POPQUIZ_ANSWERS);
  return terminalAsker(env);
}

export function paint(enabled) {
  const wrap = (code) => (s) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : s);
  return { bold: wrap('1'), dim: wrap('2'), green: wrap('32'), red: wrap('31'), yellow: wrap('33'), cyan: wrap('36') };
}

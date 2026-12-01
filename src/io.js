// Talking to the person at the keyboard.
//
// Git runs pre-commit with stdin not connected to your terminal, so we open
// /dev/tty directly (the same approach lefthook's `interactive` option uses:
// https://lefthook.dev/configuration/interactive/). If there is no terminal
// (GUI git clients, agents committing for you, cron), we return null and the
// quiz is skipped and logged.

import { openSync, closeSync } from 'node:fs';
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

export function terminalAsker(env = process.env) {
  if (process.platform === 'win32') return null;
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
  rl.on('SIGINT', () => {
    output.write('\npopquiz: aborted, commit cancelled.\n');
    rl.close();
    input.destroy();
    output.destroy();
    process.exit(130);
  });
  rl.on('close', () => {
    // Ctrl-D: treat the current question as skipped.
    if (pending) { const p = pending; pending = null; p(''); }
  });
  return {
    interactive: true,
    color: !env.NO_COLOR && output.hasColors?.(),
    write: (s) => output.write(s),
    ask: (prompt) => new Promise((resolve) => {
      pending = resolve;
      rl.question(prompt, (a) => { pending = null; resolve(a); });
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

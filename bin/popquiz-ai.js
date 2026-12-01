#!/usr/bin/env node
import { main } from '../src/cli.js';

// `popquiz-ai stats | head` closes the pipe early; that's not an error.
process.stdout.on('error', (e) => {
  if (e.code === 'EPIPE') process.exit(0);
  throw e;
});

// Exit as soon as main is done, after flushing output: a stray handle (say a
// killed agent CLI's pipe) must never keep `git commit` waiting.
main(process.argv.slice(2)).then((code) => {
  process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
});

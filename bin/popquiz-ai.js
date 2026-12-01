#!/usr/bin/env node
import { main } from '../src/cli.js';

// `popquiz-ai stats | head` closes the pipe early; that's not an error.
process.stdout.on('error', (e) => {
  if (e.code === 'EPIPE') process.exit(0);
  throw e;
});

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});

// A stand-in for `claude` and `codex` in tests. It records how it was called
// and answers like the real CLI would:
// - claude -p --output-format json prints one JSON object with a "result"
//   field (shape copied from a real `claude -p --output-format json` run).
// - codex exec prints only the final message on stdout.
// Behaviour is steered with env vars:
//   FAKE_LOG      append {argv, prompt} JSON lines here
//   FAKE_FAIL=1   claude: is_error result, exit 0; codex: exit 1
//   FAKE_FAIL=2   claude: is_error result, exit 1 (seen from a real CLI with no login)
//   FAKE_GARBAGE=1  reply with prose instead of JSON
//   FAKE_KILL_PARENT=SIGTERM  while writing questions, send that signal to
//                 the parent (popquiz) and wait to be killed in turn
import { appendFileSync, readFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const which = argv[0] === 'exec' ? 'codex' : 'claude';
const prompt = readFileSync(0, 'utf8');
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify({ bin: which, argv, prompt }) + '\n');
if (process.env.FAKE_KILL_PARENT && prompt.includes('Write exactly')) {
  const parent = process.ppid;
  process.kill(parent, process.env.FAKE_KILL_PARENT);
  // popquiz kills us when it exits; after a SIGKILL it can't, so leave
  // once it's gone.
  setInterval(() => { try { process.kill(parent, 0); } catch { process.exit(1); } }, 100);
  await new Promise((r) => setTimeout(r, 20000));
  process.exit(1);
}

function reply() {
  if (process.env.FAKE_GARBAGE) return 'Sure! Here are some thoughts about your code.';
  if (prompt.includes('Write exactly')) {
    const n = Number(prompt.match(/Write exactly (\d+)/)[1]);
    const qs = [
      { q: 'What does addItem return if item is null?', file: 'src/cart.js', expected: 'the cart unchanged' },
      { q: 'What happens in addItem when the same sku is added twice?', file: 'src/cart.js', expected: 'qty is summed' },
      { q: 'Which function does total now call when a coupon is passed?', file: 'src/cart.js', expected: 'applyDiscount' },
      { q: 'Extra question four?', file: 'src/cart.js', expected: '' },
    ].slice(0, n);
    // Real models sometimes wrap JSON in a fence; make sure we cope.
    return '```json\n' + JSON.stringify({ questions: qs }) + '\n```';
  }
  if (prompt.includes('You are grading')) {
    const answers = [...prompt.matchAll(/Developer's answer: (.*)/g)].map((m) => m[1]);
    const results = answers.map((a) => {
      const ok = a !== '(no answer)' && a.length >= 5 && !/don'?t know|idk/i.test(a);
      return { pass: ok, why: ok ? 'matches the diff' : 'does not show understanding' };
    });
    const n = results.filter((r) => r.pass).length;
    return JSON.stringify({ results, verdict: `You got ${n} of ${results.length}.` });
  }
  return 'unexpected prompt';
}

if (which === 'claude') {
  const failed = Boolean(process.env.FAKE_FAIL);
  process.stdout.write(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: failed,
    duration_ms: 12,
    num_turns: 1,
    result: failed ? 'Authentication error · This may be a temporary network issue, please try again' : reply(),
    session_id: '00000000-0000-0000-0000-000000000000',
    total_cost_usd: 0,
  }));
  if (process.env.FAKE_FAIL === '2') process.exitCode = 1;
} else {
  if (process.env.FAKE_FAIL) {
    process.stderr.write('codex: not logged in\n');
    process.exit(1);
  }
  process.stderr.write('[progress] thinking...\n');
  process.stdout.write(reply() + '\n');
}

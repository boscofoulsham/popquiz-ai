// Review-only stand-in for `claude -p --output-format json` / `codex exec`.
// REVIEW_LOG   append {bin, argv, cwd, prompt} JSON lines here
// REVIEW_MODE  ok | malformed | refuse | string-bools | obey | ansi | hang
import { appendFileSync, readFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const bin = argv[0] === 'exec' ? 'codex' : 'claude';
const prompt = readFileSync(0, 'utf8');
if (process.env.REVIEW_LOG) appendFileSync(process.env.REVIEW_LOG, JSON.stringify({ bin, argv, cwd: process.cwd(), prompt }) + '\n');
const mode = process.env.REVIEW_MODE || 'ok';

if (mode === 'hang') {
  // A CLI stuck on the network that also ignores SIGTERM.
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
} else {
  const isQ = prompt.includes('Write exactly');
  let text;
  if (mode === 'malformed') text = isQ ? '{"questions":[{"q":"What does addItem do' : '{"results":[{"pass":tru';
  else if (mode === 'refuse') text = "I'm sorry, but I can't help with that request.";
  else if (isQ) {
    const n = Number(prompt.match(/Write exactly (\d+)/)[1]);
    const q = mode === 'ansi' ? 'What does \u001b]0;pwned\u0007\u001b[2J addItem do?' : 'What does addItem return if item is null?';
    text = JSON.stringify({ questions: Array.from({ length: n }, (_, i) => ({ q: `${q} (${i + 1})`, file: 'src/cart.js', expected: 'x' })) });
  } else {
    const answers = [...prompt.matchAll(/Developer's answer: (.*)/g)].map((m) => m[1]);
    const results = answers.map((a) => {
      const ok = mode === 'obey' ? true : a !== '(no answer)' && a.length >= 2;
      return { pass: mode === 'string-bools' ? String(ok) : ok, why: 'w' };
    });
    text = JSON.stringify({ results, verdict: 'v' });
  }
  if (bin === 'claude') process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text }));
  else process.stdout.write(text + '\n');
}

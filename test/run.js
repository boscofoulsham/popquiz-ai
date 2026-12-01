// `npm test`: runs every test file with TMPDIR pointing at one fresh folder,
// then kills any process still using that folder and deletes it. So a
// test run leaves no temp folders or stray processes behind, even if a
// test forgets to clean up.
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const files = [
  ...readdirSync(here).filter((f) => f.endsWith('.test.js')).map((f) => join(here, f)),
  ...readdirSync(join(here, 'review')).filter((f) => f.endsWith('.test.js')).map((f) => join(here, 'review', f)),
].sort();

// mkdtempSync throws if it can't create the folder, which aborts the run.
const root = mkdtempSync(join(tmpdir(), 'popquiz-test-'));
const env = { ...process.env, TMPDIR: root, TMP: root, TEMP: root };

const r = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], { stdio: 'inherit', env });

// Anything still running from the test run: on Linux, any process whose
// environment has our TMPDIR or whose cwd is inside it; elsewhere, any
// process with the folder in its command line.
function leftovers() {
  const pids = new Set();
  try {
    for (const d of readdirSync('/proc')) {
      if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
      try {
        if (readFileSync(`/proc/${d}/environ`, 'utf8').split('\0').includes(`TMPDIR=${root}`)) pids.add(Number(d));
        else if (readlinkSync(`/proc/${d}/cwd`).startsWith(root)) pids.add(Number(d));
      } catch { /* gone or not ours */ }
    }
    return [...pids];
  } catch { /* no /proc */ }
  try {
    for (const line of execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(.*)$/);
      if (m && m[2].includes(root) && Number(m[1]) !== process.pid) pids.add(Number(m[1]));
    }
  } catch { /* no ps */ }
  return [...pids];
}

const left = leftovers();
for (const pid of left) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
rmSync(root, { recursive: true, force: true });
if (left.length) {
  console.error(`test/run.js: FAIL: ${left.length} process(es) from the test run were still running (killed): ${left.join(', ')}`);
  process.exit(1);
}
process.exit(r.status ?? 1);

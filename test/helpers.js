import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, chmodSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { after } from 'node:test';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Every temp folder a test makes goes through tmp(), and is deleted when
// the test file finishes. (npm test also points TMPDIR at one folder per
// run and deletes that, as a second line of defence.)
const made = [];
export function tmp(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
}
after(() => {
  for (const d of made.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const BIN = join(ROOT, 'bin', 'popquiz-ai.js');
export const FIXTURES = join(ROOT, 'test', 'fixtures');

// An environment with no real agent CLIs and no API keys: PATH holds only
// a private bin dir (for fakes, a `node` link and a `git` wrapper), /usr/bin
// and /bin. git goes in as a wrapper rather than by adding its directory:
// on macOS that is often /opt/homebrew/bin or /usr/local/bin, which also
// hold npx, node and any agent CLIs the tests assume are absent.
export function cleanEnv(extra = {}) {
  const bin = tmp('popquiz-bin-');
  symlinkSync(process.execPath, join(bin, 'node'));
  const gitPath = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nexec "${gitPath}" "$@"\n`);
  chmodSync(join(bin, 'git'), 0o755);
  const env = {
    PATH: [bin, '/usr/bin', '/bin'].join(':'),
    HOME: tmp('popquiz-home-'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
    LANG: 'C',
    ...extra,
  };
  return { env, bin };
}

export function git(cwd, args, env) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export function makeRepo(env) {
  const dir = tmp('popquiz-repo-');
  git(dir, ['init', '-q', '-b', 'main'], env);
  return dir;
}

export function write(dir, rel, content) {
  const p = join(dir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  return p;
}

// Install a fake executable (a node script) into `bin` under `name`.
// Uses a sh wrapper with the absolute node path, so it works whatever PATH is.
export function fakeBin(bin, name, scriptPath) {
  const p = join(bin, name);
  writeFileSync(p, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`);
  chmodSync(p, 0o755);
  return p;
}

// Make `popquiz-ai` resolvable the way a local npm install would.
export function linkLocalInstall(repo) {
  mkdirSync(join(repo, 'node_modules', '.bin'), { recursive: true });
  symlinkSync(BIN, join(repo, 'node_modules', '.bin', 'popquiz-ai'));
  write(repo, '.gitignore', 'node_modules/\n');
}

export function readJsonl(p) {
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// A staged change big enough to be quizzed (> 10 lines).
export const BASE_CART = `import { getPrice } from './prices.js';

export function addItem(cart, item) {
  cart.items.push(item);
  return cart;
}

export function total(cart) {
  let sum = 0;
  for (const item of cart.items) {
    sum += getPrice(item.sku) * item.qty;
  }
  return sum;
}
`;

export const NEW_CART = `import { getPrice } from './prices.js';
import { applyDiscount } from './discounts.js';

export function addItem(cart, item) {
  if (item == null) {
    return cart;
  }
  const existing = cart.items.find((i) => i.sku === item.sku);
  if (existing) {
    existing.qty += item.qty;
  } else {
    cart.items.push(item);
  }
  return cart;
}

export function total(cart, coupon) {
  let sum = 0;
  for (const item of cart.items) {
    sum += getPrice(item.sku) * item.qty;
  }
  return coupon ? applyDiscount(sum, coupon) : sum;
}
`;

// Repo with one commit, plus a staged change to src/cart.js.
export function repoWithStagedChange(env) {
  const dir = makeRepo(env);
  write(dir, 'src/cart.js', BASE_CART);
  git(dir, ['add', '-A'], env);
  git(dir, ['commit', '-q', '-m', 'base'], env);
  write(dir, 'src/cart.js', NEW_CART);
  git(dir, ['add', '-A'], env);
  return dir;
}

export function sink() {
  let buf = '';
  return { write: (s) => { buf += s; return true; }, get text() { return buf; } };
}

export function scripted(answers) {
  const out = sink();
  let i = 0;
  return {
    asker: {
      interactive: false,
      color: false,
      write: out.write,
      ask: async (p) => { const a = answers[i++] ?? ''; out.write(p + a + '\n'); return a; },
      close: () => {},
    },
    out,
  };
}

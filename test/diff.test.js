import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  parseDiff, filterFiles, countChangedLines, isIgnored, globToRegExp,
  definedName, hunkSubject, subjectAt, addedDefinitions, DEFAULT_IGNORE,
} from '../src/diff.js';
import { FIXTURES } from './helpers.js';

// mixed.diff is real `git diff --cached` output (test/fixtures/make-mixed-diff.sh).
const mixed = readFileSync(join(FIXTURES, 'mixed.diff'), 'utf8');

test('parses every file and its status from a real git diff', () => {
  const files = parseDiff(mixed);
  const byPath = Object.fromEntries(files.map((f) => [f.path, f]));
  assert.equal(files.length, 8);
  assert.equal(byPath['src/cart.js'].status, 'modified');
  assert.equal(byPath['src/discounts.js'].status, 'added');
  assert.equal(byPath['lib/users.py'].status, 'added');
  assert.equal(byPath['lib/old_helpers.py'].status, 'deleted');
  assert.equal(byPath['src/settings.js'].status, 'renamed');
  assert.equal(byPath['src/settings.js'].oldPath, 'src/config.js');
  assert.equal(byPath['logo.png'].binary, true);
});

test('strips the tab git adds after paths with spaces', () => {
  const files = parseDiff(mixed);
  assert.ok(files.some((f) => f.path === 'docs dir/notes.txt'));
});

test('counts added and removed lines per file and hunk', () => {
  const cart = parseDiff(mixed).find((f) => f.path === 'src/cart.js');
  assert.equal(cart.added, 12);
  assert.equal(cart.removed, 3);
  assert.equal(cart.hunks.length, 1);
  assert.equal(cart.hunks[0].newStart, 1);
  const first = cart.hunks[0].lines.find((l) => l.type === 'add');
  assert.equal(first.text, "import { applyDiscount } from './discounts.js';");
  assert.equal(first.newLine, 2);
});

test('ignores "\\ No newline at end of file" markers', () => {
  const notes = parseDiff(mixed).find((f) => f.path === 'docs dir/notes.txt');
  assert.equal(notes.added, 1);
  assert.equal(notes.removed, 1);
});

test('filterFiles drops binaries and lockfiles by default', () => {
  const kept = filterFiles(parseDiff(mixed)).map((f) => f.path);
  assert.ok(!kept.includes('logo.png'));
  assert.ok(!kept.includes('package-lock.json'));
  assert.ok(kept.includes('src/cart.js'));
  assert.equal(countChangedLines(filterFiles(parseDiff(mixed))), 12 + 3 + 7 + 5 + 2 + 2);
});

test('globs: basename patterns, ** and anchored paths', () => {
  assert.ok(isIgnored('a/b/yarn.lock', DEFAULT_IGNORE));
  assert.ok(isIgnored('.popquiz.json', DEFAULT_IGNORE), 'our own config is never quizzed');
  assert.ok(isIgnored('dist/app.min.js', ['*.min.js']));
  assert.ok(isIgnored('src/gen/x/y.ts', ['src/gen/**']));
  assert.ok(!isIgnored('src/app.js', ['src/gen/**']));
  assert.ok(!isIgnored('xsrc/app.js', ['src/*.js']));
  assert.ok(globToRegExp('*.snap').test('__snapshots__/a.test.js.snap'));
});

test('handles an empty diff and a quoted path', () => {
  assert.deepEqual(parseDiff(''), []);
  const d = 'diff --git "a/caf\\303\\251.js" "b/caf\\303\\251.js"\nindex 1..2 100644\n--- "a/caf\\303\\251.js"\n+++ "b/caf\\303\\251.js"\n@@ -1 +1 @@\n-a\n+b\n';
  const [f] = parseDiff(d);
  assert.equal(f.added, 1);
  assert.ok(f.path.startsWith('caf'));
});

test('definedName recognises definitions across languages', () => {
  const cases = {
    'export function addItem(cart, item) {': 'addItem',
    'async function* gen() {': 'gen',
    'const handler = async (req, res) => {': 'handler',
    'def find_user(db, user_id):': 'find_user',
    '    async def fetch(self):': 'fetch',
    'func (s *Server) Start(ctx context.Context) error {': 'Start',
    'pub async fn run(cfg: Config) -> Result<()> {': 'run',
    'export default class Cart {': 'Cart',
    '  public List<User> findAll(int limit) {': 'findAll',
    '  async save(user) {': 'save',
    '  if (x) {': null,
    '  for (const a of b) {': null,
    '  return foo(bar);': null,
  };
  for (const [line, want] of Object.entries(cases)) assert.equal(definedName(line), want, line);
});

test('subjects: the enclosing function of a change, not the next one', () => {
  const cart = parseDiff(mixed).find((f) => f.path === 'src/cart.js');
  const h = cart.hunks[0];
  const nullLine = h.lines.findIndex((l) => l.text.includes('item == null'));
  assert.equal(subjectAt(h, nullLine), 'addItem');
  const couponLine = h.lines.findIndex((l) => l.text.includes('applyDiscount(sum'));
  assert.equal(subjectAt(h, couponLine), 'total');
  // first change is the new import, which no function encloses
  assert.equal(hunkSubject(h), null);
  // `total` changed signature: an edit, not a new function
  assert.deepEqual(addedDefinitions(h), []);
  const disc = parseDiff(mixed).find((f) => f.path === 'src/discounts.js');
  assert.deepEqual(addedDefinitions(disc.hunks[0]).map((d) => d.name), ['applyDiscount']);
});

test('uses git\'s hunk-header function context when nothing else names the hunk', () => {
  const d = [
    'diff --git a/x.py b/x.py', '--- a/x.py', '+++ b/x.py',
    '@@ -40,3 +40,4 @@ def load_config(path):',
    '     data = read(path)',
    '+    data = migrate(data)',
    '     return data',
  ].join('\n');
  assert.equal(hunkSubject(parseDiff(d)[0].hunks[0]), 'load_config');
});

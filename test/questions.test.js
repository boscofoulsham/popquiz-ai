import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDiff, filterFiles } from '../src/diff.js';
import { selectQuestions, hunkCandidates, findNullCheck, findEarlyReturn } from '../src/questions.js';
import { FIXTURES } from './helpers.js';

const files = filterFiles(parseDiff(readFileSync(join(FIXTURES, 'mixed.diff'), 'utf8')));

test('findNullCheck pulls the variable out of common null checks', () => {
  assert.equal(findNullCheck('  if (item == null) {'), 'item');
  assert.equal(findNullCheck('if (user.profile === undefined) return;'), 'user.profile');
  assert.equal(findNullCheck('    if user_id is None:'), 'user_id');
  assert.equal(findNullCheck('  if (!coupon.active) return sum;'), 'coupon.active');
  assert.equal(findNullCheck('  const n = opts?.limit;'), 'opts');
  assert.equal(findNullCheck('  const n = limit ?? 10;'), 'limit');
  assert.equal(findNullCheck('  if not rows:'), 'rows');
  assert.equal(findNullCheck('  return a + b;'), null);
  // a negated call is not a null check
  assert.equal(findNullCheck('  if (!Array.isArray(list)) {'), null);
  assert.equal(findNullCheck('  if (!isValid(x)) return;'), null);
});

test('findEarlyReturn spots an added guard clause', () => {
  const cart = files.find((f) => f.path === 'src/cart.js');
  const i = findEarlyReturn(cart.hunks[0]);
  assert.ok(i >= 0);
  assert.match(cart.hunks[0].lines[i].text, /item == null/);
});

test('a guard that is also a null check is asked about once, not twice', () => {
  const cart = files.find((f) => f.path === 'src/cart.js');
  const kinds = hunkCandidates(cart, cart.hunks[0]).map((c) => c.kind);
  assert.ok(kinds.includes('null-check'));
  assert.ok(!kinds.includes('early-return'));
  const disc = files.find((f) => f.path === 'src/discounts.js');
  const dk = hunkCandidates(disc, disc.hunks[0]).map((c) => c.kind);
  assert.ok(dk.includes('null-check'), '`if (!coupon.active) return sum;`');
});

test('a hunk that edits two functions yields a question for each', () => {
  const cart = files.find((f) => f.path === 'src/cart.js');
  const qs = hunkCandidates(cart, cart.hunks[0]).map((c) => c.text);
  assert.ok(qs.some((q) => q.includes('`addItem`') && q.includes('null')));
  assert.ok(qs.some((q) => q.includes('Explain the change to `total`')));
  assert.ok(!qs.some((q) => q.includes('What is `total`')), 'changed signature is not a new function');
});

test('selectQuestions returns exactly N questions, biggest change first', () => {
  const qs = selectQuestions(files, 3);
  assert.equal(qs.length, 3);
  assert.equal(qs[0].file, 'src/cart.js');
  assert.match(qs[0].q, /`addItem` if `item` is null/);
});

test('selectQuestions spreads questions over files before doubling up', () => {
  const qs = selectQuestions(files, 3);
  assert.equal(new Set(qs.map((q) => q.file)).size, 3);
});

test('selectQuestions is deterministic and never repeats a question', () => {
  const a = selectQuestions(files, 5);
  const b = selectQuestions(files, 5);
  assert.deepEqual(a, b);
  assert.equal(new Set(a.map((q) => q.q)).size, a.length);
});

test('new and deleted files get file-level questions', () => {
  const qs = selectQuestions(files, 8).map((q) => q.q);
  assert.ok(qs.some((q) => q.includes('new file src/discounts.js')));
  assert.ok(qs.some((q) => q.includes('lib/old_helpers.py was deleted')));
});

test('returns fewer questions when the diff has fewer things to ask about', () => {
  const d = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-x\n+y\n';
  const qs = selectQuestions(parseDiff(d), 3);
  assert.equal(qs.length, 1);
  assert.match(qs[0].q, /a\.txt around line 1/);
});

test('no files, no questions', () => {
  assert.deepEqual(selectQuestions([], 3), []);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeStats, formatStats, isoWeek } from '../src/stats.js';

const entries = [
  { ts: '2026-11-23T10:00:00Z', result: 'pass', total: 3, score: 3 },
  { ts: '2026-11-24T10:00:00Z', result: 'fail', total: 3, score: 1, blocked: true },
  { ts: '2026-11-25T10:00:00Z', result: 'skipped', reason: 'tiny-diff' },
  { ts: '2026-11-30T10:00:00Z', result: 'pass', total: 3, score: 2 },
  { ts: '2026-12-01T10:00:00Z', result: 'pass', total: 3, score: 3 },
  { ts: '2026-12-01T11:00:00Z', result: 'skipped', total: 3, score: 0 },
  { ts: '2026-12-01T12:00:00Z', result: 'skipped', reason: 'ci' },
  { ts: '2026-12-01T12:30:00Z', result: 'skipped', reason: 'ci' },
  { ts: '2026-12-01T13:00:00Z', result: 'error', error: 'boom' },
];

test('isoWeek follows ISO-8601 (weeks start Monday, week 1 holds Jan 4)', () => {
  assert.equal(isoWeek(new Date('2026-11-29T12:00:00Z')), '2026-W48'); // Sunday
  assert.equal(isoWeek(new Date('2026-11-30T12:00:00Z')), '2026-W49'); // Monday
  assert.equal(isoWeek(new Date('2027-01-01T12:00:00Z')), '2026-W53');
  assert.equal(isoWeek(new Date('2026-01-01T12:00:00Z')), '2026-W01');
});

test('pass rate counts only quizzes you were asked; your own skips count against you', () => {
  const s = computeStats(entries);
  assert.equal(s.quizzes, 5);
  assert.equal(s.passed, 3);
  assert.equal(s.failed, 1);
  assert.equal(s.skippedByYou, 1);
  assert.equal(s.blocked, 1);
  assert.equal(s.passRate, 3 / 5);
  assert.equal(s.autoSkipped, 3);
  assert.deepEqual(s.autoSkipReasons, { 'tiny-diff': 1, ci: 2 });
});

test('pass rate over time is grouped by ISO week, oldest first', () => {
  const s = computeStats(entries);
  assert.deepEqual(s.weeks.map((w) => [w.week, w.quizzes, w.passRate]), [
    ['2026-W48', 2, 0.5],
    ['2026-W49', 3, 2 / 3],
  ]);
});

test('formatStats prints totals and a row per week', () => {
  const text = formatStats(computeStats(entries));
  assert.match(text, /quizzes: 5 {3}passed: 3 {3}failed: 1/);
  assert.match(text, /pass rate: 60%/);
  assert.match(text, /not quizzed: 3 \(ci 2, tiny-diff 1\)/);
  assert.match(text, /2026-W48 +2 +#####\.{5} +50%/);
  assert.match(text, /2026-W49 +3 +#######\.{3} +67%/);
});

test('empty log', () => {
  assert.match(formatStats(computeStats([])), /no quizzes logged yet/);
});

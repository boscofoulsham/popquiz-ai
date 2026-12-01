import { readLog } from './log.js';

// ISO-8601 week label, e.g. 2026-W49.
export function isoWeek(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

// A "quiz" is a time you were actually asked questions. Pass rate is
// passed / quizzes, so skipping every question counts against you.
export function computeStats(entries) {
  const quizzes = entries.filter((e) => e.result === 'pass' || e.result === 'fail' || (e.result === 'skipped' && e.total));
  const auto = entries.filter((e) => e.result === 'skipped' && !e.total);
  const count = (arr, r) => arr.filter((e) => e.result === r).length;

  const byWeek = new Map();
  for (const e of quizzes) {
    const w = isoWeek(new Date(e.ts));
    if (!byWeek.has(w)) byWeek.set(w, { week: w, quizzes: 0, passed: 0, failed: 0, skipped: 0 });
    const b = byWeek.get(w);
    b.quizzes++;
    if (e.result === 'pass') b.passed++;
    else if (e.result === 'fail') b.failed++;
    else b.skipped++;
  }
  const weeks = [...byWeek.values()].sort((a, b) => a.week.localeCompare(b.week))
    .map((w) => ({ ...w, passRate: w.quizzes ? w.passed / w.quizzes : null }));

  const reasons = {};
  for (const e of auto) reasons[e.reason || 'unknown'] = (reasons[e.reason || 'unknown'] || 0) + 1;

  const passed = count(quizzes, 'pass');
  return {
    quizzes: quizzes.length,
    passed,
    failed: count(quizzes, 'fail'),
    skippedByYou: count(quizzes, 'skipped'),
    blocked: quizzes.filter((e) => e.blocked).length,
    passRate: quizzes.length ? passed / quizzes.length : null,
    autoSkipped: auto.length,
    autoSkipReasons: reasons,
    weeks,
  };
}

const pct = (x) => (x === null ? '  -' : `${Math.round(x * 100)}%`.padStart(4));

function bar(x, width = 10) {
  if (x === null) return ' '.repeat(width);
  const n = Math.round(x * width);
  return '#'.repeat(n) + '.'.repeat(width - n);
}

export function formatStats(s) {
  const lines = [];
  if (!s.quizzes && !s.autoSkipped) {
    return 'popquiz: no quizzes logged yet (.popquiz/log.jsonl is empty or missing).';
  }
  lines.push(`quizzes: ${s.quizzes}   passed: ${s.passed}   failed: ${s.failed}   skipped by you: ${s.skippedByYou}   blocked: ${s.blocked}`);
  lines.push(`pass rate: ${s.passRate === null ? '-' : Math.round(s.passRate * 100) + '%'}`);
  if (s.autoSkipped) {
    const r = Object.entries(s.autoSkipReasons).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ');
    lines.push(`not quizzed: ${s.autoSkipped} (${r})`);
  }
  if (s.weeks.length) {
    lines.push('');
    lines.push('week       quizzes  pass rate');
    for (const w of s.weeks) {
      lines.push(`${w.week}  ${String(w.quizzes).padStart(7)}  ${bar(w.passRate)} ${pct(w.passRate)}`);
    }
  }
  return lines.join('\n');
}

export function stats(root) {
  return computeStats(readLog(root));
}

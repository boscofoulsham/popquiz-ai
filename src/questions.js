// Deterministic questions from a parsed diff. Used when no LLM is configured
// or the LLM call fails. Same diff in, same questions out.

import { hunkSubject, subjectAt, addedDefinitions } from './diff.js';

const NULL_CHECK_RES = [
  /([A-Za-z_$][\w$.]*)\s*(?:===?|!==?)\s*(?:null|undefined|nil|None)\b/,
  /\b(?:null|undefined|nil|None)\s*(?:===?|!==?)\s*([A-Za-z_$][\w$.]*)/,
  /\b([A-Za-z_][\w.]*)\s+is\s+(?:not\s+)?None\b/,
  // `if (!x)` but not `if (!isValid(x))`: the name must not be a call.
  /\bif\s*\(?\s*!\s*([A-Za-z_$][\w$.]*)(?![\w$.]|\s*\()/,
  /\bif\s+not\s+([A-Za-z_][\w.]*)\s*:/,
  /\b([A-Za-z_$][\w$]*)\?\.[A-Za-z_$]/,
  /\b([A-Za-z_$][\w$.]*)\s*\?\?/,
];

export function findNullCheck(text) {
  for (const re of NULL_CHECK_RES) {
    const m = text.match(re);
    if (m) return m[1];
  }
  return null;
}

const IF_RE = /^\s*(?:\}?\s*else\s+)?if\b|^\s*guard\b|^\s*unless\b/;
const RETURN_RE = /^\s*(?:return|raise|throw)\b|[{:]\s*(?:return|raise|throw)\b/;

// An added early exit: `if (...) return x;`, or an added `if` line followed
// within two lines by an added return/throw. Returns the index of the `if`.
export function findEarlyReturn(hunk) {
  const ls = hunk.lines;
  for (let i = 0; i < ls.length; i++) {
    const l = ls[i];
    if (l.type !== 'add' || !IF_RE.test(l.text)) continue;
    if (RETURN_RE.test(l.text.replace(IF_RE, ''))) return i;
    for (let j = i + 1; j <= i + 2 && j < ls.length; j++) {
      if (ls[j].type === 'add' && RETURN_RE.test(ls[j].text)) return i;
    }
  }
  return -1;
}

function where(file, line) {
  return line ? `${file.path}:${line}` : file.path;
}

function code(s) {
  return '`' + s + '`';
}

// Candidate questions for one hunk, most specific first.
export function hunkCandidates(file, hunk) {
  const out = [];
  const ls = hunk.lines;
  const defs = addedDefinitions(hunk);
  const isNew = (name) => defs.some((d) => d.name === name);

  let nullLine = -1;
  for (let i = 0; i < ls.length; i++) {
    if (ls[i].type !== 'add') continue;
    const v = findNullCheck(ls[i].text);
    if (v) {
      const fn = subjectAt(hunk, i);
      out.push({
        kind: 'null-check',
        subject: fn,
        text: `What happens${fn ? ` in ${code(fn)}` : ''} if ${code(v)} is null or missing? (${where(file, ls[i].newLine)})`,
      });
      nullLine = i;
      break;
    }
  }

  // An early return on the null-check line is the same question twice.
  const ei = findEarlyReturn(hunk);
  if (ei !== -1 && ei !== nullLine) {
    const fn = subjectAt(hunk, ei);
    out.push({
      kind: 'early-return',
      subject: fn,
      text: `Why does ${fn ? code(fn) : 'this code'} now exit early at ${where(file, ls[ei].newLine)}, and what would go wrong without it?`,
    });
  }

  // Every existing function this hunk edits (one hunk can span several).
  const subject = hunkSubject(hunk);
  const edited = [];
  for (let i = 0; i < ls.length; i++) {
    if (ls[i].type === 'ctx') continue;
    const fn = subjectAt(hunk, i);
    if (fn && !isNew(fn) && !edited.includes(fn)) edited.push(fn);
  }
  if (hunk.added && hunk.removed) {
    for (const fn of edited) {
      out.push({
        kind: 'function-changed',
        subject: fn,
        text: `Explain the change to ${code(fn)} in ${file.path}. What does it do now that it didn't before?`,
      });
    }
  }
  for (const d of defs) {
    out.push({
      kind: 'function-added',
      subject: d.name,
      text: `What is ${code(d.name)} (${where(file, d.line)}) for, and what calls it?`,
    });
  }
  if (!out.length) {
    if (hunk.removed && !hunk.added) {
      const line = ls.find((l) => l.type === 'del');
      out.push({
        kind: 'removed',
        text: `Code was removed${subject ? ` from ${code(subject)}` : ''} (${file.path}, old line ${line ? line.oldLine : hunk.oldStart}). Why is it safe to remove?`,
      });
    } else {
      out.push({
        kind: 'hunk',
        text: `In ${file.path} around line ${hunk.newStart}${subject ? ` (${code(subject)})` : ''}, what does this change do, in one or two sentences?`,
      });
    }
  }
  return out;
}

function fileCandidates(file) {
  if (file.status === 'added') {
    return [{ kind: 'new-file', text: `What is the new file ${file.path} for, and which part of the code uses it?` }];
  }
  if (file.status === 'deleted') {
    return [{ kind: 'deleted-file', text: `${file.path} was deleted. What used it, and what replaces it?` }];
  }
  if (file.status === 'renamed' && file.oldPath && !file.hunks.length) {
    return [{ kind: 'renamed', text: `Why was ${file.oldPath} renamed to ${file.path}?` }];
  }
  return [];
}

// Pick `count` questions: biggest hunks first, at most one question per file
// until every file has had a turn, and never the same question twice.
export function selectQuestions(files, count = 3) {
  const slots = [];
  for (const f of files) {
    const hunks = [...f.hunks].sort((a, b) => (b.added + b.removed) - (a.added + a.removed));
    const perFile = [];
    // Whole-file questions only make sense when the file is new/deleted/renamed.
    for (const c of fileCandidates(f)) perFile.push({ ...c, file: f.path, size: f.added + f.removed });
    for (const h of hunks) {
      for (const c of hunkCandidates(f, h)) perFile.push({ ...c, file: f.path, size: h.added + h.removed });
    }
    // Spread questions over different functions: first question about each
    // function, then second questions, and so on (order kept otherwise).
    const seenSubj = new Map();
    const ranked = perFile.map((c, i) => {
      const key = c.subject || `#${i}`;
      const n = seenSubj.get(key) || 0;
      seenSubj.set(key, n + 1);
      return { c, n, i };
    });
    ranked.sort((a, b) => a.n - b.n || a.i - b.i);
    perFile.splice(0, perFile.length, ...ranked.map((r) => r.c));
    if (f.status === 'added' || f.status === 'deleted') {
      // For a brand-new or deleted file, keep the file question plus the
      // specific (null/early-return) ones; generic hunk questions repeat it.
      slots.push(perFile.filter((c, i) => i === 0 || c.kind === 'null-check' || c.kind === 'early-return' || c.kind === 'function-added'));
    } else {
      slots.push(perFile);
    }
  }

  // Files with the most changed lines go first.
  slots.sort((a, b) => (b[0]?.size ?? 0) - (a[0]?.size ?? 0));

  const picked = [];
  const seen = new Set();
  let round = 0;
  while (picked.length < count) {
    let progressed = false;
    for (const s of slots) {
      if (picked.length >= count) break;
      const c = s[round];
      if (!c) continue;
      progressed = true;
      if (seen.has(c.text)) continue;
      seen.add(c.text);
      picked.push({ q: c.text, file: c.file, kind: c.kind });
    }
    if (!progressed) break;
    round++;
  }
  return picked;
}

// Deterministic questions from a parsed diff. Used when no LLM is configured
// or the LLM call fails. Same diff in, same questions out.

import { hunkSubject } from './diff.js';

const NULL_CHECK_RES = [
  /([A-Za-z_$][\w$.]*)\s*(?:===?|!==?)\s*(?:null|undefined|nil|None)\b/,
  /\b(?:null|undefined|nil|None)\s*(?:===?|!==?)\s*([A-Za-z_$][\w$.]*)/,
  /\b([A-Za-z_][\w.]*)\s+is\s+(?:not\s+)?None\b/,
  /\bif\s*\(?\s*!\s*([A-Za-z_$][\w$.]*)\s*\)?/,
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
// within two lines by an added return/throw.
export function findEarlyReturn(hunk) {
  const ls = hunk.lines;
  for (let i = 0; i < ls.length; i++) {
    const l = ls[i];
    if (l.type !== 'add' || !IF_RE.test(l.text)) continue;
    if (RETURN_RE.test(l.text.replace(IF_RE, ''))) return l;
    for (let j = i + 1; j <= i + 2 && j < ls.length; j++) {
      if (ls[j].type === 'add' && RETURN_RE.test(ls[j].text)) return l;
    }
  }
  return null;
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
  const subject = hunkSubject(hunk);
  const inName = subject ? ` in ${code(subject)}` : '';
  const added = hunk.lines.filter((l) => l.type === 'add');

  for (const l of added) {
    const v = findNullCheck(l.text);
    if (v) {
      out.push({
        kind: 'null-check',
        text: `What happens${inName} if ${code(v)} is null or missing? (${where(file, l.newLine)})`,
      });
      break;
    }
  }

  const early = findEarlyReturn(hunk);
  if (early) {
    const fn = subject ? `${code(subject)}` : 'this code';
    out.push({
      kind: 'early-return',
      text: `Why does ${fn} now exit early here, and what would go wrong without it? (${where(file, early.newLine)})`,
    });
  }

  if (subject && hunk.added && hunk.removed) {
    out.push({
      kind: 'function-changed',
      text: `Explain the change to ${code(subject)} in ${file.path}. What does it do now that it didn't before?`,
    });
  } else if (subject && hunk.added) {
    out.push({
      kind: 'function-added',
      text: `What is ${code(subject)} (${file.path}) for, and what calls it?`,
    });
  } else if (hunk.removed && !hunk.added) {
    const line = hunk.lines.find((l) => l.type === 'del');
    out.push({
      kind: 'removed',
      text: `Code was removed${inName} (${file.path}, old line ${line ? line.oldLine : hunk.oldStart}). Why is it safe to remove?`,
    });
  } else {
    out.push({
      kind: 'hunk',
      text: `In ${file.path} around line ${hunk.newStart}${inName}, what does this change do, in one or two sentences?`,
    });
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

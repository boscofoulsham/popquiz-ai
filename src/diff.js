// Parse the output of `git diff --cached --no-color --no-ext-diff -U3`.
// Format reference: https://git-scm.com/docs/git-diff#_generating_patch_text_with_p
// (the "diff --git" header, extended headers such as "new file mode", the
// "---"/"+++" lines, and "@@ -a,b +c,d @@ <function context>" hunk headers).

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

// git C-quotes paths with unusual characters ("caf\303\251.js", "a\"b").
// We run git with core.quotePath=false so non-ASCII stays readable, but
// quotes, backslashes and control characters are still escaped.
export function cUnquote(s) {
  if (!(s.startsWith('"') && s.endsWith('"'))) return s;
  const body = s.slice(1, -1);
  const bytes = [];
  const simple = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== '\\') { bytes.push(...Buffer.from(c, 'utf8')); continue; }
    const n = body[i + 1];
    if (/[0-7]/.test(n)) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(simple[n] ?? n.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripPrefix(p) {
  // git appends a tab after paths that contain spaces.
  p = p.replace(/\t.*$/, '');
  if (p === '/dev/null') return null;
  return cUnquote(p).replace(/^[ab]\//, '');
}

export function parseDiff(text) {
  const files = [];
  let file = null;
  let hunk = null;
  let oldLine = 0;
  let newLine = 0;

  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('diff --git ')) {
      file = {
        path: null,
        oldPath: null,
        status: 'modified',
        binary: false,
        added: 0,
        removed: 0,
        hunks: [],
        raw: [],
      };
      // Fallback path from the header in case there are no ---/+++ lines
      // (pure renames, mode changes, binary files).
      const m = line.match(/^diff --git ("a\/.*?"|a\/.+?) ("b\/.*"|b\/.+)$/);
      if (m) { file.oldPath = stripPrefix(m[1]); file.path = stripPrefix(m[2]); }
      files.push(file);
      file.raw.push(line);
      hunk = null;
      continue;
    }
    if (!file) continue;
    file.raw.push(line);

    if (!hunk) {
      if (line.startsWith('new file mode')) { file.status = 'added'; continue; }
      if (line.startsWith('deleted file mode')) { file.status = 'deleted'; continue; }
      if (line.startsWith('rename from ')) { file.status = 'renamed'; file.oldPath = cUnquote(line.slice(12)); continue; }
      if (line.startsWith('rename to ')) { file.path = cUnquote(line.slice(10)); continue; }
      if (line.startsWith('Binary files ') || line === 'GIT binary patch') { file.binary = true; continue; }
      if (line.startsWith('--- ')) { const p = stripPrefix(line.slice(4)); if (p) file.oldPath = p; continue; }
      if (line.startsWith('+++ ')) { const p = stripPrefix(line.slice(4)); if (p) file.path = p; continue; }
    }

    const hm = line.match(HUNK_RE);
    if (hm) {
      oldLine = Number(hm[1]);
      newLine = Number(hm[3]);
      hunk = {
        oldStart: oldLine,
        newStart: newLine,
        context: hm[5].trim(),
        lines: [],
        added: 0,
        removed: 0,
      };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;

    const tag = line[0];
    const body = line.slice(1);
    if (tag === '+') {
      hunk.lines.push({ type: 'add', text: body, newLine: newLine++ });
      hunk.added++; file.added++;
    } else if (tag === '-') {
      hunk.lines.push({ type: 'del', text: body, oldLine: oldLine++ });
      hunk.removed++; file.removed++;
    } else if (tag === ' ') {
      hunk.lines.push({ type: 'ctx', text: body, oldLine: oldLine++, newLine: newLine++ });
    }
    // "\ No newline at end of file" and blank trailing lines are ignored.
  }

  for (const f of files) {
    if (f.status === 'deleted' && !f.path) f.path = f.oldPath;
    if (!f.path) f.path = f.oldPath;
    // drop the empty string left by the diff's trailing newline
    while (f.raw.length && f.raw[f.raw.length - 1] === '') f.raw.pop();
    f.raw = f.raw.join('\n') + '\n';
  }
  return files;
}

// Files that are noise for a comprehension quiz, and that are never sent
// to an LLM: lockfiles, dependencies, build output, generated code.
export const DEFAULT_IGNORE = [
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml',
  'bun.lockb', 'bun.lock', 'Cargo.lock', 'poetry.lock', 'uv.lock', 'Pipfile.lock',
  'composer.lock', 'Gemfile.lock', 'go.sum', 'flake.lock', 'mix.lock', 'Podfile.lock',
  '*.min.js', '*.min.css', '*.map', '*.snap', '*.lock',
  '**/node_modules/**', '**/vendor/**', '**/dist/**', '**/build/**', '**/coverage/**',
  '**/__generated__/**', '*.generated.*', '*.pb.go', '*_pb2.py',
  '.popquiz/**', '.popquiz.json',
];

// Minimal glob: "*" matches within a path segment, "**" across segments,
// "**/" matches zero or more leading folders.
// A pattern without "/" matches the file's basename anywhere in the tree.
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { re += '(?:.*/)?'; i++; } else { re += '.*'; }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(glob.includes('/') ? `^${re}$` : `(^|/)${re}$`);
}

export function isIgnored(path, patterns) {
  return patterns.some((p) => globToRegExp(p).test(path));
}

export function filterFiles(files, ignore = DEFAULT_IGNORE) {
  return files.filter((f) => !f.binary && f.path && !isIgnored(f.path, ignore));
}

export function countChangedLines(files) {
  return files.reduce((n, f) => n + f.added + f.removed, 0);
}

// The diff text sent to an LLM: only the kept files (never ignored, binary
// or lockfile content), within `maxChars`. The budget is shared fairly:
// small files go in whole, big ones are cut to an equal share of what is
// left, so one huge file can't push every other change out.
export function buildPromptDiff(files, maxChars) {
  const order = files.map((f, i) => ({ i, text: f.raw || '' })).sort((a, b) => a.text.length - b.text.length);
  const out = new Array(files.length);
  let remaining = maxChars;
  let truncated = false;
  order.forEach((o, k) => {
    const share = Math.floor(remaining / (order.length - k));
    if (o.text.length <= share) {
      out[o.i] = o.text;
    } else {
      const note = `[... ${files[o.i].path}: cut at ${share} characters ...]\n`;
      out[o.i] = o.text.slice(0, Math.max(0, share - note.length - 1)) + '\n' + note;
      truncated = true;
    }
    remaining -= out[o.i].length;
  });
  return { text: out.join(''), truncated };
}

// Names of functions/classes/methods defined on a set of lines, across
// common languages. Heuristic on purpose: it only needs to name a hunk.
const DEF_PATTERNS = [
  /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/, // JS function foo(
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/, // JS arrow
  /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/, // Python
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/, // Go
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, // Rust
  /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[?!]?)/, // Ruby
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, // classes
  /^\s*(?:public|private|protected|static|final|override|async|\s)*[\w<>[\],.?]+\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:throws [\w., ]+)?\s*\{/, // Java/C#/C-like method
  /^\s*(?:public\s+|private\s+|protected\s+|static\s+|async\s+|get\s+|set\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^{=]+)?\{\s*$/, // JS/TS method
];

const NOT_NAMES = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'else', 'do', 'try', 'with', 'new', 'await', 'typeof']);

export function definedName(line) {
  for (const re of DEF_PATTERNS) {
    const m = line.match(re);
    if (m && m[1] && !NOT_NAMES.has(m[1])) return m[1];
  }
  return null;
}

// Name of the function/class that encloses line `idx` of a hunk: the
// nearest definition at or above it (ignoring removed lines), then git's
// own function-context text from the hunk header.
export function subjectAt(hunk, idx) {
  for (let i = Math.min(idx, hunk.lines.length - 1); i >= 0; i--) {
    const l = hunk.lines[i];
    if (l.type === 'del') continue;
    const n = definedName(l.text);
    if (n) return n;
  }
  return hunk.context ? definedName(hunk.context) : null;
}

// Best name for what a hunk changes: whatever encloses its first change.
export function hunkSubject(hunk) {
  const first = hunk.lines.findIndex((l) => l.type !== 'ctx');
  return subjectAt(hunk, first === -1 ? 0 : first);
}

// Functions/classes that are new in this hunk: defined on an added line and
// not on a removed one (a changed signature is an edit, not a new function).
export function addedDefinitions(hunk) {
  const out = [];
  const removed = new Set(hunk.lines.filter((l) => l.type === 'del').map((l) => definedName(l.text)).filter(Boolean));
  for (const l of hunk.lines) {
    if (l.type !== 'add') continue;
    const n = definedName(l.text);
    if (n && !removed.has(n) && !out.some((d) => d.name === n)) out.push({ name: n, line: l.newLine });
  }
  return out;
}

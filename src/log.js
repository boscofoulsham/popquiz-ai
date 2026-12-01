import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const LOG_DIR = '.popquiz';
export const LOG_FILE = 'log.jsonl';

// The log stays on your machine. A .gitignore inside .popquiz/ keeps it out
// of git without touching your own .gitignore.
export function ensureLogDir(root) {
  const dir = join(root, LOG_DIR);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const gi = join(dir, '.gitignore');
  if (!existsSync(gi)) writeFileSync(gi, '# popquiz-ai: keep the quiz log out of git\n*\n');
  return dir;
}

export function logPath(root) {
  return join(root, LOG_DIR, LOG_FILE);
}

export function appendLog(root, entry) {
  ensureLogDir(root);
  appendFileSync(logPath(root), JSON.stringify(entry) + '\n');
}

export function readLog(root) {
  const p = logPath(root);
  if (!existsSync(p)) return [];
  const out = [];
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip a corrupt line */ }
  }
  return out;
}

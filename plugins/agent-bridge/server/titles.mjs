import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { agyDataDir, conversationIdOf } from './agy.mjs';

const exec = promisify(execFile);

// Codex appends one record per rename and may compact the file by replacing it.
async function codexTitle(file, id) {
  const text = await fs.promises.readFile(file, 'utf8');
  for (let end = text.length; end > 0;) {
    const start = text.lastIndexOf('\n', end - 1) + 1;
    const line = text.slice(start, end);
    end = start - 1;
    if (!line.includes(id)) continue;
    try {
      const row = JSON.parse(line);
      if (row.id === id && typeof row.thread_name === 'string') return row.thread_name;
    } catch { /* Incomplete append. The preceding complete record still applies. */ }
  }
}

async function agyTitle(file, id) {
  if (!conversationIdOf({ conversationId: id })) return;
  // Query just this conversation's title, never the preview or message body.
  const sql = 'SELECT title FROM conversation_summaries WHERE conversation_id = ?';
  const sqlite = process.getBuiltinModule?.('node:sqlite');
  if (sqlite) {
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare(sql).get(id)?.title;
    } finally {
      db.close();
    }
  }
  // Node 20 has no built-in SQLite. Only the validated UUID enters the SQL.
  const { stdout } = await exec('sqlite3', ['-readonly', pathToFileURL(file).href, sql.replace('?', `'${id}'`)], { timeout: 2000 });
  return stdout.trim();
}

/** Read only on a metadata change, including an atomic replacement or a new WAL. */
export function titleReader(host, env = process.env) {
  const agy = host === 'agy';
  const file = agy ? path.join(agyDataDir(env), 'conversation_summaries.db')
    : path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'session_index.jsonl');
  const files = agy ? [file, `${file}-wal`] : [file];
  let cachedId, stamp, title;
  return async (id) => {
    if (!id) return undefined;
    try {
      const stats = files.map((f) => fs.statSync(f, { throwIfNoEntry: false }));
      if (!stats[0]) return id === cachedId ? title : undefined;
      const next = stats.map((s) => s && `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`).join('/');
      if (cachedId !== id || next !== stamp) {
        const value = await (agy ? agyTitle(file, id) : codexTitle(file, id));
        cachedId = id;
        title = value;
        stamp = next;
      }
      return title;
    } catch (err) {
      // Metadata is optional. A locked database or unreadable index must not
      // prevent a send, or replace a working name with a folder default.
      if (!err.code) throw err;
      return id === cachedId ? title : undefined;
    }
  };
}

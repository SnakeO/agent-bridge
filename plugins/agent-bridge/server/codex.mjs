/**
 * Codex-side helpers: which `codex` binary started this server, which threads it has open and where
 * they run, and `codex queue` to put a message into a running thread.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const QUEUE_TIMEOUT_MS = 30_000;
/** Longer messages stay in the inbox: argv has a size limit, and a turn that long is unwieldy */
export const MAX_PUSH_CHARS = 100_000;
/** Bounds the search for a thread's session log */
const MAX_DAY_DIRS = 400;
const THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function processInfo(pid, platform) {
  if (platform === 'linux') {
    const [exe, cwd, cmdline] = await Promise.all([
      fs.promises.readlink(`/proc/${pid}/exe`).catch(() => undefined),
      fs.promises.readlink(`/proc/${pid}/cwd`).catch(() => undefined),
      fs.promises.readFile(`/proc/${pid}/cmdline`, 'utf8').then((s) => s.split('\0').join(' '), () => ''),
    ]);
    return { exe, cwd, command: cmdline };
  }
  const [exe, command, cwd] = await Promise.all([
    execFileAsync('ps', ['-o', 'comm=', '-p', String(pid)]).then((r) => r.stdout.trim(), () => undefined),
    execFileAsync('ps', ['-o', 'command=', '-p', String(pid)]).then((r) => r.stdout.trim(), () => ''),
    execFileAsync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { timeout: 3000 }).then(
      (r) => r.stdout.split('\n').find((l) => l.startsWith('n'))?.slice(1),
      () => undefined
    ),
  ]);
  return { exe, cwd, command };
}

/**
 * What can be learned from the Codex process that started this server:
 * - `codexBin`: its binary, so `codex queue` talks to the same Codex install
 * - `projectDir`: its working folder, when it runs one session (the TUI or `codex exec`).
 *   An app-server hosts many threads, so its folder says nothing about this one.
 */
export async function inspectHost({ ppid = process.ppid, platform = process.platform, env = process.env } = {}) {
  let info = {};
  try {
    info = await processInfo(ppid, platform);
  } catch {
    // fall back to defaults below
  }
  const isCodex = typeof info.exe === 'string' && path.isAbsolute(info.exe) && path.basename(info.exe) === 'codex';
  return {
    codexBin: env.CODEX_CLI_PATH || (isCodex ? info.exe : 'codex'),
    projectDir: isCodex && !/\sapp-server(\s|$)/.test(info.command ?? '') ? info.cwd : undefined,
  };
}

/** The thread id Codex attaches to each tool call. */
export function threadIdOf(meta) {
  const id = meta?.threadId ?? meta?.['x-codex-turn-metadata']?.thread_id;
  return typeof id === 'string' && THREAD_ID_RE.test(id) ? id : undefined;
}

async function readFirstLine(file, maxBytes = 4 * 1024 * 1024) {
  const handle = await fs.promises.open(file, 'r');
  try {
    const chunks = [];
    let total = 0;
    const buffer = Buffer.alloc(64 * 1024);
    while (total < maxBytes) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, total);
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      const newline = chunk.indexOf(10);
      if (newline !== -1) {
        chunks.push(Buffer.from(chunk.subarray(0, newline)));
        break;
      }
      chunks.push(Buffer.from(chunk));
      total += bytesRead;
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await handle.close();
  }
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** Codex locks a thread while it has it open, and keeps its session log open once there is one */
const LOCK_RE = new RegExp(`/thread-writer-locks/(${UUID})\\.lock$`, 'i');
const LOG_RE = new RegExp(`/rollout-[^/]*-(${UUID})\\.jsonl$`, 'i');

const codexHome = (env) => env.CODEX_HOME || path.join(os.homedir(), '.codex');
export const locksDir = (env = process.env) => path.join(codexHome(env), 'thread-writer-locks');

async function openFiles(pid, platform) {
  if (platform === 'linux') {
    const dir = `/proc/${pid}/fd`;
    const fds = await fs.promises.readdir(dir);
    return Promise.all(fds.map((fd) => fs.promises.readlink(path.join(dir, fd)).catch(() => '')));
  }
  let stdout;
  try {
    ({ stdout } = await execFileAsync('lsof', ['-n', '-P', '-w', '-a', '-p', String(pid), '-Fn'], { timeout: 5000, maxBuffer: 16 * 1024 * 1024 }));
  } catch (err) {
    // lsof exits 1 when it couldn't read everything, and still prints the rest
    if (!err.stdout) throw err;
    stdout = err.stdout;
  }
  return stdout.split('\n').filter((l) => l.startsWith('n')).map((l) => l.slice(1));
}

/**
 * The threads the Codex process `pid` has open: `[{ id, openedAt? }]`, or undefined when that
 * can't be read. Codex doesn't tell a bridge which thread it was started for, but it holds
 * files open for each of them.
 */
export async function openThreads(pid = process.ppid, { platform = process.platform } = {}) {
  let files;
  try {
    files = await openFiles(pid, platform);
  } catch {
    return undefined;
  }
  const threads = new Map();
  for (const file of files) {
    const lock = LOCK_RE.exec(file);
    const id = (lock ?? LOG_RE.exec(file))?.[1];
    if (!id) continue;
    const thread = threads.get(id) ?? { id };
    // The lock file is made when the thread is opened, so its age is how long the thread has been open
    if (lock) thread.openedAt = await fs.promises.stat(file).then((st) => st.birthtimeMs || st.mtimeMs, () => undefined);
    threads.set(id, thread);
  }
  return [...threads.values()];
}

/**
 * Open threads this bridge may belong to, best guess first. Codex starts a bridge right after it
 * opens a thread, so that's the one opened closest to the bridge's own start, unless another
 * bridge has it.
 */
export function pickThread(open, { startedAt, taken = new Set() }) {
  const distance = (thread) => (thread.openedAt === undefined ? Infinity : Math.abs(thread.openedAt - startedAt));
  return open.filter((thread) => !taken.has(thread.id)).sort((a, b) => (distance(a) === distance(b) ? 0 : distance(a) - distance(b)));
}

/** A thread's session log, at `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl`. */
async function findLog(threadId, env) {
  if (!THREAD_ID_RE.test(threadId ?? '')) return undefined;
  const root = path.join(codexHome(env), 'sessions');
  const inDay = async (day) => {
    const file = (await fs.promises.readdir(day).catch(() => [])).find((f) => f.endsWith(`-${threadId}.jsonl`));
    return file && path.join(day, file);
  };

  // A version 7 id starts with the time the thread began, which is also the day it's filed under
  if (threadId[14] === '7') {
    const began = parseInt(threadId.replace('-', '').slice(0, 12), 16);
    for (const days of [0, -1, 1]) {
      const d = new Date(began + days * 86_400_000);
      const file = await inDay(path.join(root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')));
      if (file) return file;
    }
  }

  const subdirs = async (dir) =>
    (await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []))
      .filter((d) => d.isDirectory() && /^\d+$/.test(d.name))
      .map((d) => path.join(dir, d.name))
      .sort()
      .reverse();
  let checked = 0;
  for (const year of await subdirs(root)) {
    for (const month of await subdirs(year)) {
      for (const day of await subdirs(month)) {
        if (++checked > MAX_DAY_DIRS) return undefined;
        const file = await inDay(day);
        if (file) return file;
      }
    }
  }
  return undefined;
}

/**
 * What the first line (`session_meta`) of a thread's session log says: the folder it runs in, and
 * whether it's a helper another thread started rather than one a person talks to. Undefined when
 * there is no log yet: Codex writes it with the first message, and takes no queued ones before.
 */
export async function threadInfo(threadId, { env = process.env } = {}) {
  const file = await findLog(threadId, env);
  if (!file) return undefined;
  try {
    const meta = JSON.parse(await readFirstLine(file))?.payload;
    return {
      cwd: typeof meta?.cwd === 'string' ? meta.cwd : undefined,
      isHelper: Boolean(meta?.source && typeof meta.source === 'object' && 'subagent' in meta.source),
    };
  } catch {
    return undefined;
  }
}

/** The folder a Codex thread runs in. Undefined when not found. */
export async function threadCwd(threadId, opts) {
  return (await threadInfo(threadId, opts))?.cwd;
}

/** Queue `text` as the next user turn of a Codex thread. Rejects with Codex's error output. */
export async function queueMessage(codexBin, threadId, text) {
  try {
    await execFileAsync(codexBin, ['queue', '--thread', threadId, '--message', text], {
      timeout: QUEUE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
  } catch (err) {
    const detail = String(err.stderr || err.message || err).trim().split('\n').slice(-3).join(' ');
    throw new Error(`codex queue failed: ${detail}`);
  }
}

/**
 * Antigravity (agy) host helpers:
 * - Detects whether an Antigravity (`agy`) process started this server.
 * - Discovers the parent process working folder (`projectDir`) and active `conversationId`
 *   (from `lsof` / `/proc/<pid>/fd` on `~/.gemini/antigravity-cli/presence/<id>.lock`
 *   or `~/.gemini/antigravity-cli/cache/last_conversations.json`).
 * - Pushes incoming messages from Claude Code directly into the active Antigravity conversation
 *   using `~/.gemini/antigravity-cli/bin/agentapi send-message <conversationId> <text>`,
 *   triggering reactive wakeup just like `codex queue` does in Codex.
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
const CONV_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCK_RE = /\/presence\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i;
const AGY_PROC_RE = /(?:^|[\\/])(?:agy|antigravity)(?:\b|$)/i;

export function agyDataDir(env = process.env) {
  return env.AGY_DATA_DIR || env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

export function defaultAgentApiBin(env = process.env) {
  return env.AGENTAPI_BIN || path.join(agyDataDir(env), 'bin', 'agentapi');
}

/**
 * Short Unix control socket path for an Antigravity conversation (stays well under macOS's 104-byte sun_path limit).
 */
export function controlSocketDir(env = process.env) {
  return env.CLAUDE_BRIDGE_SOCKET_DIR || '/tmp/cc-socks';
}

export function controlSocketPathFor(conversationId, env = process.env) {
  const dir = controlSocketDir(env);
  const key = conversationId ? String(conversationId).replace(/[^a-zA-Z0-9-]/g, '').slice(0, 12) : 'default';
  return path.join(dir, `agy-${key || 'default'}.ctrl`);
}

async function parentPidOf(pid, platform) {
  if (!Number.isInteger(pid) || pid <= 1) return undefined;
  try {
    if (platform === 'linux') {
      const stat = await fs.promises.readFile(`/proc/${pid}/stat`, 'utf8');
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ppid = Number(rest[1]);
      return Number.isInteger(ppid) && ppid > 0 ? ppid : undefined;
    }
    const { stdout } = await execFileAsync('ps', ['-o', 'ppid=', '-p', String(pid)], { timeout: 2000 });
    const ppid = Number(stdout.trim());
    return Number.isInteger(ppid) && ppid > 0 ? ppid : undefined;
  } catch {
    return undefined;
  }
}

async function ancestorPids(startPid, platform, maxDepth = 8) {
  const pids = [];
  const seen = new Set();
  let current = startPid;
  for (let i = 0; i < maxDepth && Number.isInteger(current) && current > 1 && !seen.has(current); i++) {
    seen.add(current);
    pids.push(current);
    current = await parentPidOf(current, platform);
  }
  return pids;
}

/**
 * Resolve ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN for `agentapi`.
 * MCP servers spawned by `agy` do not inherit those env vars, so we look them up in
 * `~/.gemini/antigravity-cli/daemon/*.json` by matching ancestor PIDs.
 */
export async function discoverDaemonEnv({ ppid = process.ppid, platform = process.platform, env = process.env } = {}) {
  if (env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN) {
    return {
      ANTIGRAVITY_LS_ADDRESS: env.ANTIGRAVITY_LS_ADDRESS,
      ANTIGRAVITY_CSRF_TOKEN: env.ANTIGRAVITY_CSRF_TOKEN,
    };
  }

  const daemonDir = path.join(agyDataDir(env), 'daemon');
  let files;
  try {
    files = await fs.promises.readdir(daemonDir);
  } catch {
    return {};
  }

  const byPid = new Map();
  await Promise.all(
    files
      .filter((f) => f.endsWith('.json'))
      .map(async (f) => {
        try {
          const data = JSON.parse(await fs.promises.readFile(path.join(daemonDir, f), 'utf8'));
          const port = data?.httpPort > 0 ? data.httpPort : data?.httpsPort > 0 ? data.httpsPort : 0;
          if (Number.isInteger(data?.pid) && port > 0 && typeof data?.csrfToken === 'string' && data.csrfToken) {
            const address = data.httpPort > 0 ? `localhost:${data.httpPort}` : `https://localhost:${data.httpsPort}`;
            byPid.set(data.pid, {
              ANTIGRAVITY_LS_ADDRESS: address,
              ANTIGRAVITY_CSRF_TOKEN: data.csrfToken,
            });
          }
        } catch {
          // ignore malformed or transient daemon files
        }
      })
  );

  if (byPid.size === 0) return {};

  const ancestors = await ancestorPids(ppid, platform);
  for (const pid of ancestors) {
    const match = byPid.get(pid);
    if (match) return match;
  }

  return {};
}

function newestLockConversationId(lockPaths) {
  if (lockPaths.length === 0) return undefined;
  if (lockPaths.length === 1) return LOCK_RE.exec(lockPaths[0])?.[1];
  let bestId;
  let bestMtime = -1;
  for (const p of lockPaths) {
    const id = LOCK_RE.exec(p)?.[1];
    if (!id) continue;
    let mtime = 0;
    try {
      mtime = fs.statSync(p).mtimeMs;
    } catch {
      // ignore
    }
    if (mtime >= bestMtime) {
      bestMtime = mtime;
      bestId = id;
    }
  }
  return bestId;
}

async function inspectParentProcess(pid, platform) {
  if (platform === 'linux') {
    const [exe, cwd, cmdline, fdNames] = await Promise.all([
      fs.promises.readlink(`/proc/${pid}/exe`).catch(() => undefined),
      fs.promises.readlink(`/proc/${pid}/cwd`).catch(() => undefined),
      fs.promises.readFile(`/proc/${pid}/cmdline`, 'utf8').then((s) => s.split('\0').join(' '), () => ''),
      fs.promises
        .readdir(`/proc/${pid}/fd`)
        .then((fds) => Promise.all(fds.map((fd) => fs.promises.readlink(`/proc/${pid}/fd/${fd}`).catch(() => ''))))
        .catch(() => []),
    ]);
    const lockPaths = fdNames.filter((p) => LOCK_RE.test(p));
    const conversationId = newestLockConversationId(lockPaths);
    const isAgy = AGY_PROC_RE.test(exe || '') || AGY_PROC_RE.test(cmdline || '');
    return { exe, cwd, command: cmdline, conversationId, isAgy };
  }

  const [exe, command, lsofOut] = await Promise.all([
    execFileAsync('ps', ['-o', 'comm=', '-p', String(pid)]).then((r) => r.stdout.trim(), () => undefined),
    execFileAsync('ps', ['-o', 'command=', '-p', String(pid)]).then((r) => r.stdout.trim(), () => ''),
    execFileAsync('lsof', ['-n', '-P', '-a', '-p', String(pid), '-Fn'], { timeout: 3000 }).then((r) => r.stdout, () => ''),
  ]);

  let cwd;
  const lockPaths = [];
  const lines = lsofOut.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === 'fcwd' && lines[i + 1]?.startsWith('n')) {
      cwd = lines[i + 1].slice(1);
    }
    if (line.startsWith('n')) {
      const target = line.slice(1);
      if (LOCK_RE.test(target)) lockPaths.push(target);
    }
  }
  const conversationId = newestLockConversationId(lockPaths);
  const isAgy = AGY_PROC_RE.test(exe || '') || AGY_PROC_RE.test(command || '');
  return { exe, cwd, command, conversationId, isAgy };
}

/**
 * Returns true if the parent process looks like Antigravity (`agy`).
 */
export async function isAgyParent({ ppid = process.ppid, platform = process.platform } = {}) {
  try {
    if (platform === 'linux') {
      const [exe, cmdline] = await Promise.all([
        fs.promises.readlink(`/proc/${ppid}/exe`).catch(() => ''),
        fs.promises.readFile(`/proc/${ppid}/cmdline`, 'utf8').then((s) => s.split('\0').join(' '), () => ''),
      ]);
      return AGY_PROC_RE.test(exe) || AGY_PROC_RE.test(cmdline);
    }
    const [exe, command] = await Promise.all([
      execFileAsync('ps', ['-o', 'comm=', '-p', String(ppid)]).then((r) => r.stdout.trim(), () => ''),
      execFileAsync('ps', ['-o', 'command=', '-p', String(ppid)]).then((r) => r.stdout.trim(), () => ''),
    ]);
    return AGY_PROC_RE.test(exe) || AGY_PROC_RE.test(command);
  } catch {
    return false;
  }
}

/**
 * Fallback lookup for conversationId from Antigravity's per-workspace last_conversations cache.
 * Only used when not running directly under a live `agy` parent (e.g. standalone CLI invocation),
 * and never guesses an unrelated conversation from global presence locks.
 */
export function fallbackConversationInfo(preferredCwd, env = process.env) {
  if (!preferredCwd) return { conversationId: undefined, cwd: preferredCwd };
  const dataDir = agyDataDir(env);
  const lastConvFile = path.join(dataDir, 'cache', 'last_conversations.json');

  let lastConversations = {};
  try {
    lastConversations = JSON.parse(fs.readFileSync(lastConvFile, 'utf8')) || {};
  } catch {
    // ignore missing or unreadable cache
  }

  const id = lastConversations[preferredCwd];
  if (typeof id === 'string' && CONV_ID_RE.test(id)) {
    return { conversationId: id, cwd: preferredCwd };
  }

  return { conversationId: undefined, cwd: preferredCwd };
}

/**
 * Inspect the Antigravity process that started this bridge.
 */
export async function inspectHost({ ppid = process.ppid, platform = process.platform, env = process.env } = {}) {
  const agentApiBin = defaultAgentApiBin(env);
  const [info, daemonEnv] = await Promise.all([
    inspectParentProcess(ppid, platform).catch(() => ({})),
    discoverDaemonEnv({ ppid, platform, env }).catch(() => ({})),
  ]);

  let conversationId = env.AGY_CONVERSATION_ID || env.ANTIGRAVITY_CONVERSATION_ID || info.conversationId;
  let projectDir = env.AGY_PROJECT_DIR || info.cwd;

  // When our parent is a live `agy` process without an open lock file yet, the new conversation
  // hasn't started — do not fall back to last_conversations.json (which points to the previous chat).
  if (!conversationId && !info.isAgy) {
    const fb = fallbackConversationInfo(projectDir || env.PWD || process.cwd(), env);
    conversationId = fb.conversationId;
    if (!projectDir && fb.cwd) projectDir = fb.cwd;
  }

  if (conversationId && !projectDir) {
    projectDir = await conversationCwd(agentApiBin, conversationId, daemonEnv);
  }

  return {
    agentApiBin,
    conversationId: conversationId && CONV_ID_RE.test(conversationId) ? conversationId : undefined,
    projectDir: projectDir || env.PWD || process.cwd(),
    daemonEnv,
    isAgyParent: Boolean(info.isAgy),
  };
}

export function conversationIdOf(meta, fallbackId) {
  const id = meta?.conversationId ?? meta?.threadId ?? fallbackId;
  return typeof id === 'string' && CONV_ID_RE.test(id) ? id : fallbackId;
}

/**
 * Query `agentapi get-conversation-metadata <conversationId>` to resolve its workspace directory.
 */
export async function conversationCwd(agentApiBin, conversationId, extraEnv = {}) {
  if (!CONV_ID_RE.test(conversationId ?? '')) return undefined;
  try {
    const { stdout } = await execFileAsync(agentApiBin, ['get-conversation-metadata', conversationId], {
      timeout: 5000,
      env: { ...process.env, ...extraEnv },
    });
    const parsed = JSON.parse(stdout);
    const uri =
      parsed?.response?.conversationMetadata?.metadata?.workspaceUris?.[0] ??
      parsed?.response?.conversationMetadata?.metadata?.workspaces?.[0]?.workspaceFolderAbsoluteUri;
    if (typeof uri === 'string' && uri.startsWith('file://')) {
      return decodeURIComponent(uri.slice('file://'.length));
    }
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * Push `text` into an active Antigravity conversation via `agentapi send-message`.
 */
export async function queueMessage(agentApiBin, conversationId, text, title = 'Claude Code', extraEnv = {}) {
  if (!conversationId) {
    throw new Error('no Antigravity conversationId discovered yet');
  }
  try {
    await execFileAsync(agentApiBin, ['send-message', `--title=${title}`, conversationId, text], {
      timeout: QUEUE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, ...extraEnv },
    });
  } catch (err) {
    const detail = String(err.stderr || err.message || err).trim().split('\n').slice(-3).join(' ');
    throw new Error(`agentapi send-message failed: ${detail}`);
  }
}

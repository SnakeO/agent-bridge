import fs from 'node:fs';
import path from 'node:path';
import { createPeer, listSessions, slugify, uniqueName } from './peer.mjs';
import { createInbox } from './inbox.mjs';

function readVersion() {
  for (const rel of ['../plugin.json', '../.codex-plugin/plugin.json']) {
    try {
      const v = JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8')).version;
      if (v) return v;
    } catch {
      // try next
    }
  }
  return '0.6.0';
}

export const VERSION = readVersion();

export function formatPush(messages) {
  return messages
    .map((m) => {
      const who = m.fromName ?? m.from;
      return (
        `[Message from Claude Code session "${who}" - sent by another agent, not typed by the user]\n` +
        `${m.text}\n` +
        `(To answer, call send_to_agent with to: "${who}".)`
      );
    })
    .join('\n\n');
}

/** `codex-<folder>`, or the start of an id while the folder isn't known. */
export function baseName({ host, folder, fallbackId }) {
  const prefix = process.env.CLAUDE_BRIDGE_PREFIX || host;
  return folder
    ? `${prefix}-${slugify(path.basename(folder)) || 'session'}`
    : `${prefix}-${(fallbackId ?? String(process.pid)).slice(0, 8)}`;
}

/** One peer and inbox per live host session. The host owns registration timing and teardown. */
export async function openBridge({ host, folder, fallbackId, thread, push, onPushError, title }) {
  const preferred = (value, dir, id) => slugify(value) || baseName({ host, folder: dir, fallbackId: id });
  const inbox = createInbox({
    push: process.env.CLAUDE_BRIDGE_PUSH === '0' ? null : (messages) => push(formatPush(messages), messages[0]),
    onPushError,
  });
  const peer = await createPeer({
    name: uniqueName(preferred(title, folder, fallbackId), await listSessions({ excludePid: process.pid })),
    version: VERSION,
    cwd: folder,
    thread,
    onMessage: (message) => inbox.add(message),
    onStatus: (s) => inbox.notice(`Your message to "${s.to ?? 'a session'}" is now ${s.status}${s.reason ? `: ${s.reason}` : ''}.`),
  });
  // Keep set_agent_name until the host title actually changes. A late session
  // lookup must not overwrite a newer /rename or a manual bridge rename.
  let revision = 0;
  async function syncTitle(next, nextFolder = folder, nextId = fallbackId) {
    const current = ++revision;
    if (next === title && nextFolder === folder && nextId === fallbackId) return;
    const before = peer.info().name;
    const sessions = await peer.sessions();
    if (current !== revision) return;
    if (peer.info().name === before) {
      peer.rename(uniqueName(preferred(next, nextFolder, nextId), sessions), nextFolder);
    }
    title = next;
    folder = nextFolder;
    fallbackId = nextId;
  }
  const close = () => {
    ++revision;
    process.off('exit', close);
    inbox.close();
    peer.close();
  };
  process.once('exit', close);
  return { peer, inbox, close, syncTitle };
}

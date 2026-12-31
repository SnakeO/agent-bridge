import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import agentBridge from '../plugins/agent-bridge/server/omp.mjs';
import { socketAddress } from '../plugins/agent-bridge/server/peer.mjs';
import { claudeFrame, fakeClaude, tempDir, waitFor, writeLines, writeRecord } from './helpers.mjs';

async function startOmp(t, { push = true } = {}) {
  const dir = tempDir(t);
  const registry = path.join(dir, 'sessions');
  const record = path.join(registry, `${process.pid}.json`);
  const socket = path.join(dir, `${process.pid}.sock`);
  const original = process.env;
  process.env = { ...original, CLAUDE_CONFIG_DIR: dir, CLAUDE_BRIDGE_SOCKET_DIR: dir,
    CLAUDE_BRIDGE_PREFIX: '', CLAUDE_BRIDGE_PUSH: push ? '1' : '0' };
  t.after(() => { process.env = original; });

  const claude = await fakeClaude(t, path.join(dir, 'claude.sock'), (frame) => [{
    type: 'control', action: 'peer_message_status', orig_msg_id: frame.msg_id, status: 'held', reason: 'approval',
  }]);
  writeRecord(registry, { pid: process.ppid, name: 'reviewer', kind: 'interactive', messagingSocketPath: claude.socketPath });
  const reply = (text) => writeLines(socket, [claudeFrame({ from: socketAddress(claude.socketPath), fromName: 'reviewer', text })]);
  const events = new Map();
  const tools = new Map();
  const pushes = [];
  const warnings = [];
  const ctx = { cwd: '/work/My App', agent: { kind: 'main' }, ui: { notify: (text) => warnings.push(text) } };
  const pi = {
    on: (event, fn) => events.set(event, fn),
    registerTool: (tool) => tools.set(tool.name, tool),
    sendUserMessage: (text, options) => pushes.push({ text, options }),
  };
  agentBridge(pi);
  const emit = (type, args) => events.get(type)(args, ctx);
  t.after(() => emit('session_shutdown'));
  async function call(name, args = {}, signal) {
    const result = await tools.get(name).execute('id', args, signal, undefined, ctx);
    return result.content[0].text;
  }
  return { call, emit, ctx, pi, record, socket, claude, reply, pushes, warnings };
}

test('omp: concurrent first calls share a peer, held send, attributed follow-up, waiting read and cleanup', async (t) => {
  const s = await startOmp(t);
  assert.equal(fs.existsSync(s.record), false);
  const [list] = await Promise.all([s.call('list_agents'), s.call('read_agent_messages')]);
  assert.match(list, /This bridge is "omp-my-app"/);
  assert.match(list, /"reviewer"/);
  await s.call('set_agent_name', { name: 'omp-review' });
  assert.equal(JSON.parse(fs.readFileSync(s.record)).name, 'omp-review');
  const sent = await s.call('send_to_agent', { to: 'reviewer', message: 'Check the patch.' });
  assert.match(sent, /^Held by "reviewer"/);
  assert.match(s.claude.frames[0].message.content, /from-name="omp-review">\nCheck the patch\./);
  await s.reply('Looks good.');
  const message = await waitFor(() => s.pushes[0]);
  assert.deepEqual(message.options, { attribution: 'agent', deliverAs: 'followUp' });
  assert.match(message.text, /session "reviewer" - sent by another agent, not typed by the user\]\nLooks good\./);
  assert.match(await s.call('read_agent_messages'), /1 message was pushed into this omp session/);
  const reading = s.call('read_agent_messages', { wait_seconds: 3 });
  await s.reply('One more thing.');
  assert.match(await reading, /One more thing\./);
  assert.match(await s.call('read_agent_messages'), /^No new messages from agents\.$/);
  await s.emit('session_shutdown');
  assert.equal(fs.existsSync(s.record), false);
  assert.equal(fs.existsSync(s.socket), false);
  assert.equal(s.pushes.length, 1);
});

test('omp: registers on session_start for main session only', async (t) => {
  const s = await startOmp(t);
  s.ctx.agent.kind = 'sub';
  await s.emit('session_start');
  assert.equal(fs.existsSync(s.record), false);
  s.ctx.agent.kind = 'main';
  await s.emit('session_start');
  assert.equal(fs.existsSync(s.record), true);
  assert.equal(JSON.parse(fs.readFileSync(s.record, 'utf8')).name, 'omp-my-app');
});

test('omp: no cross-session inbox or subagent takeover with push disabled', async (t) => {
  const s = await startOmp(t, { push: false });
  s.ctx.agent.kind = 'sub';
  await assert.rejects(s.call('list_agents'), /main omp session/);
  assert.equal(fs.existsSync(s.record), false);
  s.ctx.agent.kind = 'main';
  await s.call('list_agents');
  await s.reply('For the original session only.');
  s.ctx.cwd = '/work/Another';
  await s.emit('session_switch');
  assert.equal(fs.existsSync(s.socket), true);
  assert.match(await s.call('list_agents'), /"omp-another"/);
  assert.match(await s.call('read_agent_messages'), /^No new messages/);
  await s.reply('New inbox.');
  assert.match(await s.call('read_agent_messages'), /New inbox\./);
  const abort = new AbortController();
  const waiting = s.call('read_agent_messages', { wait_seconds: 3 }, abort.signal);
  abort.abort();
  assert.match(await waiting, /^No new messages/);
  await s.emit('session_branch', { reason: 'fork' });
  assert.equal(fs.existsSync(s.record), false);
});

test('omp: manual titles update the live sender without losing the inbox or following automatic titles', async (t) => {
  const s = await startOmp(t, { push: false });
  const name = () => JSON.parse(fs.readFileSync(s.record)).name;
  const listeners = new Set();
  let title = 'Generated session description';
  const manager = s.ctx.sessionManager = {
    titleSource: 'auto',
    getSessionName: () => title,
    onSessionNameChanged(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const rename = async (text) => {
    title = text;
    manager.titleSource = 'user';
    await Promise.all([...listeners].map((fn) => fn()));
  };
  await s.emit('session_start');
  assert.equal(name(), 'omp-my-app');
  await s.reply('Keep this pending.');
  await rename('API: Backend');
  assert.equal(name(), 'api-backend');
  await rename('\u{1f5a5}\ufe0f VME: vme-omp');
  assert.equal(name(), 'vme-omp');
  assert.match(await s.call('read_agent_messages'), /Keep this pending/);
  await s.call('send_to_agent', { to: 'reviewer', message: 'Check.' });
  assert.match(s.claude.frames[0].message.content, /from-name="vme-omp"/);
  await rename('reviewer');
  assert.equal(name(), 'reviewer-2');
  await s.emit('session_switch');
  assert.equal(name(), 'reviewer-2');
  assert.equal(listeners.size, 1);
  await s.emit('session_shutdown');
  assert.equal(listeners.size, 0);
});

test('omp: a rejected follow-up stays available to read', async (t) => {
  const s = await startOmp(t);
  s.pi.sendUserMessage = async () => { throw new Error('queue unavailable'); };
  await s.call('list_agents');
  await s.reply('Retry by reading.');
  await waitFor(() => s.warnings.length > 0);
  assert.match(await s.call('read_agent_messages'), /Retry by reading\./);
});

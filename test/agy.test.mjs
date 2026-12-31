import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import {
  controlSocketPathFor,
  conversationCwd,
  conversationIdOf,
  discoverDaemonEnv,
  fallbackConversationInfo,
  queueMessage,
} from '../plugins/agent-bridge/server/agy.mjs';
import { readProcStart, socketAddress } from '../plugins/agent-bridge/server/peer.mjs';
import { claudeFrame, fakeClaude, tempDir, waitFor, writeLines, writeRecord } from './helpers.mjs';

const SERVER = new URL('../plugins/agent-bridge/server/index.mjs', import.meta.url).pathname;
const CLI = new URL('../plugins/agent-bridge/server/cli.mjs', import.meta.url).pathname;
const CONV = '9ebce8fd-3281-4da0-9540-912b443d311d';

test('conversationIdOf validates UUIDs and falls back cleanly', () => {
  assert.equal(conversationIdOf({ conversationId: CONV }), CONV);
  assert.equal(conversationIdOf({ threadId: CONV }), CONV);
  assert.equal(conversationIdOf({ conversationId: '../../etc' }, CONV), CONV);
  assert.equal(conversationIdOf(undefined), undefined);
});

test('fallbackConversationInfo matches preferredCwd and refuses unrelated sessions', (t) => {
  const dataDir = tempDir(t);
  fs.mkdirSync(path.join(dataDir, 'cache'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'presence'), { recursive: true });

  const otherId = '11111111-2222-3333-4444-555555555555';
  fs.writeFileSync(
    path.join(dataDir, 'cache', 'last_conversations.json'),
    JSON.stringify({ '/work/my-app': CONV, '/work/other': otherId })
  );
  fs.writeFileSync(path.join(dataDir, 'presence', `${CONV}.lock`), '');

  const hit = fallbackConversationInfo('/work/my-app', { AGY_DATA_DIR: dataDir });
  assert.deepEqual(hit, { conversationId: CONV, cwd: '/work/my-app' });

  const unknown = fallbackConversationInfo(undefined, { AGY_DATA_DIR: dataDir });
  assert.deepEqual(unknown, { conversationId: undefined, cwd: undefined });

  const unmatched = fallbackConversationInfo('/work/unseen', { AGY_DATA_DIR: dataDir });
  assert.deepEqual(unmatched, { conversationId: undefined, cwd: '/work/unseen' });
});

test('discoverDaemonEnv resolves LS address and CSRF token from ancestor daemon file', async (t) => {
  const dataDir = tempDir(t);
  fs.mkdirSync(path.join(dataDir, 'daemon'), { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'daemon', 'cli_61909.json'),
    JSON.stringify({ pid: process.pid, httpPort: 61909, httpsPort: 0, csrfToken: 'tok-123' })
  );
  fs.writeFileSync(
    path.join(dataDir, 'daemon', 'cli_99999.json'),
    JSON.stringify({ pid: 9999999, httpPort: 99999, httpsPort: 0, csrfToken: 'wrong' })
  );

  const found = await discoverDaemonEnv({ ppid: process.pid, env: { AGY_DATA_DIR: dataDir } });
  assert.deepEqual(found, {
    ANTIGRAVITY_LS_ADDRESS: 'localhost:61909',
    ANTIGRAVITY_CSRF_TOKEN: 'tok-123',
  });

  const explicit = await discoverDaemonEnv({
    ppid: 9999998,
    env: { AGY_DATA_DIR: dataDir, ANTIGRAVITY_LS_ADDRESS: 'localhost:1111', ANTIGRAVITY_CSRF_TOKEN: 'env-tok' },
  });
  assert.deepEqual(explicit, {
    ANTIGRAVITY_LS_ADDRESS: 'localhost:1111',
    ANTIGRAVITY_CSRF_TOKEN: 'env-tok',
  });
});

test('conversationCwd resolves workspace URI from agentapi metadata', async (t) => {
  const dir = tempDir(t);
  const stub = path.join(dir, 'agentapi');
  fs.writeFileSync(
    stub,
    `#!${process.execPath}\nconsole.log(JSON.stringify({ response: { conversationMetadata: { metadata: { workspaceUris: ['file:///work/My%20App'] } } } }));\n`,
    { mode: 0o755 }
  );
  assert.equal(await conversationCwd(stub, CONV), '/work/My App');
  assert.equal(await conversationCwd(stub, 'not-a-uuid'), undefined);
});

test('queueMessage invokes agentapi send-message with title, conversationId, and text', async (t) => {
  const dir = tempDir(t);
  const argsFile = path.join(dir, 'args.json');
  const stub = path.join(dir, 'agentapi');
  fs.writeFileSync(
    stub,
    `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));\n`,
    { mode: 0o755 }
  );

  await queueMessage(stub, CONV, 'hello\nworld', 'Claude Code (vme)');
  assert.deepEqual(JSON.parse(fs.readFileSync(argsFile, 'utf8')), [
    'send-message',
    '--title=Claude Code (vme)',
    CONV,
    'hello\nworld',
  ]);

  const failing = path.join(dir, 'agentapi-fail');
  fs.writeFileSync(
    failing,
    `#!${process.execPath}\nconsole.error('Error: conversation not found'); process.exit(1);\n`,
    { mode: 0o755 }
  );
  await assert.rejects(queueMessage(failing, CONV, 'x'), /agentapi send-message failed: .*conversation not found/);
});

async function startAgyServer(t) {
  const config = tempDir(t);
  const socks = tempDir(t, 'ags-');
  const agyData = tempDir(t);
  const registry = path.join(config, 'sessions');

  const claude = await fakeClaude(t, path.join(socks, `${process.pid}.sock`));
  writeRecord(registry, {
    pid: process.pid,
    procStart: await readProcStart(process.pid),
    kind: 'interactive',
    name: 'fake-claude',
    status: 'idle',
    cwd: '/work/app',
    messagingSocketPath: claude.socketPath,
    updatedAt: Date.now(),
  });

  const pushed = path.join(agyData, 'pushed.jsonl');
  const stub = path.join(agyData, 'agentapi');
  fs.writeFileSync(
    stub,
    `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === 'get-conversation-metadata') {
  console.log(JSON.stringify({ response: { conversationMetadata: { metadata: { workspaceUris: ['file:///work/Agy%20Project'] } } } }));
} else {
  fs.appendFileSync(${JSON.stringify(pushed)}, JSON.stringify(args) + '\\n');
}
`,
    { mode: 0o755 }
  );

  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    CLAUDE_CONFIG_DIR: config,
    CLAUDE_BRIDGE_SOCKET_DIR: socks,
    CLAUDE_BRIDGE_HOST: 'agy',
    AGY_DATA_DIR: agyData,
    AGY_CONVERSATION_ID: CONV,
    AGY_PROJECT_DIR: '/work/Agy Project',
    AGENTAPI_BIN: stub,
  };

  const child = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
  t.after(() => child.kill('SIGKILL'));

  const responses = [];
  let buffer = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n')) !== -1) {
      responses.push(JSON.parse(buffer.slice(0, i)));
      buffer = buffer.slice(i + 1);
    }
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));

  let nextId = 1;
  const request = async (method, params) => {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return waitFor(() => responses.find((r) => r.id === id), {
      what: `${method} response (stderr: ${stderr})`,
      timeoutMs: 10_000,
    });
  };
  const call = async (name, args = {}) => {
    const response = await request('tools/call', { name, arguments: args });
    return response.result;
  };
  const pushedCalls = () =>
    fs.existsSync(pushed) ? fs.readFileSync(pushed, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const record = () => {
    const file = path.join(registry, `${child.pid}.json`);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
  };
  return { child, exited, request, call, claude, pushedCalls, record, env, socks };
}

test('agy: follow the saved conversation title, not another chat or its preview', async (t) => {
  const s = await startAgyServer(t);
  await waitFor(() => s.record());
  const file = path.join(s.env.AGY_DATA_DIR, 'conversation_summaries.db');
  const sql = (statement) => execFileSync('sqlite3', [file, statement]);
  sql(`CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT);
       INSERT INTO conversation_summaries VALUES ('${CONV}', 'Build Review', 'Not a name'), ('other', 'Other', '');`);
  await waitFor(() => s.record()?.name === 'build-review', { what: 'Antigravity /rename' });
  sql(`UPDATE conversation_summaries SET title = 'Second Title' WHERE conversation_id = '${CONV}'`);
  assert.match((await s.call('list_agents')).content[0].text, /This bridge is "second-title"/);
});

test('agy end to end: eager startup register, send, agentapi push, cli control socket, cleanup', async (t) => {
  const s = await startAgyServer(t);

  const init = await s.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'antigravity', version: 'test' },
  });
  assert.equal(init.result.serverInfo.name, 'agent-bridge');
  assert.match(init.result.instructions, /not the user/);

  // Registers eagerly on startup without waiting for a tool call
  const startupRec = await waitFor(() => s.record(), { what: 'eager startup registration', timeoutMs: 5_000 });
  assert.equal(startupRec.name, 'agy-agy-project');
  assert.equal(startupRec.cwd, '/work/Agy Project');

  const sessions = await s.call('list_agents');
  assert.match(sessions.content[0].text, /This bridge is "agy-agy-project"/);
  assert.match(sessions.content[0].text, /"fake-claude": idle, \/work\/app/);

  // cli.mjs shares the same live peer via the control socket
  const ctrlSock = controlSocketPathFor(CONV, s.env);
  await waitFor(() => fs.existsSync(ctrlSock), { what: 'control socket' });
  const cliOut = await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [CLI, 'list'], { env: s.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.setEncoding('utf8').on('data', (c) => (out += c));
    p.stderr.setEncoding('utf8').on('data', (c) => (err += c));
    p.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`cli exited ${code}: ${err}`))));
  });
  assert.match(cliOut, /This bridge is "agy-agy-project"/);

  const sent = await s.call('send_to_agent', { to: 'fake-claude', message: 'Check the build?' });
  assert.match(sent.content[0].text, /^Delivered to "fake-claude"/);
  await waitFor(() => s.claude.frames.length === 1, { what: 'frame at fake Claude' });
  const frame = s.claude.frames[0];
  assert.match(frame.message.content, /from-name="agy-agy-project">\nCheck the build\?\n</);

  // Incoming reply pushes into Antigravity via `agentapi send-message`
  const bridgeSocket = decodeURIComponent(frame.from.slice(4));
  await writeLines(bridgeSocket, [
    claudeFrame({ from: socketAddress(s.claude.socketPath), fromName: 'fake-claude', text: 'Build is green.' }),
  ]);
  const [pushed] = await waitFor(() => s.pushedCalls().length && s.pushedCalls(), {
    what: 'agentapi send-message call',
    timeoutMs: 20_000,
  });
  assert.deepEqual(pushed.slice(0, 3), ['send-message', '--title=Claude Code (fake-claude)', CONV]);
  assert.match(pushed[3], /^\[Message from Claude Code session "fake-claude"[^\n]*\]\nBuild is green\.\n/);

  const afterPush = await s.call('read_agent_messages');
  assert.match(afterPush.content[0].text, /No new messages[\s\S]*1 message was pushed into this Antigravity conversation/);

  // Closing stdin cleans up peer socket, control socket, and registry record
  const peerSock = s.record().messagingSocketPath;
  s.child.stdin.end();
  const { code } = await s.exited;
  assert.equal(code, 0);
  assert.equal(s.record(), undefined);
  assert.equal(fs.existsSync(peerSock), false);
  assert.equal(fs.existsSync(ctrlSock), false);
});

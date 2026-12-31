import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readProcStart, socketAddress } from '../plugins/agent-bridge/server/peer.mjs';
import { claudeFrame, fakeClaude, tempDir, waitFor, writeLines, writeRecord } from './helpers.mjs';

const SERVER = new URL('../plugins/agent-bridge/server/index.mjs', import.meta.url).pathname;

// A Codex app runs many threads in one process. It starts a bridge for each, and doesn't say which is whose.

const [ONE, TWO, HELPER] = ['1', '2', '3'].map((n) => `0190a1b2-c3d4-7e5f-8a9b-00000000000${n}`);

/** This test process stands in for the Codex app: it holds the files of its threads open and starts a bridge for each. */
async function codexApp(t) {
  const [config, socks, home] = [tempDir(t), tempDir(t, 'ccs-'), tempDir(t)];
  const registry = path.join(config, 'sessions');
  const claude = await fakeClaude(t, path.join(socks, `${process.pid}.sock`));
  writeRecord(registry, { pid: process.pid, procStart: await readProcStart(process.pid), kind: 'interactive', name: 'fake-claude', status: 'idle', cwd: '/work/app', messagingSocketPath: claude.socketPath, updatedAt: Date.now() });
  const locks = path.join(home, 'thread-writer-locks');
  const day = path.join(home, 'sessions', '2026', '10', '27');
  fs.mkdirSync(locks);
  fs.mkdirSync(day, { recursive: true });
  const queued = path.join(home, 'queued.jsonl');
  const stub = path.join(home, 'codex');
  fs.writeFileSync(stub, `#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(queued)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`, { mode: 0o755 });

  const open = new Map();
  const close = (id) => {
    if (!open.has(id)) return;
    fs.closeSync(open.get(id));
    open.delete(id);
    fs.rmSync(path.join(locks, `${id}.lock`), { force: true });
  };
  t.after(() => [...open.keys()].forEach(close));

  return {
    claude,
    close,
    openThread: (id) => open.set(id, fs.openSync(path.join(locks, `${id}.lock`), 'w')),
    rename: (id, thread_name) => fs.appendFileSync(path.join(home, 'session_index.jsonl'), JSON.stringify({ id, thread_name }) + '\n'),
    firstMessage: (id, cwd, source = 'vscode') => fs.writeFileSync(path.join(day, `rollout-x-${id}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id, cwd, source } }) + '\n'),
    queued: () => (fs.existsSync(queued) ? fs.readFileSync(queued, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
    startBridge(env = {}) {
      const child = spawn(process.execPath, [SERVER], {
        env: { PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_CONFIG_DIR: config, CLAUDE_BRIDGE_SOCKET_DIR: socks, CODEX_HOME: home, CODEX_CLI_PATH: stub, ...env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      t.after(() => child.kill('SIGKILL'));
      let out = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => (out += chunk));
      let id = 0;
      return {
        record() {
          const file = path.join(registry, `${child.pid}.json`);
          try {
            return JSON.parse(fs.readFileSync(file, 'utf8'));
          } catch {
            return undefined;
          }
        },
        async call(name, threadId, args = {}) {
          const mine = ++id;
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mine, method: 'tools/call', params: { name, arguments: args, _meta: { threadId } } }) + '\n');
          const line = await waitFor(() => out.split('\n').slice(0, -1).map((l) => JSON.parse(l)).find((m) => m.id === mine), { what: name, timeoutMs: 10_000 });
          return line.result.content[0].text;
        },
      };
    },
  };
}
const soon = { timeoutMs: 12_000 };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('a Codex thread connects by itself, and a message reaches it before it ever used the bridge', async (t) => {
  const app = await codexApp(t);
  app.openThread(ONE);
  const bridge = app.startBridge();

  // Codex takes no message for a thread that has none yet, so it isn't offered to anyone until then
  await pause(2500);
  assert.equal(bridge.record(), undefined);

  app.firstMessage(ONE, '/work/My Project');
  const record = await waitFor(() => bridge.record(), { what: 'registration', ...soon });
  assert.equal(record.name, 'codex-my-project');
  assert.equal(record.cwd, '/work/My Project');

  await writeLines(record.messagingSocketPath, [claudeFrame({ from: socketAddress(app.claude.socketPath), fromName: 'fake-claude', text: 'What should your hat look like?' })]);
  const [queued] = await waitFor(() => app.queued().length && app.queued(), { what: 'codex queue call', ...soon });
  assert.deepEqual(queued.slice(0, 4), ['queue', '--thread', ONE, '--message']);
  assert.match(queued[4], /What should your hat look like\?/);

  // It is still open when others come and go, and leaves the list when it is closed
  app.close(ONE);
  await waitFor(() => !bridge.record(), { what: 'leaving the list', timeoutMs: 20_000 });
});

test('two threads get a name each, and a tool call puts right who is who', async (t) => {
  const app = await codexApp(t);
  app.openThread(ONE);
  app.firstMessage(ONE, '/work/one');
  const first = app.startBridge();
  await waitFor(() => first.record(), { what: 'the first', ...soon });
  app.openThread(TWO);
  app.firstMessage(TWO, '/work/two');
  const second = app.startBridge();
  await waitFor(() => second.record(), { what: 'the second', ...soon });
  assert.deepEqual([first.record().name, second.record().name], ['codex-one', 'codex-two']);

  // Codex says who is calling. Here the guess was wrong, so the two change places
  assert.match(await first.call('list_agents', TWO), /This bridge is "codex-two/);
  await waitFor(() => second.record()?.cwd === '/work/one', { what: 'the other one to move', timeoutMs: 25_000 });
  assert.equal(first.record().cwd, '/work/two');
  assert.match(second.record().name, /^codex-one/);
});

test('a Codex title follows the thread, not the shared app process', async (t) => {
  const app = await codexApp(t);
  app.rename(ONE, 'First task');
  app.rename(TWO, 'Second task');
  const bridge = app.startBridge({ CLAUDE_BRIDGE_EAGER: '0' });
  assert.match(await bridge.call('list_agents', ONE), /This bridge is "first-task"/);
  assert.match(await bridge.call('list_agents', TWO), /This bridge is "second-task"/);
  app.rename(ONE, 'Changed elsewhere');
  assert.match(await bridge.call('list_agents', TWO), /This bridge is "second-task"/);
});

test('threads that are opened at the same moment end up with one bridge each', async (t) => {
  const app = await codexApp(t);
  const ids = [ONE, TWO, HELPER];
  ids.forEach(app.openThread);
  ids.forEach((id, n) => app.firstMessage(id, `/work/app-${n}`));
  const bridges = ids.map(() => app.startBridge());
  await waitFor(() => bridges.every((b) => b.record()), { what: 'all of them', ...soon });
  const settled = () => new Set(bridges.map((b) => b.record()?.codexThread?.id).filter(Boolean)).size === 3;
  await waitFor(settled, { what: 'one bridge each', timeoutMs: 6000 });
  assert.deepEqual(bridges.map((b) => b.record().name).sort(), ['codex-app-0', 'codex-app-1', 'codex-app-2']);
  for (const b of bridges) assert.equal(b.record().cwd, `/work/app-${ids.indexOf(b.record().codexThread.id)}`);
});

test('two threads in one folder get two names', async (t) => {
  const app = await codexApp(t);
  const bridges = [ONE, TWO].map((id) => {
    app.openThread(id);
    app.firstMessage(id, '/work/app');
    return app.startBridge();
  });
  const names = () => bridges.map((b) => b.record()?.name).sort().join();
  await waitFor(() => names() === 'codex-app,codex-app-2', { what: 'two names', ...soon });
  await pause(1500);
  assert.equal(names(), 'codex-app,codex-app-2');
  assert.equal(new Set(bridges.map((b) => b.record().codexThread.id)).size, 2);
});

test('helper threads and CLAUDE_BRIDGE_EAGER=0 stay out of the list', async (t) => {
  const app = await codexApp(t);
  app.openThread(HELPER);
  app.firstMessage(HELPER, '/work/app', { subagent: { thread_spawn: { depth: 1 } } });
  const helper = app.startBridge();
  await pause(3500);
  assert.equal(helper.record(), undefined);

  app.openThread(ONE);
  app.firstMessage(ONE, '/work/app');
  const quiet = app.startBridge({ CLAUDE_BRIDGE_EAGER: '0' });
  await waitFor(() => helper.record(), { what: 'a free thread to be taken', ...soon });
  assert.equal(quiet.record(), undefined);
});

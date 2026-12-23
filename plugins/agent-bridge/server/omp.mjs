import { openBridge } from './bridge.mjs';
import { createTools } from './tools.mjs';

/** Native tools keep the peer and its reply queue in the owning omp session. */
export default function agentBridge(pi) {
  let connection;

  function connect(ctx) {
    // Claude Code gives us one socket per PID. Subagents share their parent's process.
    if (ctx.agent.kind !== 'main') throw new Error('Use the bridge from the main omp session.');
    if (connection) return connection;

    const pending = openBridge({
      host: 'omp',
      folder: ctx.cwd,
      push(text) {
        if (connection !== pending) throw new Error('The omp session changed.');
        return pi.sendUserMessage(text, { attribution: 'agent', deliverAs: 'followUp' });
      },
      onPushError: () => ctx.ui.notify('Bridge delivery failed. Use read_agent_messages to read the reply.', 'warning'),
    }).catch((err) => {
      if (connection === pending) connection = undefined;
      throw err;
    });
    connection = pending;
    return pending;
  }

  async function disconnect() {
    const pending = connection;
    connection = undefined;
    if (pending) (await pending).close();
  }

  function registerOnStart(_event, ctx) {
    if (process.env.CLAUDE_BRIDGE_EAGER === '0') return;
    if (ctx?.agent?.kind !== 'main') return;
    return connect(ctx).catch(() => {});
  }

  pi.on('session_start', registerOnStart);
  pi.on('session_shutdown', disconnect);
  pi.on('session_switch', async (event, ctx) => {
    await disconnect();
    await registerOnStart(event, ctx);
  });
  pi.on('session_branch', (event) => {
    if (event.reason === 'fork' || event.reason === 'btw') return disconnect();
  });

  for (const tool of createTools({ host: 'omp', connect })) {
    pi.registerTool({
      name: tool.name,
      label: tool.annotations.title,
      description: tool.description,
      parameters: tool.inputSchema,
      async execute(_id, args, signal, _update, ctx) {
        const text = await tool.handler(args, { meta: ctx, signal });
        return { content: [{ type: 'text', text }] };
      },
    });
  }
}

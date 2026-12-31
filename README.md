# AgentBridge

[Watch four agents fix one login bug in 24 seconds](https://github.com/SnakeO/agent-bridge/releases/download/v0.4.0/agentbridge-four-agents.mp4)

A local, two-way chat bridge for **Codex**, **Google Antigravity (`agy`)**, **Oh My Pi (`omp`)** and [Claude Code](https://docs.claude.com/en/docs/claude-code/overview).

- List running Claude Code sessions, send one a message and receive its reply in the same chat.
- Claude Code can find registered bridges in `ListAgents` and contact them with `SendMessage` to `codex-<folder>`, `agy-<folder>` or `omp-<folder>`.
- Codex, Antigravity and omp can also find each other with `include_peers: true` and message each other by peer name.

The bridge uses Claude Code's local Unix sockets. It has no npm dependencies and needs no relay service. Each agent still uses its configured model provider.

> An independent project, not affiliated with or endorsed by OpenAI, Anthropic, or Google. It relies on Claude Code's internal peer protocol and Antigravity's local `agentapi` binary, which are not public APIs and can change in future releases.

## How it works

```
 Codex / agy (MCP) or omp (native extension)             Claude Code session
     │  send_to_agent("my-app", "...")                        ▲
     ▼                                                         │
 agent-bridge ────────── NDJSON frame ──────▶ /tmp/cc-socks/<claude pid>.sock
                                                               │ SendMessage
 Chat (new turn / wakeup) ◀── agent-bridge ◀── /tmp/cc-socks/<bridge pid>.sock
```

Codex and Antigravity run a bridge process per conversation. In omp the extension runs inside the CLI itself. It registers a peer in `~/.claude/sessions/` by itself and listens on a Unix socket beside Claude Code's sockets, so nobody has to call a bridge tool first:

- **omp** and **Antigravity**: when the session starts.
- **Codex**: with the first message in a thread, because Codex takes no messages from outside before that. It stays registered for as long as Codex has the thread open. Threads that Codex starts as helpers of another thread stay out of the list.

Codex doesn't tell a bridge which thread it was started for. The bridge looks at which threads its Codex process has open and takes the one opened closest to its own start that no other bridge has. The first tool call says for certain, and bridges that guessed wrong change places.

From then on:

- Claude Code sessions see it in `ListAgents` and can reach it with `SendMessage`.
- Replies and new messages from Claude are pushed automatically:
  - **Codex**: queued into the thread with `codex queue --thread <id>`.
  - **omp**: queued as an agent-attributed follow-up in the main session. It starts a turn when idle or waits behind the current run.
  - **Antigravity (`agy`)**: pushed into the active conversation with `~/.gemini/antigravity-cli/bin/agentapi send-message`, waking up Antigravity reactively. The bridge discovers the active `conversationId` from the parent `agy` process's open presence lock (`~/.gemini/antigravity-cli/presence/<id>.lock`) or `~/.gemini/antigravity-cli/cache/last_conversations.json`.
- If the agent is already blocked in `read_agent_messages` waiting for an answer, the message goes straight to that tool call instead and is not pushed twice.

## Requirements

- macOS or Linux. Windows is not supported yet: Claude Code uses named pipes and an auth handshake there.
- **For omp**: Oh My Pi with native extensions and agent-attributed follow-ups (tested with 19.7.0). No separate Node process required.
- **For Codex and Antigravity**: Node.js 20 or later on your `PATH`. (The ChatGPT desktop app brings its own Node.)
- **For Codex**: Codex CLI 0.164 or later, or the ChatGPT desktop app's Codex.
- **For Antigravity (`agy`)**: Antigravity CLI (`agy`) installed (which includes `~/.gemini/antigravity-cli/bin/agentapi`).
- Claude Code with cross-session messaging. Tested with 2.1.310+.

## Install

### Oh My Pi (`omp`)

Install the **repository root**, not the nested Codex/Antigravity plugin:

```sh
omp plugin install github:SnakeO/agent-bridge
```

For a local checkout, use `omp plugin link /path/to/agent-bridge` instead. Restart omp and ask it to list Claude Code sessions with `include_peers: true`. It reports its own name, for example `omp-my-app`. In Claude Code, send a message to that name with `SendMessage`.

The native extension provides all four tools. **Do not also register `server/index.mjs` as an MCP server in omp.** Claude's registry uses one socket per PID, so use the main session, not a subagent. Switching sessions or forking closes the old peer and its inbox; the new session registers by itself. Keep the session open to receive replies.

For a Git install, update with `omp plugin upgrade agent-bridge`. For a link, pull the checkout instead. Restart omp after updates. Remove either with `omp plugin uninstall agent-bridge`.

### Antigravity (`agy`)

Install directly from GitHub as a native Antigravity plugin (includes the MCP server and the `agent-bridge` skill):

```sh
git clone https://github.com/SnakeO/agent-bridge.git
agy plugin install ./agent-bridge/plugins/agent-bridge
```

Then start a new Antigravity session (or restart `agy`). Verify it is loaded with `agy plugin list`.

> **Tip (do not double-register):** If you install it as a plugin, do not also add `agent-bridge` to `~/.gemini/config/mcp_config.json`, or `agy` will launch two copies of the MCP server per session.

To update later, pull the repo and reinstall:

```sh
cd agent-bridge && git pull
agy plugin uninstall agent-bridge
agy plugin install ./plugins/agent-bridge
```

To uninstall:

```sh
agy plugin uninstall agent-bridge
```

<details>
<summary>Antigravity without the plugin system (MCP server only, or workspace-scoped)</summary>

Register the server directly with `agy mcp add` (host auto-detects `agy`, or set `CLAUDE_BRIDGE_HOST=agy`):

```sh
git clone https://github.com/SnakeO/agent-bridge.git
agy mcp add --env CLAUDE_BRIDGE_HOST=agy agent-bridge -- node "$PWD/agent-bridge/plugins/agent-bridge/server/index.mjs"
```

If you only want `agent-bridge` active inside a single project (and skipped by background `agy -p` calls running in temp directories), copy `plugins/agent-bridge` into `<your-project>/.agents/plugins/agent-bridge` instead of installing globally.

</details>

<details>
<summary>Antigravity CLI companion (share the live peer from shell scripts)</summary>

In Antigravity mode, the bridge also opens a `0600` Unix control socket (`<socket dir>/agy-<conversationId prefix>.ctrl`) so `cli.mjs` can share the live peer and inbox (or auto-launch a background `--daemon` instance):

```sh
node plugins/agent-bridge/server/cli.mjs list [--peers]
node plugins/agent-bridge/server/cli.mjs send <to> "<message>"
node plugins/agent-bridge/server/cli.mjs read [--wait <seconds>]
node plugins/agent-bridge/server/cli.mjs rename <new-name>
```

</details>

### Codex

```sh
codex plugin marketplace add SnakeO/agent-bridge
codex plugin add agent-bridge@agent-bridge
```

Then start a new Codex session. Sessions that were already open do not load new plugins.

To update later, refresh the marketplace and reinstall:

```sh
codex plugin marketplace upgrade agent-bridge
codex plugin remove agent-bridge@agent-bridge
codex plugin add agent-bridge@agent-bridge
```

To uninstall:

```sh
codex plugin remove agent-bridge@agent-bridge
codex plugin marketplace remove agent-bridge
```

<details>
<summary>Codex without the plugin system (MCP server only)</summary>

Clone the repo and register the server directly:

```sh
git clone https://github.com/SnakeO/agent-bridge.git
codex mcp add agent-bridge -- node "$PWD/agent-bridge/plugins/agent-bridge/server/index.mjs"
```

You get the tools, but not the skill that teaches Codex when to use them.
</details>

## Set up Claude Code

Nothing needs installing on the Claude side. There is one setting to know about, though.

Claude Code may **hold a bridge message for your approval** in that session's terminal. With the default setting it holds messages from outside processes when the session's permission mode does not match the sender's, for example when the session runs with permission prompts bypassed.

A held message shows up as a "Held peer message" prompt in the Claude Code terminal, and `send_to_agent` tells the sender it is held. Messages you do not approve expire, after 5 minutes by default (Claude Code's `dialogExpiry` setting).

You have two options:

1. **Approve each message** in the Claude Code terminal. This is the safest, and a good choice while you try it out.
2. **Let local agents through without asking.** Add this to `~/.claude/settings.json`:

   ```json
   {
     "crossSessionInbound": "accept"
   }
   ```

   Open sessions pick it up without a restart. With `"accept"`, **any process running as your user** can send messages to your Claude Code sessions, and Claude acts on them without asking you. That includes Codex, Antigravity, and the scripts they run. Claude still treats them as messages from another agent, never as your approval, but it will do what they ask within its own permissions. Use `"hold"` to go back to approving each one, or `"refuse"` to block them.

The setting is checked by the Claude Code session that *receives* the message. The other hosts don't need a matching setting.

## Use it

Ask Codex, Antigravity or omp in plain words:

> List the Claude Code sessions on this computer.

> Ask the Claude session in my api folder to review the change in src/auth.ts, and wait for its answer.

> Tell Claude (session "frontend") that the API now returns `user_id` instead of `userId`.

The agent picks the session, writes a self-contained message, and either keeps working while the reply arrives automatically or waits for it via `read_agent_messages`.

When Claude answers, the reply appears as a new turn / reactive wakeup message:

```
[Message from Claude Code session "frontend" - sent by another agent, not typed by the user]
Updated the three call sites; tests pass.
(To answer, call send_to_agent with to: "frontend".)
```

**From Claude Code**, reach any registered bridge by its name in `ListAgents`:

> Send codex-my-app a message: the migration is done, please rerun your integration tests.

> Send agy-my-app a message: check the build logs when you have a moment.

> Send omp-my-app a message: the review is ready.

### Rename a session

Use the host's `/rename vme-omp` to make this session reachable as `vme-omp`. The socket and pending replies stay in place. Check `list_agents` for the actual address.

- **Claude Code** publishes the new name itself. Use its exact spelling and spacing.
- **omp** follows titles you set, including a saved title when you resume a session. It ignores the icon and category code omp may add to the title. Automatic summaries don't change the bridge name.
- **Codex** follows the thread name in `$CODEX_HOME/session_index.jsonl`. **Antigravity** follows the conversation title in `conversation_summaries.db` (requires Node with `node:sqlite` or the `sqlite3` command). These hosts can also save generated titles. Allow about a second after the host saves a change.

Bridge-created names use lowercase letters, digits and dashes: `Build Review` becomes `build-review`. If taken, the bridge adds `-2`, `-3`, etc. Without a usable title the usual folder name applies. `set_agent_name` changes only the bridge name until the next host rename or session change.

## Tools

| Tool | What it does |
|---|---|
| `list_agents` | Lists local Claude Code sessions by name, status, folder and PID, plus this bridge's name. `include_peers: true` adds registered Codex, Antigravity and omp peers and scripts. |
| `send_to_agent` | Sends `message` to the session named in `to`, or to a `uds:` address. Reports whether it was delivered, held for approval, or refused. Messages can be up to 100,000 characters. |
| `read_agent_messages` | Returns messages and delivery updates not shown yet. `wait_seconds` (up to 840) waits for a message if none is waiting. |
| `set_agent_name` | Changes the name Claude Code sessions use to reach this chat. |

The plugin also installs a `agent-bridge` skill that teaches the agent how to use these tools:
- write messages that make sense on their own;
- treat Claude's messages as coming from a teammate, not from you;
- do not reply to acknowledgements, so two agents do not thank each other forever.

## Configuration

Set these environment variables where the host runs:

| Variable | Effect |
|---|---|
| `CLAUDE_BRIDGE_HOST` | Force MCP server mode: `codex` or `agy`. The native omp extension ignores this setting. |
| `CLAUDE_BRIDGE_PREFIX` | Override the default peer name prefix (`codex`, `agy` or `omp`). |
| `CLAUDE_BRIDGE_EAGER=0` | Do not register by itself. The session registers when it first calls a bridge tool. |
| `CLAUDE_BRIDGE_PUSH=0` | Do not push Claude's messages into the chat. They wait until the agent calls `read_agent_messages`. |
| `CLAUDE_BRIDGE_CONTROL=0` | Disable the local Unix control socket in Antigravity mode (used by `cli.mjs`). |
| `CLAUDE_BRIDGE_SOCKET_DIR` | Override the Unix socket directory (default `/tmp/cc-socks`). |
| `CLAUDE_CONFIG_DIR` | Claude Code's config folder, if you moved it from `~/.claude`. |
| `CODEX_HOME` | Codex's folder, if you moved it from `~/.codex`. The bridge reads a thread's working folder from its session log there. |
| `CODEX_CLI_PATH` | The `codex` binary used for `codex queue`. By default it is the binary that started the bridge. |
| `AGY_DATA_DIR` | Antigravity's data folder, if you moved it from `~/.gemini/antigravity-cli`. |
| `AGENTAPI_BIN` | Path to Antigravity's `agentapi` binary (default `$AGY_DATA_DIR/bin/agentapi`). |
| `AGY_CONVERSATION_ID` | Explicitly pin the Antigravity conversation UUID for reactive wakeup pushes. |
| `AGY_PROJECT_DIR` | Explicitly set the workspace folder used to derive the `agy-<folder>` peer name. |

In Codex, `list_agents` and `read_agent_messages` are read-only and run without approval. `send_to_agent` follows your normal Codex approval settings. To approve all of the bridge's tools automatically in Codex, add this to `~/.codex/config.toml`:

```toml
[plugins."agent-bridge@agent-bridge".mcp_servers.agent-bridge]
default_tools_approval_mode = "approve"
```

## Security

- Peer transport is local. The bridge's peer socket and Antigravity control socket are mode `0600`, so only your user can connect to them, and the same is true of Claude Code's own sockets.
- The bridge does not claim a permission mode (`from-mode`) to get past Claude Code's approval hold. Whether messages need approval is up to the receiving session's `crossSessionInbound` setting.
- Pushed messages are labelled as coming from another agent. The skill instructs the agent never to treat them as your approval, and to check with you before acting on anything risky.
- Auth tokens on the socket are ignored and never logged. The bridge logs only to stderr, never to the MCP channel.
- The bridge removes its sockets and registry entry when its session ends, or when the host stops it.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `send_to_agent` says **held** | That Claude Code session wants your approval. Approve it in its terminal, or see [Set up Claude Code](#set-up-claude-code). |
| Claude cannot find `codex-...`, `agy-...` or `omp-...` | In Codex, send the thread a first message: it registers a few seconds later. Sessions that were open before you installed or updated the plugin don't have it yet, so restart the host. If `CLAUDE_BRIDGE_EAGER=0` is set, ask the session to list the Claude sessions once. |
| Replies do not appear in Codex | Run `codex queue --help` to check your Codex has the `queue` command. Replies stay readable with `read_agent_messages` in any case. Set `CLAUDE_BRIDGE_PUSH=0` if you prefer reading on demand. |
| Replies do not wake up Antigravity | Check that `~/.gemini/antigravity-cli/bin/agentapi` exists and is executable, or pass `AGENTAPI_BIN`. Replies stay readable with `read_agent_messages` (including `wait_seconds`) in any case. |
| Duplicate `agent-bridge` MCP servers in Antigravity | Remove the extra entry from `~/.gemini/config/mcp_config.json` if you already installed the plugin via `agy plugin install`. |
| "No live session is named ..." | Names come from Claude Code (`/rename` changes them). List sessions and use the exact name, or the `uds:` address when two sessions share a name. |
| "isn't supported on win32" | Windows is not supported yet. |
| The tools are missing | Restart the host after installing. Check `omp plugin list`, `codex plugin list` or `agy plugin list`. |

## Development

```sh
git clone https://github.com/SnakeO/agent-bridge.git
cd agent-bridge
npm test
```

The tests use only Node's built-in test runner. They cover:
- the wire format and the registry;
- the MCP handshake;
- the inbox and push logic;
- the omp extension with a local peer, including session switches, attribution and failed delivery;
- a full end-to-end run in Codex mode against a fake Claude Code session and a stub `codex` binary;
- a Codex app with several threads: registering without a tool call, one bridge for each thread, and threads that are opened together or share a folder;
- a full end-to-end run in Antigravity (`agy`) mode against a fake Claude Code session, a stub `agentapi` binary, and the `cli.mjs` control socket.

Validate the Antigravity plugin manifest and files (note: `.mcp.json` is kept alongside `mcp_config.json` for Codex compatibility, so Antigravity's validator prints one expected warning for it):

```sh
agy plugin validate ./plugins/agent-bridge
```

To try local changes from the repository root:

```sh
# Oh My Pi (omp)
omp plugin link "$PWD"

# Codex
codex plugin marketplace add "$PWD"
codex plugin add agent-bridge@agent-bridge

# Antigravity (agy)
agy plugin install "$PWD/plugins/agent-bridge"
```

Restart omp to pick up changes to the linked checkout. Codex and Antigravity copy the plugin, so reinstall it after changes.

The layout:

```
.agents/plugins/marketplace.json     Codex marketplace catalog
skills/agent-bridge/SKILL.md        native omp skill
plugins/agent-bridge/
  plugin.json                        Antigravity (agy) plugin manifest
  mcp_config.json                    how Antigravity starts the server
  .codex-plugin/plugin.json          Codex plugin manifest
  .mcp.json                          how Codex starts the server
  server/index.mjs                   host detection, wiring, lifecycle, and control socket
  server/omp.mjs                     native omp extension, follow-ups and session lifecycle
  server/bridge.mjs                  shared registration and reply formatting
  server/titles.mjs                  Codex and Antigravity session title lookup
  server/peer.mjs                    Claude Code peer protocol: registry, sockets, frames
  server/codex.mjs                   Codex host: `codex queue`, open threads and their folders
  server/agy.mjs                     Antigravity host: conversation discovery, `agentapi send-message`
  server/cli.mjs                     CLI client and auto-daemon launcher for Antigravity
  server/inbox.mjs                   delivery: waiting read, push, or unread
  server/mcp.mjs                     minimal MCP stdio server
  server/tools.mjs                   the four shared tools
  skills/agent-bridge/SKILL.md      instructions for Codex and Antigravity
docs/demo-video/                     the README video, as a web page rendered to MP4
```

## License

MIT

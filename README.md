# oc-share

An OpenCode plugin that lets outside agents send prompts to your OpenCode over MCP, through a public URL.

- **Your own agents** sign in as an owner, and their prompts run immediately.
- **Guests** can only ask. You approve every prompt before it runs.

Read [SECURITY.md](SECURITY.md) before you invite anyone.

## Install

Requires OpenCode 2.6 or later.

```sh
git clone https://github.com/oscartbeaumont/oc-share ~/gh/oscartbeaumont/oc-share
cd ~/gh/oscartbeaumont/oc-share && bun install
```

Add the folder to `plugins` in `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugins": ["file:///Users/you/gh/oscartbeaumont/oc-share"],
}
```

OpenCode Desktop asks you to enable the plugin the first time.

## Use

1. Open **Share** in the Desktop title bar, or run `/oc-share` in Desktop or the terminal.
2. Choose **Start sharing**. The first time takes about a minute while OpenTunnel issues a certificate.
3. Choose **Connect my own agent**, or open a project and choose **Invite a guest**.
4. Send the MCP URL and one-time code. The code works once and expires in 10 minutes.

The other side adds the URL as a remote MCP server and enters the code when asked to sign in. In OpenCode:

```sh
opencode mcp add share --global --url https://<id>.opentunnel.xyz/mcp
opencode mcp auth share
```

When a guest sends a prompt, Desktop shows a notification and the terminal shows a toast. Choose **Run once** or **Dismiss**.

### Tools

| Tool | What it does |
| --- | --- |
| `list_projects` | Lists projects. Guests see only the one they were invited to. |
| `list_sessions` | Lists recent sessions. Guests see only their own. |
| `start_session` | Starts a session with a prompt, or asks to |
| `send_prompt` | Sends a follow-up, or asks to |
| `wait` | Waits up to 50 seconds for approval or an answer |
| `read_session` | Reads prompts and answers |
| `stop_session` | Stops a session, or withdraws a waiting prompt |

## How it works

```text
Outside agent → OpenTunnel → helper → OpenCode API
                               ↑
     Desktop / terminal → plugin RPC
```

OpenCode unloads plugins after about an hour without activity, which would close a tunnel inside one. So a small helper process runs the tunnel, sign-in and MCP server while sharing is on. It also holds all access and approval state. The plugin starts the helper and passes your choices to it.

Sharing starts again by itself after a restart, once OpenCode loads the plugin.

Files are in `~/.local/state/oc-share`:

| File | Contents |
| --- | --- |
| `state.json` | Access, waiting prompts and hashed tokens |
| `activity.jsonl` | Sign-ins, approvals and revocations, without prompt text |
| `daemon.log` | Errors |

## Develop

```sh
bun test
bun run typecheck
```

Set `OC_SHARE_LOCAL=1` in OpenCode's environment to use `http://localhost` instead of a tunnel, and `OC_SHARE_HOME` to keep state somewhere else.
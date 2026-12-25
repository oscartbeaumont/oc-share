# Security

## What each role can do

| | Owner | Guest |
| --- | --- | --- |
| Prompts | Run immediately | Each one needs your approval |
| Projects | All | The one they were invited to |
| Sessions | All | Only ones they started |
| Agent's tools | Your normal permissions | `read`, `glob` and `grep` |
| Access lasts | 30 days | 24 hours |

**An owner sign-in is remote control of your machine.** Only use one for agents you run yourself.

## Known limits

**Approving a prompt doesn't approve each file the agent reads.** Guest sessions use OpenCode's built-in tools, and tests on OpenCode 2.6.7 showed that:

- `grep` can print the contents of `.env` files, although `read` refuses them.
- A symlink inside the project can be read even if it points outside the project or to a `.env` file.

Guests see the agent's final answer, which can quote anything it read. That includes your global instructions, which OpenCode adds to every session. Only share projects you'd let that person read.

**Files can contain instructions.** A harmless prompt can lead the agent to a file that tells it to do something else. Guest agents have no shell, edit, web or MCP tools, which limits the result to what they can read and say.

**Local programs can approve prompts.** Anything on your machine that can call OpenCode's API can also call this plugin, including other agents with shell access.

**The helper can control OpenCode.** It reads OpenCode's server password from its state file for each call. A serious bug in the helper could expose full access.

**The address is public.** OpenTunnel hostnames appear in certificate logs, so expect strangers to find yours. They can reach only the sign-in page and an MCP endpoint that refuses them. They could also use up the sign-in attempt limit, which blocks new sign-ins for a minute at a time but doesn't affect people already connected.

## Protections

- The tunnel exposes sign-in and `/mcp` only. OpenCode's API and the helper's control API are never routed.
- Sign-in uses OAuth with PKCE and a one-time code. Failed codes are limited to 10 a minute.
- Tokens and codes are stored as hashes. Access tokens last an hour. If an old refresh token is reused, that access ends.
- Prompts waiting for approval are kept outside OpenCode, so they can't run by accident. An approval runs that exact text once. If the helper stops partway through, the prompt is marked as failed and isn't retried.
- Guest limits are applied again before every follow-up.
- Revoking access ends its tokens, waiting prompts and running sessions.
- Prompts are limited to 32,000 characters, and each guest to 5 waiting prompts.
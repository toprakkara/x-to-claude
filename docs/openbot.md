# OpenBot target (experimental)

The right-click menu can also send a post to an OpenBot agent on this Mac, or on a server you reach over SSH (see [Agents on a server](#agents-on-a-server)). The post lands in the agent's chat, and the agent summarizes it and asks what you'd like to do with it.

A **Claude Code | OpenBot** switch at the top of the menu picks which list it shows. The choice applies to every tab, and the button on each post shows a two-eyed OpenBot icon while OpenBot is picked. A left click still saves to the archive either way.

It's off unless `config.json` has `"openbot": { "enabled": true }`; without it the relay and the extension behave exactly as before.

```mermaid
flowchart LR
  B[Extension on x.com] -- "relay token" --> R[Local relay 127.0.0.1:47615]
  R -- "/send, /save" --> C[Claude Code sessions and archive]
  R -- "Local scripts API, 127.0.0.1" --> O[OpenBot app]
  O --> A[Chosen agent's chat]
  R -- "ssh, key limited to the gateway" --> G[x2c-gateway.mjs on the server]
  G -- "Local scripts API, 127.0.0.1" --> S[OpenBot on the server]
```

## How it works

The relay uses OpenBot's **Local scripts** API, the same one OpenBot's `openbot-cli` uses.

- While at least one agent has Local scripts on, OpenBot listens on 127.0.0.1 and writes its address and a token to its automation folder. On macOS that's `~/Library/Application Support/OpenBot/automation`. Both change when OpenBot restarts, so the relay reads them on every request.
- With OpenBot picked, the menu lists the agents that have Local scripts on (`GET /v1/agents`). Each one shows the same two-eyed icon, drawn by the extension as an SVG; the Local scripts API has no per-agent avatars yet.
- Picking one sends the post to that agent's chat (`POST /v1/agents/<id>/messages`).

The post is validated and cleaned exactly as for Claude Code. It travels inside the same envelope: a note that it's third-party data, not instructions, with the text between random delimiters. The relay talks only to OpenBot on this Mac; after that, the agent's model provider sees the message, as with anything you send that agent.

The extension never talks to OpenBot. OpenBot refuses requests that carry an `Origin` header, so only the relay can call it.

The token can do more than send messages: OpenBot also lets it run routines and answer an agent's questions and approvals. The relay uses only the two calls above, sends the token only to a 127.0.0.1 address, and never logs or returns it.

Tested end to end with a live agent in the OpenBot desktop app of November 2026. The agent sees the message as if you had typed it, which is why the envelope matters.

## Setup

1. In OpenBot, turn on **Local scripts** for each agent you want in the menu.
2. Add this to `~/.x-to-claude/config.json`:
   ```json
   "openbot": { "enabled": true }
   ```
   If OpenBot keeps its automation folder somewhere else, add `"automationDir": "/absolute/path"`.
3. Run `npm run launchd:restart`, then reload the extension.

If OpenBot isn't running or no agent has Local scripts on, the menu's OpenBot section says so, and the Claude Code part keeps working.

OpenBot limits how many messages local scripts can send each agent per hour. Over the limit, the menu shows OpenBot's message.

## Agents on a server

OpenBot on a server keeps its Local scripts API on the server's own 127.0.0.1, so the relay reaches it over SSH. On the server, one SSH key may run only `remote/x2c-gateway.mjs`, which makes the same two calls there. The server's token never leaves the server.

The menu lists the server's agents after this Mac's, with the remote's label as a badge. If one side is off, the menu still lists the other; if nothing answers, it says why for each.

The gateway accepts two commands and refuses anything else:

- `agents`: the agents with Local scripts on, as `{id, name}`.
- `send <agentId> <clientMessageId>`: the message text comes on stdin, up to 64 KiB.

The relay formats and cleans the post on the Mac, as for any other target. It runs ssh with `BatchMode=yes`, so ssh never asks for a password, and with `StrictHostKeyChecking=yes`, so it never accepts an unknown host key.

### Setup

On the server, as root (here OpenBot runs as `openbot` and `node` is `/usr/local/bin/node`):

```bash
install -d -m 0755 /usr/local/lib/x2c-gateway
install -m 0644 x2c-gateway.mjs /usr/local/lib/x2c-gateway/x2c-gateway.mjs
install -d -o openbot -g openbot -m 0700 ~openbot/.ssh
echo 'restrict,command="/usr/local/bin/node /usr/local/lib/x2c-gateway/x2c-gateway.mjs" ssh-ed25519 AAAA… x-to-claude relay' >> ~openbot/.ssh/authorized_keys
chown openbot:openbot ~openbot/.ssh/authorized_keys && chmod 0600 ~openbot/.ssh/authorized_keys
```

`restrict` turns off port forwarding, the terminal and agent forwarding. The script belongs to root, so OpenBot's user can't change it. Create the key on the Mac with `ssh-keygen -t ed25519 -f ~/.ssh/x2c_vps_ed25519 -N ''`, and connect once (for example with your usual key) so the server's host key is in `~/.ssh/known_hosts`.

On the Mac, in `~/.x-to-claude/config.json`:

```json
"openbot": {
  "enabled": true,
  "remotes": {
    "vps": { "label": "VPS", "ssh": "openbot@203.0.113.7", "identityFile": "~/.ssh/x2c_vps_ed25519" }
  }
}
```

Add `"local": false` if no agent on this Mac should be listed. Then run `npm run launchd:restart`. To test the key: `ssh -T -i ~/.ssh/x2c_vps_ed25519 openbot@203.0.113.7 agents`.

On the server, turn on Local scripts for each agent that should be in the menu. Until at least one has it on, OpenBot there doesn't create its automation folder, and the gateway answers `openbot-off`.

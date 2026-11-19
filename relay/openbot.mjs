// Optional OpenBot target, off unless config.json has "openbot": { "enabled": true }. It sends a post to the chat of an
// OpenBot agent through OpenBot's Local scripts API, the API that OpenBot's own openbot-cli uses: on this Mac directly,
// and on servers listed in "openbot.remotes" over SSH, through remote/x2c-gateway.mjs.
//
// Verified against the OpenBot desktop app of November 2026 (its automation server and bundled openbot-cli.mjs) and
// tested end to end with a live agent:
//   - While at least one agent has Local scripts on, OpenBot listens on 127.0.0.1 and writes "url" and "token" to its
//     automation folder (~/Library/Application Support/OpenBot/automation on macOS). Both change when OpenBot restarts,
//     so they're read on every request.
//   - Every request needs "Authorization: Bearer <token>", Host 127.0.0.1:<port> and no Origin header, so a browser
//     page or the extension can't call it; only the relay does.
//   - GET  /v1/agents                       [{id, name, routines}] of the agents with Local scripts on
//   - POST /v1/agents/<id>/messages {text, clientMessageId}   202, the message is queued in the agent's chat;
//     403 Local scripts are off for the agent, 404 no such agent, 429 hourly limit reached
// The token can do more than send messages, so the relay uses only these two calls and never logs or returns it.
// A server's token never leaves that server: its gateway makes the same two calls there.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { formatMessage, statusId } from './format.mjs';

const AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const REMOTE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
// Agents on a server get "<remote>:<agent id>" as their id in the menu.
const MENU_ID = /^(?:([a-z0-9][a-z0-9-]{0,31}):)?([A-Za-z0-9_-]{1,128})$/;
// user@host or an alias from ~/.ssh/config; never anything ssh could read as an option.
const SSH_DEST = /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9][A-Za-z0-9.:-]*$/;

export class OpenBotError extends Error {
  constructor(message, code, status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function defaultAutomationDir() {
  return path.join(os.homedir(), 'Library', 'Application Support', 'OpenBot', 'automation');
}

// The token must only ever go to OpenBot's loopback server.
function loopbackUrl(u) {
  try {
    const p = new URL(u);
    return p.protocol === 'http:' && p.hostname === '127.0.0.1' && p.pathname === '/' ? p.origin : null;
  } catch {
    return null;
  }
}

// OpenBot's answer to a failed call, as an OpenBotError. Its own error text for these is safe to show; it never
// contains the token.
function httpError(status, reason, where = '') {
  if (status === 401) return new OpenBotError(`OpenBot${where} refused the token; it may have just restarted. Try again.`, 'openbot-auth');
  if (status === 403) return new OpenBotError(reason, 'openbot-scripts-off', 403);
  if (status === 404) return new OpenBotError('That OpenBot agent wasn\'t found.', 'openbot-missing', 404);
  if (status === 429) return new OpenBotError(reason, 'openbot-rate-limited', 429);
  return new OpenBotError(`OpenBot${where}: ${reason}`, 'openbot-http');
}

// OpenBot on this Mac.
function localTarget({ dir, fetchImpl, timeoutMs }) {
  function connection() {
    let url, token;
    try {
      url = fs.readFileSync(path.join(dir, 'url'), 'utf8').trim();
      token = fs.readFileSync(path.join(dir, 'token'), 'utf8').trim();
    } catch {
      throw new OpenBotError('OpenBot isn\'t running, or no agent has Local scripts on.', 'openbot-off', 503);
    }
    const origin = loopbackUrl(url);
    if (!origin || !token) throw new OpenBotError('OpenBot\'s automation folder has an unexpected address.', 'openbot-off', 503);
    return { origin, token };
  }

  async function call(method, pathname, body) {
    const { origin, token } = connection();
    let res;
    try {
      res = await fetchImpl(origin + pathname, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new OpenBotError(e.name === 'TimeoutError' ? 'OpenBot didn\'t answer in time.' : 'OpenBot doesn\'t answer. Is it running?', 'openbot-unreachable', 503);
    }
    const data = await res.json().catch(() => null);
    if (res.ok) return data;
    throw httpError(res.status, typeof data?.error === 'string' ? data.error.slice(0, 300) : `HTTP ${res.status}`);
  }

  return {
    name: null,
    label: 'Mac',
    async list() {
      const list = await call('GET', '/v1/agents');
      return (Array.isArray(list) ? list : [])
        .filter((a) => typeof a?.id === 'string' && AGENT_ID.test(a.id) && typeof a.name === 'string' && a.name.trim())
        .map((a) => ({ id: a.id, name: a.name.trim().slice(0, 80) }));
    },
    async deliver(agentId, text, clientMessageId) {
      const receipt = await call('POST', `/v1/agents/${encodeURIComponent(agentId)}/messages`, { text, clientMessageId });
      const delivery = receipt?.deliveries?.find?.((d) => d?.recipientAgentId === agentId);
      if (!delivery) throw new OpenBotError('OpenBot didn\'t queue the message.', 'openbot-http');
      return typeof delivery.status === 'string' ? delivery.status : 'queued';
    },
  };
}

// Runs the gateway on a server through ssh, whose key there is limited to it. Never asks for a password and never
// accepts an unknown host key.
export function sshRunner({ ssh, identityFile, sshPath = '/usr/bin/ssh', timeoutMs = 15_000 }) {
  const opts = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', `ConnectTimeout=${Math.ceil(timeoutMs / 2000)}`];
  if (identityFile) opts.push('-o', 'IdentitiesOnly=yes', '-i', identityFile);
  return (args, input = '') =>
    new Promise((resolve) => {
      const child = execFile(sshPath, [...opts, '--', ssh, ...args], { timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout) =>
        resolve({ exitCode: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout: String(stdout ?? '') }),
      );
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    });
}

// OpenBot on a server, through its gateway.
function remoteTarget(name, cfg, run) {
  const label = typeof cfg.label === 'string' && cfg.label.trim() ? cfg.label.trim().slice(0, 20) : name;
  const where = ` on ${label}`;

  async function gateway(args, input) {
    const { exitCode, stdout } = await run(args, input);
    let reply = null;
    try {
      reply = JSON.parse(stdout.trim().split('\n').pop());
    } catch {}
    if (reply?.ok === true) return reply;
    if (!reply || typeof reply.code !== 'string') {
      // 255 is ssh's own failure: no connection, a refused key or an unknown host key.
      throw new OpenBotError(exitCode === 255 ? `Can't reach ${label} over SSH.` : `${label}'s gateway gave no answer.`, 'openbot-unreachable', 503);
    }
    const error = typeof reply.error === 'string' ? reply.error.slice(0, 300) : 'unknown error';
    if (reply.code === 'openbot-off') throw new OpenBotError(error, 'openbot-off', 503);
    if (reply.code === 'openbot-unreachable') throw new OpenBotError(error, 'openbot-unreachable', 503);
    if (reply.code === 'http' && Number.isInteger(reply.httpStatus)) throw httpError(reply.httpStatus, error, where);
    throw new OpenBotError(`${label}: ${error}`, 'openbot-http');
  }

  return {
    name,
    label,
    async list() {
      const { agents } = await gateway(['agents']);
      return (Array.isArray(agents) ? agents : [])
        .filter((a) => typeof a?.id === 'string' && AGENT_ID.test(a.id) && typeof a.name === 'string' && a.name.trim())
        .map((a) => ({ id: a.id, name: a.name.trim().slice(0, 80) }));
    },
    async deliver(agentId, text, clientMessageId) {
      const { status } = await gateway(['send', agentId, clientMessageId], text);
      return typeof status === 'string' ? status : 'queued';
    },
  };
}

export function createOpenBot({ config, fetchImpl = fetch, timeoutMs = 8_000, sshImpl = sshRunner }) {
  const cfg = config.openbot;
  if (!cfg || typeof cfg !== 'object' || cfg.enabled !== true) return null;
  const dir = typeof cfg.automationDir === 'string' && path.isAbsolute(cfg.automationDir) ? cfg.automationDir : defaultAutomationDir();

  const targets = [];
  if (cfg.local !== false) targets.push(localTarget({ dir, fetchImpl, timeoutMs }));
  const remotes = cfg.remotes && typeof cfg.remotes === 'object' ? cfg.remotes : {};
  for (const [name, r] of Object.entries(remotes)) {
    if (!REMOTE_NAME.test(name) || !r || typeof r !== 'object' || r.enabled === false) continue;
    if (typeof r.ssh !== 'string' || !SSH_DEST.test(r.ssh)) throw new Error(`config.json: openbot.remotes.${name}.ssh must be user@host or an ssh alias`);
    const identityFile = typeof r.identityFile === 'string' ? r.identityFile.replace(/^~(?=\/)/, os.homedir()) : null;
    if (identityFile && !path.isAbsolute(identityFile)) throw new Error(`config.json: openbot.remotes.${name}.identityFile must be an absolute path`);
    targets.push(remoteTarget(name, r, sshImpl({ ssh: r.ssh, identityFile })));
  }
  const byName = new Map(targets.map((t) => [t.name, t]));

  return {
    // Agents with Local scripts on, as {id, name}, and {where} for those on a server. With one source its errors come
    // through as they are; with several, the menu lists what answered and explains the rest only when nothing did.
    async agents() {
      if (targets.length === 1 && !targets[0].name) return targets[0].list();
      const results = await Promise.allSettled(targets.map((t) => t.list()));
      const agents = [];
      const notes = [];
      let code = null;
      results.forEach((r, i) => {
        const t = targets[i];
        if (r.status === 'fulfilled') {
          for (const a of r.value) agents.push(t.name ? { id: `${t.name}:${a.id}`, name: a.name, where: t.label } : a);
          if (!r.value.length) notes.push(`${t.label}: no agent has Local scripts on.`);
        } else {
          if (!(r.reason instanceof OpenBotError)) throw r.reason;
          code ??= r.reason.code;
          notes.push(`${t.label}: ${r.reason.message}`);
        }
      });
      if (!agents.length && code) throw new OpenBotError(notes.join(' '), code, 503);
      return agents;
    },

    // Queues the post in the agent's chat, inside the same untrusted-data envelope that Claude Code sessions get.
    async send(menuId, post) {
      const m = typeof menuId === 'string' ? MENU_ID.exec(menuId) : null;
      const target = m && byName.get(m[1] ?? null);
      if (!target) throw new OpenBotError('That OpenBot agent wasn\'t found.', 'openbot-missing', 404);
      const status = await target.deliver(m[2], formatMessage([post], { intent: 'openbot' }), `x2c-${statusId(post.url)}-${crypto.randomBytes(6).toString('hex')}`);
      return { status };
    },
  };
}

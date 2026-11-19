#!/usr/bin/env node
// x-to-claude gateway: lets the relay on your Mac reach OpenBot agents on a server, over SSH.
//
// It runs on the server as the user that runs OpenBot, as the forced command of one SSH key:
//   restrict,command="/usr/bin/node /usr/local/lib/x2c-gateway/x2c-gateway.mjs" ssh-ed25519 AAAA… x-to-claude relay
// so that key can do only what this file allows:
//   agents                         {ok, agents: [{id, name}]} of the agents with Local scripts on
//   send <agentId> <clientMsgId>   the message text on stdin goes to that agent's chat; {ok, status}
// Anything else is refused. Every answer is one line of JSON on stdout; failures are {ok: false, code, error}.
//
// It calls OpenBot's Local scripts API on 127.0.0.1 with the token from OpenBot's automation folder. The token is read
// on every run, sent only to that loopback address, and never printed. No dependencies; Node 18 or later.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CLIENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_TEXT = 64 * 1024;
const TIMEOUT_MS = 8_000;

function out(obj, code = 0) {
  process.stdout.write(JSON.stringify(obj) + '\n');
  process.exitCode = code;
}
const fail = (code, error, extra = {}) => out({ ok: false, code, error, ...extra }, 1);

// The same order as OpenBot's own openbot-cli.
function automationDir(env = process.env) {
  if (env.OPENBOT_AUTOMATION_DIR) return env.OPENBOT_AUTOMATION_DIR;
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'OpenBot', 'automation');
  if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, 'OpenBot', 'automation');
  return path.join(os.homedir(), '.config', 'OpenBot', 'automation');
}

function connection() {
  const dir = automationDir();
  let url, token;
  try {
    url = fs.readFileSync(path.join(dir, 'url'), 'utf8').trim();
    token = fs.readFileSync(path.join(dir, 'token'), 'utf8').trim();
  } catch {
    return null;
  }
  try {
    const p = new URL(url);
    if (p.protocol !== 'http:' || p.hostname !== '127.0.0.1' || p.pathname !== '/' || !token) return null;
    return { origin: p.origin, token };
  } catch {
    return null;
  }
}

async function call(method, pathname, body) {
  const conn = connection();
  if (!conn) return { off: true };
  let res;
  try {
    res = await fetch(conn.origin + pathname, {
      method,
      headers: { Authorization: `Bearer ${conn.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    return { unreachable: true, timeout: e?.name === 'TimeoutError' };
  }
  const data = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, data };
}

function failHttp(r) {
  if (r.off) return fail('openbot-off', 'OpenBot isn\'t running on the server, or no agent there has Local scripts on.');
  if (r.unreachable) return fail('openbot-unreachable', r.timeout ? 'OpenBot on the server didn\'t answer in time.' : 'OpenBot on the server doesn\'t answer.');
  // OpenBot's own error text is safe to pass on; it never contains the token.
  const error = typeof r.data?.error === 'string' ? r.data.error.slice(0, 300) : `HTTP ${r.status}`;
  return fail('http', error, { httpStatus: r.status });
}

async function readStdin() {
  const chunks = [];
  let size = 0;
  for await (const c of process.stdin) {
    size += c.length;
    if (size > MAX_TEXT) return null;
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  // Under SSH the requested command is in SSH_ORIGINAL_COMMAND; run by hand, it's the arguments.
  const raw = process.env.SSH_ORIGINAL_COMMAND ?? process.argv.slice(2).join(' ');
  const [cmd, ...args] = raw.trim().split(/\s+/);

  if (cmd === 'agents' && args.length === 0) {
    const r = await call('GET', '/v1/agents');
    if (!r.ok) return failHttp(r);
    const agents = (Array.isArray(r.data) ? r.data : [])
      .filter((a) => typeof a?.id === 'string' && AGENT_ID.test(a.id) && typeof a.name === 'string' && a.name.trim())
      .map((a) => ({ id: a.id, name: a.name.trim().slice(0, 80) }));
    return out({ ok: true, agents });
  }

  if (cmd === 'send' && args.length === 2 && AGENT_ID.test(args[0]) && CLIENT_ID.test(args[1])) {
    const [agentId, clientMessageId] = args;
    const text = await readStdin();
    if (text === null) return fail('too-long', 'The message is too long.');
    if (!text.trim()) return fail('empty', 'The message is empty.');
    const r = await call('POST', `/v1/agents/${encodeURIComponent(agentId)}/messages`, { text, clientMessageId });
    if (!r.ok) return failHttp(r);
    const delivery = r.data?.deliveries?.find?.((d) => d?.recipientAgentId === agentId);
    if (!delivery) return fail('not-queued', 'OpenBot on the server didn\'t queue the message.');
    return out({ ok: true, status: typeof delivery.status === 'string' ? delivery.status : 'queued' });
  }

  return fail('refused', 'This key can only list OpenBot agents and send them a message.');
}

main().catch(() => fail('internal', 'The gateway failed.'));

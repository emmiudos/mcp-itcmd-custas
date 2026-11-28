#!/usr/bin/env node
// mcp-itcmd-custas: local stdio MCP server for Brazilian ITCMD, court fees and probate cost.
// Thin client: every JSON-RPC message from the MCP client is forwarded over HTTPS to the hosted server
// (https://api.emmiudos.com.br/mcp) and the answer comes back unchanged, with `fonte`, `limites` and `cobre`.
// No engine, no data and no key live here. No dependencies; Node 18+.

import { createInterface } from 'node:readline';

const VERSION = '0.2.0';
const ENDPOINT = process.env.EMMIUDOS_MCP_URL || 'https://api.emmiudos.com.br/mcp';
const USER_AGENT = `mcp-itcmd-custas-stdio/${VERSION} (+https://github.com/emmiudos/mcp-itcmd-custas)`;
const TIMEOUT_MS = 30000;

if (process.argv.includes('--version')) { process.stdout.write(VERSION + '\n'); process.exit(0); }
if (process.argv.includes('--help')) {
  process.stdout.write(`mcp-itcmd-custas ${VERSION}\nStdio MCP server. Forwards to ${ENDPOINT}.\nRun it from an MCP client (Claude Desktop, Claude Code, Cursor, VS Code), not by hand.\n`);
  process.exit(0);
}

let protocolVersion = '';
const log = (msg) => process.stderr.write(`[mcp-itcmd-custas] ${msg}\n`);
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

/** Reads a body that may be JSON or a short SSE stream; returns the JSON-RPC message(s). */
function parseBody(text, contentType) {
  if (/text\/event-stream/i.test(contentType)) {
    const out = [];
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
      if (data) { try { out.push(JSON.parse(data)); } catch { /* ignore non-JSON event */ } }
    }
    return out;
  }
  return text ? [JSON.parse(text)] : [];
}

async function forward(msg) {
  const isRequest = msg && typeof msg === 'object' && !Array.isArray(msg) && 'method' in msg && 'id' in msg;
  const id = isRequest ? msg.id : null;
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'User-Agent': USER_AGENT };
  if (protocolVersion) headers['MCP-Protocol-Version'] = protocolVersion;
  let res;
  try {
    res = await fetch(ENDPOINT, { method: 'POST', headers, body: JSON.stringify(msg), signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    if (isRequest) send(rpcError(id, -32603, `Could not reach ${ENDPOINT}: ${e && e.name === 'TimeoutError' ? 'timeout' : (e && e.message) || e}`));
    return;
  }
  const text = await res.text();
  if (!isRequest) return; // notifications and responses: the server answers 202, nothing to relay
  let msgs = [];
  try { msgs = parseBody(text, res.headers.get('content-type') || ''); } catch { /* handled below */ }
  const replies = msgs.flat().filter((m) => m && m.jsonrpc === '2.0' && ('result' in m || 'error' in m));
  if (replies.length) {
    for (const m of replies) {
      if (msg.method === 'initialize' && m.result && m.result.protocolVersion) protocolVersion = m.result.protocolVersion;
      send(m);
    }
    return;
  }
  const retry = res.headers.get('retry-after');
  send(rpcError(id, -32603, `HTTP ${res.status} from ${ENDPOINT}${res.status === 429 ? ` (free limit: 30 calls/min, 1,000/day; retry after ${retry || '?'} s)` : ''}: ${text.slice(0, 300)}`));
}

// Messages are handled in order (one line = one JSON-RPC message, as the stdio transport defines).
let queue = Promise.resolve();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { send(rpcError(null, -32700, 'Parse error')); return; }
  queue = queue.then(() => forward(msg)).catch((e) => log(String(e)));
});
rl.on('close', () => { queue.finally(() => process.exit(0)); });

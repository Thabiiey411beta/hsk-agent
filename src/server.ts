// Tiny HTTP server (Node built-in only): serves the web UI + JSON API.
// GET  /            web UI
// GET  /api/state   agent state (positions, P&L, last signal, config) — read-only
// GET  /api/journal?limit=50  recent journal entries — read-only
// POST /api/chat    { message } -> { reply }  (conversational interface)
// POST /api/poll    trigger one poll cycle now
// POST endpoints are LOCAL-ONLY: they require the HSK_LOCAL_TOKEN env var
// (sent as `x-hsk-token` or `Authorization: Bearer <token>`, compared with
// timingSafeEqual). Without the token configured, or with a wrong token,
// they return 401 — they are never unauthenticated. The server also binds
// 127.0.0.1 only, never all interfaces.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { handleChat } from './chat.js';
import type { Agent } from './agent.js';

function sendJson(res: ServerResponse, status: number, obj: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** True only when the request carries the configured local token. A missing
 *  server token means the endpoint is disabled (401), never open. */
export function hasLocalToken(req: IncomingMessage): boolean {
  const expected = process.env.HSK_LOCAL_TOKEN;
  if (!expected) return false;
  const header = req.headers['x-hsk-token'];
  const auth = req.headers.authorization;
  const provided =
    (typeof header === 'string' ? header : '') ||
    (typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : '');
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createApiServer(agent: Agent, port = 8787) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/') {
        const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(html);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/state') {
        const s = agent.state;
        sendJson(res, 200, {
          mode: s.mode,
          equity: s.equity,
          dailyPnl: s.dailyPnl,
          positions: s.positions,
          lastSignal: s.lastSignal,
          lastPrices: s.lastPrices,
          lastTPool: s.lastTPool,
          lastSupra: s.lastSupra,
          lastVaultCaps: s.lastVaultCaps,
          effectiveCaps: s.effectiveCaps,
          lastTrendGate: s.lastTrendGate,
          lastAtr: s.lastAtr,
          polls: s.polls,
          trades: s.trades,
          liveTrades: s.liveTrades,
          halted: s.halted,
          haltReason: s.haltReason,
          config: s.config,
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/journal') {
        // Parse defensively: the old `Math.min(Number(...), 500)` turned a
        // non-numeric limit into NaN, and slice(-NaN) returns the WHOLE
        // journal; a negative limit silently dropped entries.
        const raw = Number(url.searchParams.get('limit') ?? 50);
        const limit = Number.isFinite(raw) ? Math.min(Math.max(Math.floor(raw), 1), 500) : 50;
        sendJson(res, 200, agent.journal.tail(limit));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/chat') {
        if (!hasLocalToken(req)) {
          sendJson(res, 401, { error: 'unauthorized — set HSK_LOCAL_TOKEN and send it as x-hsk-token' });
          return;
        }
        const body = JSON.parse(await readBody(req)) as { message?: unknown };
        // Coerce: a non-string message (number, object) used to throw in
        // handleChat's trim() and surface as a bare 500.
        const result = handleChat(agent, typeof body.message === 'string' ? body.message : '');
        agent.journal.append({ type: 'chat', message: typeof body.message === 'string' ? body.message : '', reply: result.reply });
        sendJson(res, 200, result);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/poll') {
        if (!hasLocalToken(req)) {
          sendJson(res, 401, { error: 'unauthorized — set HSK_LOCAL_TOKEN and send it as x-hsk-token' });
          return;
        }
        const out = await agent.poll();
        sendJson(res, 200, out);
        return;
      }
      sendJson(res, 404, { error: 'not found' });
    } catch (e) {
      sendJson(res, 500, { error: (e as Error).message });
    }
  });
  // Localhost only — the UI is for the operator on this machine, not the network.
  server.listen(port, '127.0.0.1', () => {
    console.log(`HSK agent UI: http://127.0.0.1:${port} (mode=${agent.state.mode})`);
  });
  return server;
}

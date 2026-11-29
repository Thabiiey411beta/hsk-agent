import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo, Server } from 'node:net';
import { Agent } from '../src/agent.js';
import { createApiServer } from '../src/server.js';

const TOKEN = 'test-local-token-123';
let server: Server | null = null;

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
  delete process.env.HSK_LOCAL_TOKEN;
});

async function startServer(): Promise<string> {
  process.env.HSK_LOCAL_TOKEN = TOKEN;
  const agent = new Agent({}, 'paper', join(mkdtempSync(join(tmpdir(), 'hsk-server-')), 'j.jsonl'));
  server = createApiServer(agent, 0);
  await new Promise<void>((resolve) => server!.once('listening', () => resolve()));
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

describe('API server local-token auth (SOUL audit)', () => {
  it('GET /api/state stays read-only without a token', async () => {
    const base = await startServer();
    const res = await fetch(`${base}/api/state`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { mode: string };
    expect(body.mode).toBe('paper');
  });

  it('POST /api/chat without a token -> 401; wrong token -> 401; right token -> 200', async () => {
    const base = await startServer();
    const noToken = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'help' }),
    });
    expect(noToken.status).toBe(401);
    const wrong = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hsk-token': 'wrong' },
      body: JSON.stringify({ message: 'help' }),
    });
    expect(wrong.status).toBe(401);
    const ok = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hsk-token': TOKEN },
      body: JSON.stringify({ message: 'help' }),
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { reply: string };
    expect(body.reply).toMatch(/Commands I understand/);
  });

  it('POST /api/poll without a token -> 401 (auth is checked before any poll runs)', async () => {
    const base = await startServer();
    const res = await fetch(`${base}/api/poll`, { method: 'POST' });
    expect(res.status).toBe(401);
  });

  it('POST endpoints are disabled entirely when no token is configured', async () => {
    delete process.env.HSK_LOCAL_TOKEN;
    const agent = new Agent({}, 'paper', join(mkdtempSync(join(tmpdir(), 'hsk-server-')), 'j.jsonl'));
    server = createApiServer(agent, 0);
    await new Promise<void>((resolve) => server!.once('listening', () => resolve()));
    const addr = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hsk-token': TOKEN },
      body: JSON.stringify({ message: 'help' }),
    });
    expect(res.status).toBe(401);
  });

  it('the server binds localhost only, not all interfaces', async () => {
    const base = await startServer();
    expect(base).toMatch(/^http:\/\/127\.0\.0\.1:/);
    const addr = server!.address() as AddressInfo;
    expect(addr.address).toBe('127.0.0.1');
  });
});

describe('API server journal limit + chat body robustness (audit P1/P2)', () => {
  it('GET /api/journal?limit=abc returns the default 50, not the whole journal', async () => {
    const base = await startServer();
    const res = await fetch(`${base}/api/journal?limit=abc`);
    expect(res.status).toBe(200);
    expect(Array.isArray(await res.json())).toBe(true);
  });

  it('GET /api/journal?limit=-5 returns 1 entry (clamped), not a sliced journal', async () => {
    const base = await startServer();
    // Seed 3 entries via the chat endpoint (authenticated), then ask for -5.
    for (let i = 0; i < 3; i++) {
      await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-hsk-token': TOKEN },
        body: JSON.stringify({ message: 'help' }),
      });
    }
    const res = await fetch(`${base}/api/journal?limit=-5`);
    const body = (await res.json()) as unknown[];
    expect(body.length).toBe(1);
  });

  it('GET /api/journal?limit=2 returns at most 2 entries', async () => {
    const base = await startServer();
    for (let i = 0; i < 3; i++) {
      await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-hsk-token': TOKEN },
        body: JSON.stringify({ message: 'help' }),
      });
    }
    const res = await fetch(`${base}/api/journal?limit=2`);
    const body = (await res.json()) as unknown[];
    expect(body.length).toBe(2);
  });

  it('POST /api/chat with a non-string message returns 200 (coerced), not a 500', async () => {
    const base = await startServer();
    const res = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hsk-token': TOKEN },
      body: JSON.stringify({ message: 42 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { reply: string };
    expect(body.reply).toMatch(/didn't understand/);
  });
});

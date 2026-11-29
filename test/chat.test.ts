import { describe, expect, it } from 'vitest';
import { handleChat } from '../src/chat.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import type { Agent } from '../src/agent.js';

function fakeAgent(vaultStopBps: number | null): Agent {
  return {
    state: {
      config: { ...DEFAULT_CONFIG },
      lastVaultCaps:
        vaultStopBps === null
          ? null
          : { perTradeCapBps: 1000, dailyCapBps: 3000, stopLossBps: vaultStopBps, maxDrawdownBps: 1000, dailyLossLimitBps: 500, halted: false },
      effectiveCaps: null,
      halted: false,
      haltReason: '',
      userHalted: false,
      positions: [],
      equity: 1000,
      lastSignal: null,
      lastTPool: null,
      lastSupra: null,
      lastTrendGate: null,
      lastAtr: null,
    },
    stop: () => {},
    start: () => {},
  } as unknown as Agent;
}

describe('handleChat risk replies (SOUL audit: effective stop, not local)', () => {
  it('"set risk to high" with a 2% vault stop reports the effective 2% stop', () => {
    const agent = fakeAgent(200);
    const res = handleChat(agent, 'set risk to high');
    expect(agent.state.config.stopLoss).toBeCloseTo(0.03);
    expect(res.reply).toMatch(/stop-loss 3\.0% local/);
    expect(res.reply).toMatch(/effective stop 2\.0%, capped by the vault's 2\.0%/);
  });

  it('"set risk to high" with no vault caps read yet says the effective stop is unknown', () => {
    const agent = fakeAgent(null);
    const res = handleChat(agent, 'set risk to high');
    expect(res.reply).toMatch(/no vault caps read yet — effective stop unknown/);
  });

  it('"set risk to low" (1% local, vault 2%) is not capped — no vault note', () => {
    const agent = fakeAgent(200);
    const res = handleChat(agent, 'set risk to low');
    expect(agent.state.config.stopLoss).toBeCloseTo(0.01);
    expect(res.reply).toMatch(/stop-loss 1\.0% local/);
    expect(res.reply).not.toMatch(/capped by the vault/);
  });
});

describe('handleChat halt / resume sets the user-halt flag', () => {
  it('halt sets userHalted; resume clears it', () => {
    const agent = fakeAgent(null);
    handleChat(agent, 'halt');
    expect(agent.state.halted).toBe(true);
    expect(agent.state.userHalted).toBe(true);
    handleChat(agent, 'resume');
    expect(agent.state.halted).toBe(false);
    expect(agent.state.userHalted).toBe(false);
  });

  it('"please halt" halts, but a question mentioning pause does not (audit P2)', () => {
    const agent = fakeAgent(null);
    const res = handleChat(agent, 'can we pause for a bit?');
    expect(agent.state.userHalted).toBe(false);
    expect(res.reply).toMatch(/didn't understand/);
    handleChat(agent, 'please halt');
    expect(agent.state.userHalted).toBe(true);
  });
});

describe('handleChat cap honesty (audit P1: local vs effective caps)', () => {
  it('"set position size to 20%" reports the vault-capped 10% effective cap', () => {
    const agent = fakeAgent(200);
    const res = handleChat(agent, 'set position size to 20%');
    expect(agent.state.config.perTradeCap).toBeCloseTo(0.2);
    expect(res.reply).toMatch(/Per-trade cap set to 20% of equity \(local\)/);
    expect(res.reply).toMatch(/effective cap 10%, capped by the vault's 10%/);
  });

  it('"set position size to 5%" (under the vault cap) carries no vault note', () => {
    const agent = fakeAgent(200);
    const res = handleChat(agent, 'set position size to 5%');
    expect(res.reply).toMatch(/Per-trade cap set to 5%/);
    expect(res.reply).not.toMatch(/capped by the vault/);
  });

  it('"set risk to high" with a 25% local cap notes the vault cap too', () => {
    const agent = fakeAgent(200);
    agent.state.config.perTradeCap = 0.25;
    const res = handleChat(agent, 'set risk to high');
    expect(res.reply).toMatch(/capped by the vault at 10% effective/);
  });

  it('status shows EFFECTIVE caps when the vault has been read', () => {
    const agent = fakeAgent(200);
    agent.state.config.perTradeCap = 0.25; // local overstates
    (agent.state as unknown as Record<string, unknown>).effectiveCaps = {
      perTradeCap: 0.1, dailyCap: 0.3, stopLoss: 0.02, maxDrawdown: 0.1, dailyLossLimit: 0.05,
    };
    const res = handleChat(agent, 'status');
    expect(res.reply).toMatch(/Caps \(effective, tighter of vault vs local\): per-trade 10%/);
    expect(res.reply).not.toMatch(/per-trade 25%/);
  });

  it('status says the effective caps are unknown before the first vault read', () => {
    const agent = fakeAgent(null);
    const res = handleChat(agent, 'status');
    expect(res.reply).toMatch(/Caps \(local — vault not read yet, effective caps unknown\)/);
  });

  it('positions show the entry price at 6 decimals, not 2 (audit P2)', () => {
    const agent = fakeAgent(null);
    (agent.state as unknown as Record<string, unknown>).positions = [
      { mode: 'paper', whsk: 115.06, entryPrice: 0.0868845, sizeUsdt: 10, pool: 'tWHSK/tUSDT 0.3%', entryScore: 70 },
    ];
    const res = handleChat(agent, 'show positions');
    expect(res.reply).toMatch(/0\.08688/);
    expect(res.reply).not.toMatch(/@ 0\.09 /);
  });
});

// Conversational interface: parse plain-English commands into agent actions.
// Commands: positions / pnl / status / set size <n>% / set frequency <seconds> /
// set risk <low|medium|high> / set target <USDT/WHSK|...> / halt / resume / help
import type { Agent } from './agent.js';

export interface ChatResult {
  reply: string;
  changed?: string;
}

export function handleChat(agent: Agent, raw: string): ChatResult {
  const text = raw.trim().toLowerCase();
  const s = agent.state;
  const cfg = s.config;

  if (/^(help|commands|\?)$/.test(text)) {
    return {
      reply: [
        'Commands I understand:',
        '- "show positions" / "pnl" / "status" — live positions, P&L, last signal',
        '- "show supra" / "show twap" / "show vault" — oracle, TWAPs, on-chain caps (read-only)',
        '- "set position size to 5%" — per-trade cap (1–25%)',
        '- "set trade frequency to 30 seconds" — poll interval (15s–1h)',
        '- "set risk to low / medium / high" — risk appetite + stop-loss',
        '- "set target asset to tWHSK/tUSDT" — target pair (only tWHSK/tUSDT on testnet)',
        '- "halt" / "resume" — pause / resume trading',
        'The trend gate is a safety rule, not a toggle — it cannot be switched off.',
      ].join('\n'),
    };
  }
  // COMMANDS FIRST: the read-only branches below match loose substrings
  // ("position", p..l in "please", "status"), which used to shadow the
  // commands — "set position size to 5%" answered with the positions list
  // and "please halt" answered with P&L. Setters and halt/resume are
  // checked before any substring reader.
  const sizeMatch = text.match(/position size (?:to )?(\d+(?:\.\d+)?)\s*%/);
  if (sizeMatch) {
    const pct = Number(sizeMatch[1]);
    if (pct < 1 || pct > 25) return { reply: 'Position size must be between 1% and 25% of equity.' };
    cfg.perTradeCap = pct / 100;
    // The reply must not promise more than the vault allows: the effective
    // per-trade cap is the tighter of local vs the vault's 10% ceiling.
    const vaultCap = s.lastVaultCaps ? s.lastVaultCaps.perTradeCapBps / 10_000 : null;
    const effective = vaultCap === null ? cfg.perTradeCap : Math.min(cfg.perTradeCap, vaultCap);
    const vaultNote =
      vaultCap === null
        ? ' (no vault caps read yet — effective cap unknown until the next poll)'
        : vaultCap < cfg.perTradeCap
          ? ` — effective cap ${(effective * 100).toFixed(0)}%, capped by the vault's ${(vaultCap * 100).toFixed(0)}%`
          : '';
    return { reply: `Per-trade cap set to ${pct}% of equity (local)${vaultNote}.`, changed: `perTradeCap=${pct}%` };
  }
  const freqMatch = text.match(/frequen\w+ (?:to )?(\d+)\s*(second|minute|hour)/);
  if (freqMatch) {
    const n = Number(freqMatch[1]);
    const unit = freqMatch[2];
    const secs = unit.startsWith('minute') ? n * 60 : unit.startsWith('hour') ? n * 3600 : n;
    if (secs < 15 || secs > 3600) return { reply: 'Trade frequency must be between 15 seconds and 1 hour.' };
    cfg.pollSeconds = secs;
    return { reply: `Polling every ${secs} seconds now.`, changed: `pollSeconds=${secs}` };
  }
  const riskMatch = text.match(/risk (?:to )?(low|medium|high)/);
  if (riskMatch) {
    const level = riskMatch[1];
    if (level === 'low') {
      cfg.riskAppetite = 0.25;
      cfg.stopLoss = 0.01;
      cfg.perTradeCap = Math.min(cfg.perTradeCap, 0.05);
    } else if (level === 'medium') {
      cfg.riskAppetite = 0.5;
      cfg.stopLoss = 0.02;
    } else {
      cfg.riskAppetite = 0.9;
      cfg.stopLoss = 0.03;
      cfg.perTradeCap = Math.min(Math.max(cfg.perTradeCap, 0.1), 0.25);
    }
    // The stop the agent actually enforces is the TIGHTER of local vs
    // vault — reply with the effective stop, not the local one (a vault
    // stop of 2% caps a local 3% "high" setting).
    const vaultStop = s.lastVaultCaps ? s.lastVaultCaps.stopLossBps / 10_000 : null;
    const effectiveStop = vaultStop === null ? cfg.stopLoss : Math.min(cfg.stopLoss, vaultStop);
    const vaultNote =
      vaultStop === null
        ? ' (no vault caps read yet — effective stop unknown until the next poll)'
        : vaultStop < cfg.stopLoss
          ? ` — effective stop ${(effectiveStop * 100).toFixed(1)}%, capped by the vault's ${(vaultStop * 100).toFixed(1)}%`
          : '';
    // Same honesty rule for the per-trade cap "high" sets (up to 25%
    // local): the vault's 10% ceiling still governs the effective cap.
    const vaultCap = s.lastVaultCaps ? s.lastVaultCaps.perTradeCapBps / 10_000 : null;
    const capNote =
      vaultCap !== null && cfg.perTradeCap > vaultCap
        ? ` Per-trade cap ${(cfg.perTradeCap * 100).toFixed(0)}% local is capped by the vault at ${(vaultCap * 100).toFixed(0)}% effective.`
        : '';
    return { reply: `Risk appetite set to ${level} (appetite ${cfg.riskAppetite}, stop-loss ${(cfg.stopLoss * 100).toFixed(1)}% local${vaultNote}).${capNote}`, changed: `risk=${level}` };
  }
  const targetMatch = text.match(/target (?:asset|pair)? ?(?:to )?([a-z]+\/[a-z]+)/);
  if (targetMatch) {
    const pair = targetMatch[1].toUpperCase();
    if (pair === 'TWHSK/TUSDT' || pair === 'TUSDT/TWHSK') {
      return { reply: 'Target asset is tWHSK/tUSDT — already the active pair.' };
    }
    if (pair === 'USDT/WHSK') {
      return { reply: 'USDT/WHSK is no longer the traded pair — those pools are synthetic; they are read as a diagnostic only. The active pair is tWHSK/tUSDT. Target unchanged.' };
    }
    return { reply: `${pair} is not available on HSK testnet with verified pools — only tWHSK/tUSDT is supported. Target unchanged.` };
  }
  // Anchored to the start (optional "please"): the old /^halt|pause|.../
  // pattern matched "pause" ANYWHERE in the message, so a question
  // mentioning pausing halted trading by accident.
  if (/^(please )?(halt|pause|stop trading)\b/.test(text)) {
    s.halted = true;
    // User halt: survives day rollover (see agent.ts poll) — only "resume"
    // clears it. A risk halt does not set this flag.
    s.userHalted = true;
    s.haltReason = 'halted by user via chat';
    agent.stop();
    return { reply: 'Trading halted. Open positions stay open; say "resume" to restart polling.', changed: 'halted' };
  }
  if (/^(please )?(resume|restart)\b/.test(text)) {
    s.halted = false;
    s.userHalted = false;
    s.haltReason = '';
    agent.start();
    return { reply: 'Trading resumed.', changed: 'resumed' };
  }
  if (/show supra/.test(text)) {
    const sup = s.lastSupra;
    if (!sup) return { reply: 'No Supra reading yet — first poll pending.' };
    return {
      reply: `Supra HSK/USD (pair 517): $${sup.price} — age ${Math.round(sup.ageSec)}s (${(sup.ageSec / 86400).toFixed(2)}d), ${sup.fresh ? 'FRESH — scores in the signal' : 'STALE — treated as missing, scores 0'}.`,
    };
  }
  if (/show twap/.test(text)) {
    const t = s.lastTPool;
    if (!t) return { reply: 'No t-pool TWAP yet — first poll pending.' };
    return {
      reply: [
        `tWHSK/tUSDT pool: spot ${t.spot.toFixed(6)} tUSDT/tWHSK`,
        `24h observe() TWAP ${t.twap24h.toFixed(6)} (${t.frozen24h ? 'frozen — no trades in window' : 'live'})`,
        `7d observe() TWAP ${t.twap7d.toFixed(6)} (${t.frozen7d ? 'frozen — no trades in window' : 'live'})`,
      ].join('\n'),
    };
  }
  if (/show vault/.test(text)) {
    const v = s.lastVaultCaps;
    if (!v) return { reply: 'No vault caps read yet — first poll pending.' };
    const e = s.effectiveCaps;
    return {
      reply: [
        `RiskVault v3 caps (on-chain): per-trade ${(v.perTradeCapBps / 100).toFixed(0)}%, daily ${(v.dailyCapBps / 100).toFixed(0)}%, stop-loss ${(v.stopLossBps / 100).toFixed(0)}%, max drawdown ${(v.maxDrawdownBps / 100).toFixed(0)}%, daily loss ${(v.dailyLossLimitBps / 100).toFixed(0)}%, halted: ${v.halted ? 'YES' : 'no'}`,
        e ? `Effective (tighter of vault vs local): per-trade ${(e.perTradeCap * 100).toFixed(0)}%, daily ${(e.dailyCap * 100).toFixed(0)}%, stop-loss ${(e.stopLoss * 100).toFixed(1)}%, max drawdown ${(e.maxDrawdown * 100).toFixed(0)}%, daily loss ${(e.dailyLossLimit * 100).toFixed(1)}%` : 'Effective caps unknown until the next poll reads the vault.',
      ].join('\n'),
    };
  }
  if (/position|holding/.test(text)) {
    if (s.positions.length === 0) return { reply: 'No open positions. Paper equity is ' + s.equity.toFixed(2) + ' USDT.' };
    return {
      // Entry prices are ~0.087 on the t-pool — toFixed(2) would print
      // "0.09" and hide the real price. Six decimals everywhere a price
      // is shown (the web UI already uses 6).
      reply: s.positions
        .map((p) => `${p.mode.toUpperCase()} ${p.whsk.toFixed(4)} WHSK entered @ ${p.entryPrice.toFixed(6)} USDT/WHSK, size ${p.sizeUsdt} USDT, pool ${p.pool}, score ${p.entryScore}`)
        .join('\n'),
    };
  }
  if (/p\W?l|profit|loss/.test(text)) {
    const pnl = s.equity - cfg.paperEquityUsdt;
    return {
      reply: `Paper P&L: ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} USDT (${((pnl / cfg.paperEquityUsdt) * 100).toFixed(2)}%) on ${cfg.paperEquityUsdt} USDT starting equity. Daily P&L ${s.dailyPnl.toFixed(2)} USDT. Trades so far: ${s.trades}. (Paper numbers — not live profit.)`,
    };
  }
  if (/status/.test(text)) {
    const sig = s.lastSignal;
    const t = s.lastTPool;
    const g = s.lastTrendGate;
    const a = s.lastAtr;
    return {
      reply: [
        `Mode: ${s.mode} | Halted: ${s.halted ? 'YES — ' + s.haltReason : 'no'}`,
        `Equity: ${s.equity.toFixed(2)} USDT | Positions: ${s.positions.length} | Polls: ${s.polls} | Live trades this run: ${s.liveTrades}`,
        sig ? `Last signal: score ${sig.score}/100 (${sig.direction}), supra ${sig.components.supra}, twap ${sig.components.twap}, volume ${sig.components.volume}` : 'No signal yet — first poll pending.',
        t ? `t-pool: spot ${t.spot.toFixed(6)}, 24h TWAP ${t.twap24h.toFixed(6)}, 7d TWAP ${t.twap7d.toFixed(6)}` : '',
        s.lastPrices ? `Old pools (diagnostic only): 0.05% ${s.lastPrices.lowFee.toFixed(2)} USDT/WHSK, 0.3% ${s.lastPrices.highFee.toFixed(2)}` : '',
        g ? `Trend gate: ${g.pass ? 'PASS' : 'FAIL'} — ${g.reasons.join('; ')}` : '',
        a ? `ATR: ${a.fallback ? `fallback (${a.reason})` : `ATR ${a.atr!.toFixed(6)}, stop ${a.stopPrice!.toFixed(6)}`}` : '',
        // Show the EFFECTIVE caps (tighter of vault vs local) when the vault
        // has been read — the local config alone overstates what the agent
        // may do (e.g. a local 25% per-trade cap is still capped at the
        // vault's 10%). Before the first vault read, say so.
        s.effectiveCaps
          ? `Caps (effective, tighter of vault vs local): per-trade ${(s.effectiveCaps.perTradeCap * 100).toFixed(0)}%, daily ${(s.effectiveCaps.dailyCap * 100).toFixed(0)}%, stop-loss ${(s.effectiveCaps.stopLoss * 100).toFixed(1)}%, poll every ${cfg.pollSeconds}s, risk appetite ${cfg.riskAppetite}`
          : `Caps (local — vault not read yet, effective caps unknown): per-trade ${(cfg.perTradeCap * 100).toFixed(0)}%, daily ${(cfg.dailyCap * 100).toFixed(0)}%, stop-loss ${(cfg.stopLoss * 100).toFixed(1)}%, poll every ${cfg.pollSeconds}s, risk appetite ${cfg.riskAppetite}`,
      ].join('\n'),
    };
  }
  return {
    reply: `I didn't understand "${raw.trim()}". Try "help", "show positions", "pnl", "status", or "set risk to low".`,
  };
}

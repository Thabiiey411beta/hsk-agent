# HSK Verifiable Agent — AI Agent Trading (Track 1, HSK Chain Horizon Hackathon)

A **paper-first, verifiable** AI trading agent on HSKSwap (HSK Chain testnet).
Every decision — signal, size, risk check, outcome — is logged with its reasons
to a JSONL decision journal, so any trade can be audited after the fact.

**What it does:** watches the fairly-priced **tWHSK/tUSDT pool** (0.3% fee tier),
scores a Supra-oracle-reference + on-chain-TWAP-deviation + swap-volume-trend
signal, applies a hard trend gate, sizes by ATR when the data supports it,
enforces the tighter of on-chain (RiskVault v3) vs local caps, and trades paper
by default. Live testnet execution via SwapRouter02 is available behind
`--live` (testnet only; mainnet is refused; one live trade max per run,
≤ 10 tUSDT). A live trade anchors the journal batch on the vault and attests
via EAS. The old USDT/WHSK pools are synthetic — read as a
diagnostic only, never traded. (Frozen Nov 1–27; trading resumed Nov 28–29.)
A conversational UI lets you see positions/P&L live and adjust size, frequency,
risk appetite and target assets (`show supra` / `show twap` / `show vault`
are read-only; the trend gate cannot be switched off).

## Quick start

```bash
npm install
npm run build
npm test            # 208 unit tests, all green (17 files)
npm run paper       # paper mode + web UI at http://localhost:8787
```

Or a single poll: `node dist/cli.js --once`
Backtest on real subgraph history: `node dist/cli.js --backtest 365`
(a second replay covers the t-pool's own swap history)
Dry-run the execution path (quote → build → simulate, sends nothing):
`node dist/cli.js --dry-run 10 <your-address>` (tUSDT → tWHSK on the t-pool)

Live testnet (needs test HSK + tUSDT/tWHSK — see `FUNDS.md`):
```bash
cp .env.example .env   # put a FRESH testnet-only private key in .env (never commit it)
node dist/cli.js --live            # loop; ONE live trade max per run, <= 10 tUSDT
node dist/cli.js --live --once     # single poll, then exit
```

## Architecture

See `DESIGN.md`. Core: `src/agent.ts` (poll loop), `src/signal.ts`
(`scoreTPoolSignal`: supra 30 + TWAP(24h) 45 + volume 25, with the
reference median as a capped 14-pt fallback while Supra is stale; the old
two-pool `scoreSignal` is backtest-only now), `src/supra.ts` (Supra Push
Oracle reader, pair 517 HSK/USD, 24h staleness rule),
`src/referenceMedian.ts` (off-chain median fallback — NOT an oracle),
`src/observe.ts` (on-chain TWAP via `observe()`), `src/trend.ts` (hard trend gate), `src/atr.ts` (ATR sizing),
`src/execution.ts` (simulation-before-send swaps), `src/vault.ts` (RiskVault v3
client: caps, anchor, registerPosition, exit checks), `src/attest.ts`
(hash chain + EAS attestation), `src/sizing.ts`, `src/risk.ts` (fail-closed
gates), `src/journal.ts`, `src/subgraph.ts`, `src/quoter.ts` (QuoterV2 +
SwapRouter02), `src/backtest.ts` (two-pool replay + t-pool replay),
`src/chat.ts` + `src/server.ts` (UI + chat).
Contract: `contracts/RiskVault.sol` v3 — on-chain caps + anchor +
registerPosition + poolKind-aware `exitIfBreached` (Hardhat; deploy script in
`scripts/deploy.ts`, mainnet NOT run — see `MAINNET-NOTE.md`).

## Verified live results (2026-11-23)

- Testnet chain 133, gas ~1 gwei; subgraph live; primary market is the
  tWHSK/tUSDT pool `0x840fa6e4...` (0.0868845 tUSDT/tWHSK at the 23 Nov check,
  frozen then — no swaps since Nov 4; TWAPs 1h/24h/7d all frozen, 30d reverts).
  **Update 29 Nov 2026 (audit re-check, live):** the t-pool traded again —
  last swap 28 Nov 20:27 UTC, spot 0.08715, 72 swaps / 5 daily bars; the old
  USDT/WHSK pools also resumed (last swaps 29 Nov, 74.76 vs 56.96, spread
  ~2,655 bps). "Frozen" is no longer current state — see DESIGN.md.
- Paper poll: signal score 0/100 < threshold 60 → **no trade** (correct:
  frozen TWAP, stale Supra, zero volume). **Re-checked 29 Nov ~13:20 SAST
  on the final build:** still score 0/100, no trade — R3 divergence breach
  857 bps (t-pool 0.087157 vs reference median ~0.0802), R2 stale (last
  swap ~15h old), Supra stale >24h. The new R2/R3 rules fire correctly
  on live data.
- Live `--once` poll: same — signal 0, **no live trade executed**. The
  threshold was not lowered to force a trade; the one-live-trade allowance
  is unspent.
- RiskVault v3 `0xFD67902CEB5AE3712EcE53F251c474f0Ef89181E` (REDEPLOYED
  2026-11-30 from current source — audit P1-8 drift fixed; deploy tx
  `0x0fe72a98...`): pool = t-pool, poolKind = 1, caps 10/30/2/10/5%.
  Verified live 30 Nov: deployed code keccak == compiled artifact
  (11,284 bytes); a stop below the price does not trigger; a stop above
  the price triggers (`exitIfBreached` tx `0x58cc9337...`); `setAgent(0)`
  reverts `InvalidAgent`. Old v3 `0x67fD...` stays deployed, superseded.
  NOTE: current source now differs from the mainnet vault (11,183 bytes)
  by the setAgent guard only — mainnet is unchanged on-chain.
- Backtest (365d, real subgraph swaps, two-pool replay): **v1 baseline
  (original weights, reproduced): 82 events, 8 trades, 0 wins, −42.73 USDT
  (−4.27%). With the trend gate: 26 signals seen, 26 gate-blocked, 0 trades,
  0 PnL — the gate vetoed every losing entry. New signal + gate + ATR:
  0 trades, 0 PnL. T-pool replay (26 swaps, Nov 2–4): 0 trades, 0 PnL.**
  **Re-run 29 Nov 2026 (audit, post-fix code, live subgraph — the dataset
  grew to 301 events / 72 t-pool swaps): v1 — 12 trades, −46.18 USDT;
  v1 + gate — 1 trade, −0.12 USDT (195 signals, 194 gate-blocked — the gate
  no longer vetoes everything on the new sideways data); v1 + ATR (trailing,
  lookahead fixed) — 12 trades, −43.80 USDT; v2 — 0 trades; t-pool replay —
  0 trades. The 23 Nov numbers above are the snapshot on the 82-event
  dataset, not reproducible from today's larger history. Full detail in
  DESIGN.md ("Backtest before/after").**
  **Re-run 29 Nov 2026 ~13:20 SAST on the final code (365d): 302 events
  (one new swap since the audit run) — v1 12 trades, −46.36 USDT, max
  drawdown 4.64%; v1+gate 1 trade, −0.12; v1+ATR 12 trades, −43.85;
  v2 0 trades; t-pool 0 trades. The v1 max drawdown (4.64%, MTM equity
  curve) is the baseline the mainnet validation is measured against.**
  **Re-run 30 Nov 2026 ~09:05 SAST on the final code + buy-side fix
  (365d): traded price is now `min(lowFee, highFee)` — the pool a real
  execution would use (the old code always entered at the low-fee pool,
  which is the EXPENSIVE one live: 78.24 vs 54.18). 357 events — v1 15
  trades, 7W/8L, −54.80 USDT, maxDD 6.51%; v1+gate 0 trades (271
  signals, 271 blocked); v1+ATR 15 trades, −63.11; v2 0; t-pool 0
  (74 swaps). 30d window flipped to winning on the fix: v1 5 trades,
  5W/0L, +10.89. The 365d v1 baseline is still losing — the fix
  corrects the entry price, it does not make the testnet strategy
  profitable. Full detail in DESIGN.md ("Backtest before/after").**
- **Mainnet paper validation (30 Nov 2026, `node dist/cli.js
  --backtest-mainnet`, saved real swaps — NOT live profit): WHSK/USDT
  0.3% mainnet, 27,057 swaps, 1 Feb–29 Nov 2026: 41 trades, 21 wins,
  51.2% win rate, profit factor 0.90, −1.69 USDT, max drawdown 1.99%.
  WETH/USDT 0.3% mainnet, 12,956 swaps, 21 Apr–29 Nov 2026: 34 trades,
  19 wins, 55.9%, PF 3.81, +36.68 USDT, maxDD 1.16%. WBTC/USDT 0.3%
  mainnet, 448 swaps, 21 Apr–29 Nov 2026: 4 trades, 4 wins, 100%,
  +8.76 USDT, maxDD 0.08%. Combined: 79 trades,
  44 wins, 55.7%, PF 2.43, +43.75 USDT (+1.46%), maxDD 0.81%. THE BAR
  (100+ trades, less drawdown, more wins than the v1 baseline) is NOT met:
  the wins leg passes (44 wins vs 7) and the drawdown leg passes (0.81%
  vs 6.51%), but the trade-count leg fails — 79 of 100, shortfall 21.
  The 76→79 move came from the R3 freshness gate (30 Nov): R3 now
  evaluates only when the prior day's pool close is fresh (last swap
  within 6h of the 00:00 UTC CoinGecko point) — validation showed the
  ungated rule fired on stale closes, not divergence (42/57 breach days
  had gaps > 6h). 3h and 6h cutoffs give identical results; 12h
  reproduces the pre-fix 76. Reference = CoinGecko daily points (proxy,
  capped ±14, NOT an oracle); TWAPs = trailing-swap proxies. Full detail
  in DESIGN.md ("Limitations fixes + mainnet paper validation").**
  Diagnosis: testnet WHSK collapsed ~99% over 2026 (6,363 → 78 USDT/WHSK,
  synthetic testnet pricing); a mean-reversion strategy buys into that
  downtrend, and sparse swaps let stop-losses gap through. This is a paper
  number on synthetic testnet data — **not live profit, not a real market.**
- No live testnet trade executed: no test HSK could be obtained from this VM
  (official faucet unreachable, test tokens have no public mint — see `FUNDS.md`).
  (That line is now historical: the agent wallet holds 0.0887 tHSK + 1,000 tUSDT
  + 10,000 tWHSK from the v2 faucet claims, checked live 23 Nov ~13:15 SAST;
  the live trade still did not happen because the signal never cleared 60.)

## Supra Push Oracle reference (2026-11-23)

The signal includes a Supra HSK/USD reference component (30 pts, only when the
reading is FRESH). Supra Push Oracle (DORA S-Values) on testnet:
`0x6Cd59830AAD978446e6cc7f6cc173aF7656Fb917`, pair 517 = HSK/USD, tuple
`getSvalue` interface (`checkPrice` reverts — not used). **Honest status: the
feed was ~6–7 days stale on both chains at integration time** (testnet pair 517:
$0.08426, ~6.2 days old), so the component scores 0 on testnet until Supra
resumes pushing — stale is treated as missing, never used as if fresh. When
fresh, expect saturation at −30 on testnet: pool WHSK (~54–78 USDT/WHSK) sits
~643–928x above the oracle — synthetic testnet pricing, not a reader bug; the
code is deliberately not retuned for testnet (on mainnet, where pool and oracle
agree within a few %, it behaves normally). Supra is a **partner feed, not the
sole official one** — HSK also adopted Chainlink Data Streams. Known risk, not
a blocker: a July 2026 Bonzo Lend oracle exploit on another chain involved
Supra. Full detail in `DESIGN.md` (Supra section) and `src/supra.ts`.

APRO was checked as a second feed and stays OUT: re-verified live 23 Nov
12:51 SAST, all three testnet feeds are ~224 days stale (last push April
2026) and the USDT/USD feed reports a nonsensical $2,195. Testnet has no
APRO HSK/USD feed at all. A stale second feed adds noise, not redundancy —
see `DESIGN.md` (oracle landscape) and the verification record in the goal
workspace (`hidden_files/apro-20261123.md`).

## Reference median fallback — NOT an oracle (2026-11-23)

While Supra is stale, the signal's reference slot is filled by the median of
four independent venues — CoinGecko `hashkey-ecopoints`, Kraken HSK/USD,
Gate.io HSK/USDT, MEXC HSK/USDT — implemented in `src/referenceMedian.ts`.
**It is NOT an oracle:** no signing, no on-chain verification, it trusts
those CEX APIs. Rules: ≥3 of 4 sources fresh, median, reject if spread >2%,
last-good cached max 5 min (served only after a fetch failure, never over a
spread rejection). A fresh Supra always wins — the median is not even fetched
while Supra is fresh — and its contribution is **capped at ±14 pts**, so
14 + TWAP 45 = 59 < threshold 60: it can never push the score over threshold
on its own. Threshold 60 and the hard trend gate are unchanged. HashKey
Exchange HSK/USD is excluded on purpose (it printed $0.08434, +4.7% above
consensus). **Live at integration (23 Nov 13:10 SAST, paper `--once`):**
median $0.080631, all 4 venues, 0.198% spread; Supra $0.08426, ~6.22 days
stale. Signal score 0 (median component −11), no trade. Full detail in
`DESIGN.md` (reference median section) and the verification record in the
goal workspace (`hidden_files/opensource-oracle-fallback-20261123.md`).

## Chat commands

`status` · `show positions` · `pnl` · `show supra` · `show twap` ·
`show vault` · `set position size to 5%` ·
`set trade frequency to 30 seconds` · `set risk to low|medium|high` ·
`set target asset to tWHSK/tUSDT` · `halt` / `resume` · `help`

The trend gate is a safety rule, not a toggle — there is no command to switch
it off.

## Mainnet decision (needs Newton)

Per the verified DoraHacks rules, mainnet deployment is required for demo
eligibility AND prize claim. This repo ships the mainnet deploy script but does
**not** run it. See `MAINNET-NOTE.md` before deciding.

## Demo

See `DEMO.md` (3-minute video outline).

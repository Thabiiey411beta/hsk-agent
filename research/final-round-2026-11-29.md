# Final fix round — research + lever verdicts, 2026-11-29

Last planned round. Standing instruction: research first, implement only what
the evidence supports, re-run the full paper validation. No threshold changes
(60 stays), no loosened caps, no fail-open changes, no synthetic trades, no
parameter tuned solely to hit 100.

Baseline entering the round (reproduced exactly before any change):
73 combined trades (WHSK 39 + WETH 34), 37W/36L, WR 50.7%, PF 1.99,
+31.55 USDT (+1.58% on 2,000), maxDD 1.22%. Bar: 100+ trades, more wins
and less drawdown than the v1 baseline (12 trades, 0 wins, −46.36, maxDD
4.64%). Shortfall: 27 trades.

## 1. Research (web, 2026-11-29, sources cited)

### 1.1 Uniswap V3 mean reversion vs momentum / regime switching
- ADX(14) ≥ 25 = trending, < 20–25 = ranging is the standard Wilder
  convention, but it is a convention from 1970s daily commodity charts, not
  a law; ADX is doubly smoothed so it lags — by the time it crosses 25 a
  trend is often 40–60% mature. The useful form is a switch between two
  playbooks with hysteresis (trend mode above 25, back to range mode only
  below 20), not a single-threshold flip.
  Sources: https://fxnx.com/en/blog/adx-above-25-testing-trend-strength-threshold
  (accessed 2026-11-29); https://DataPigTechnologies.com/blog/adx-indicator-trend-strength
  (Sep 2026); https://skills.himanshujangir.com/skills/regime-detection-for-strategy-switching/
  (accessed 2026-11-29).
- Implication for this build: the shipped regime switch (ADX ≥ 25 momentum
  / < 25 mean reversion, single threshold) is the standard rule and stays.
  Hysteresis (20/25) was considered and NOT implemented: entries here are
  gate-limited (WHSK gate blocks 1,636 of 1,956 signals), not mode-limited,
  so a mode-flip refinement cannot plausibly add the ~24 missing trades,
  and adding stateful mode memory to the replay would be a signal change
  without evidence it adds trades.

### 1.2 TWAP / oracle signal design; fee-tier and liquidity effects
- Uniswap V3 TWAP is a geometric-mean (tick) average over a ring of
  observations; a single-block distortion is prohibitively expensive on
  liquid pools, but thin pools are cheap to move at any window length, and
  the flip side of manipulation resistance is lag — a TWAP lags a real
  crash. Fee tiers segregate flow: the lowest-fee pool carries different
  observation density than the next tier up, and reading the wrong pool
  can show a stale buffer. Spot price from a thin pool is a snapshot of
  one market maker's inventory, not a market-wide rate; TWAP/VWAP collapse
  venue disagreement into one number.
  Sources: https://eco.com/support/en/articles/15453952-stablecoin-twap-and-vwap-benchmarks-explained
  (accessed 2026-11-29); https://orcacrypto.io/learn/advanced/oracles/
  (accessed 2026-11-29); https://nftvenueledger.com/protocols/uniswap-v3-geometric-mean-twap-oracle-manipulation-cost
  (accessed 2026-11-29); https://hackernoon.com/anatomy-of-a-multi-block-attack?ref=hackernoon.com
  (accessed 2026-11-29).
- Implication: the 24h TWAP + 7d gate + 3% R3 divergence design is the
  right shape for these pools and stays. The WBTC leg's 22 R3-breach days
  (vs 1 on WHSK, 34 on WETH) are exactly this effect — a thin pool's price
  disagreeing with the global reference — and R3 correctly blocked 6
  entries there. No change.

### 1.3 Stop-loss placement under gap risk; position sizing under sparse data
- Stops measured in ATR, not percent, behave the same across assets: on
  six large coins (Binance spot, 4h, Nov 2025–Nov 2026) a 2% stop was
  touched within 24h on 29% of BTC entries and 47% on SOL/DOGE (no edge in
  the entries — pure noise measurement); a 2× ATR stop was touched 20–22%
  of the time on every coin. A stop's job is to cap damage when the idea
  is wrong, not to make a trade profitable; stops add value only when
  prices have momentum (Kaminski & Lo, Journal of Financial Markets).
  A trend filter + hard stop at 2 ATR turned a losing Bollinger
  mean-reversion backtest positive on BTC/ETH/SOL (PerpRoom, 3y Binance
  data, fees included).
  Sources: https://navixa.io/blog/where-to-place-stop-loss-crypto
  (accessed 2026-11-29); https://perproom.com/posts/bollinger-bands-trend-filter-backtest/
  (2026-11-12/17); https://dev.to/trendrider/i-tested-4-stop-loss-methods-on-my-crypto-bot-heres-what-actually-works-47i0
  (accessed 2026-11-29 — single-bot anecdote, weak evidence, not relied on).
- Implication: the shipped 2× ATR stop (fixed 2% fallback) + hard trend
  gate is already the literature-supported shape. No stop change. The
  24h time-exit idea in the dev.to anecdote has no credible basis and was
  not adopted; the hold-period diagnostic below confirms hold length is
  not the binding constraint anyway.

### 1.4 HSK short path — none exists on-chain
- DeFiLlama HSK Chain page, read 2026-11-29 15:26 SAST
  (https://defillama.com/chain/hsk-chain?chainFees=true&events=false&tvl=false):
  chain DeFi TVL $1,201, 24h fees $15, 41 active addresses. 9 protocols:
  hskhodlium (Liquid Staking, $178,227), HyperInDex (DEXs, $705.92),
  DODO AMM (DEXs, $494.59), Pell Network (Restaking, $0.80), DeSyn
  Protocol ($0), Nordstern.Finance (DEX Aggregator), Hyperlane (bridge),
  CCIP (bridge), Primus (Oracle). **Zero lending protocols, zero
  perpetuals.** There is no venue on HSK Chain today where a short
  (borrow-and-sell or perp) can be executed.
- HSK Chain × Base cooperation announced 2026-11-18 (PRNewswire,
  https://www.prnewswire.com/news-releases/hsk-chain-and-base-collaborate-to-connect-asias-premier-onchain-asset-with-global-liquidity-302943441.html):
  HashKey On-Chain adopts Base as its core network; the teams "will also
  partner with Morpho to offer permissioned CeDeFi lending to eligible
  clients". No launch date, no product, no collateral/borrow mechanics,
  permissioned access only, and on Base — not an executable HSK short
  path. Also reported: https://ethdaily.net/2026/11/20/hsk-chain-and-base-outline-cooperation-on-tokenized-assets-and-lending/
- Verdict: shorts stay unimplemented (diagnostic only, as before). The
  +36 WHSK +14 WETH short diagnostic from round 2b remains a venue
  limitation, not a missed implementation.

### 1.5 HSK / hackathon agent builds
- No public HSK agent build with a comparable verified paper-validation
  record was found in this round's searches. The repo's own prior research
  (research-limitations-20261129.md, research/topic-b-routing-quoting-execution.md)
  remains the grounding for HSK-specific facts (subgraph, pools, oracles).
  Nothing in the public material contradicts the shipped design.

## 2. Levers tested

### (a) Micro-pools as extra replay legs — WBTC SHIPPED, B EXCLUDED
Pool census (mainnet subgraph
`https://graphnode.hashkeychain.net/subgraphs/name/hskswap`, read 2026-11-29):
WHSK/USDT 27,127 txs; WETH/USDT 12,976; **WBTC/USDT
`0xd9ea2ce468957ba49ccc38c4758ed6ecd561449a` 459 txs**; **B/USDT
`0xe4badb6cd5116cdd8c7afd09a1d0b8f41573da0c` 393 txs**; WHSK/B 358;
everything else ≤ 70 txs. Only WBTC/USDT and B/USDT are USDT-quoted legs
with any history; WHSK/B, B/A, WHSK/A, USDC.e/WHSK (15 txs) and the
stock-token pools (≤ 9 txs) have no USDT quote and no external reference,
so they cannot be replayed in USDT terms at all.

Fetched 2026-11-29 ~15:30 SAST, same method as the existing legs
(`swaps(first:1000, orderBy:timestamp asc)`, fields id/timestamp/tick/
amount0/amount1/amountUSD):
- WBTC/USDT: 448 swaps (459 txCount − 11 non-swap txs), 2026-04-21 →
  2026-11-29, 108 daily bars. Reference: CoinGecko bitcoin daily
  (`/coins/bitcoin/market_chart`, 366 points, 2025-11-30 → 2026-11-29),
  same 00:00 UTC proxy method, capped ±14 pts. Token0 WBTC is **8dp** —
  the replay hardcoded 18/6, so `MainnetPoolInput` gained `dec0`/`dec1`
  (defaults 18/6) and the CLI passes dec0 8 for WBTC.
- B/USDT: 387 swaps (393 − 6), 2026-02-01 → 2026-09-03 (pool dead after
  Sep 3), 104 daily bars. Token "B" (`0xcf9bec9f2769ecc09107c58fa5eb0199d989a606`)
  is unidentified: CoinGecko contract lookup returns "coin not found", no
  listing found; sibling pools B/A, WHSK/B, WHSK/A suggest A/B are
  synthetic test tokens. **No external reference price exists.**

Prototype replay (same fixed rules, /tmp prototype, then shipped code):
| Pool | swaps | bars | trades | W/L | WR | PF | net PnL | maxDD | signals | gate-blocked | R3 breach days |
|---|---|---|---|---|---|---|---|---|---|---|---|
| WBTC/USDT | 448 | 108 | 3 | 3/0 | 100% | ∞ (no losses) | +6.48 (+0.65%) | 0.08% | 12 | 3 | 22 (6 entries blocked) |
| B/USDT | 387 | 104 | 4 | 1/3 | 25% | 0.05 | −5.19 (−0.52%) | 0.58% | 40 | 36 | 0 (unevaluable all 104 days) |
| Micro combined | 835 | — | 7 | 4/3 | 57.1% | 1.24 | +1.29 (+0.06%) | 0.29% | 52 | 39 | — |

Judgement:
- **WBTC SHIPPED.** Real USDT pool, real external reference, ATR/ADX
  computable (108 bars), same fixed rules, 3/3 wins. Caveat, labelled in
  the test and here: all 3 trades are one cluster — 2026-09-23, momentum,
  entries $82,498 / $82,672 / $82,854 → exit $85,471 (+3.6/+3.39/+3.16%),
  filling all 3 concurrent slots the same day. It is one signal event, not
  three independent ones. It adds 3 trades, not 27.
- **B EXCLUDED, not hidden.** It fails the design's own reference gate:
  the 30-pt reference slot and the R3 guardrail both assume an external
  reference exists; for B none exists anywhere found, so the reference
  component is structurally 0 and R3 is unevaluable on every day. Its 4
  prototype trades went 1W/3L at PF 0.05. Including a reference-less,
  unidentified micro-token leg would be sample padding. Data saved at
  `data/mainnet/b-swaps.json` so the numbers are reproducible; not wired
  into the CLI. (Had B been included, the combined count would be 80, not
  76 — still 20 short of the bar.)

### (b) Exit / hold / sizing changes — TESTED, NO CHANGE SHIPPED
Max-hold sensitivity on the two main pools (prototype copy of the shipped
replay, only `MAINNET_MAX_HOLD_SEC` varied; full `node --backtest-mainnet`
method otherwise):
| Max hold | WHSK trades | WETH trades | Combined | Combined PnL | Combined maxDD |
|---|---|---|---|---|---|
| 3 days | 39 | 34 | 73 | +31.89 | 1.22% |
| 7 days (shipped) | 39 | 34 | 73 | +31.55 | 1.22% |
| 14 days | 39 | 34 | 73 | +31.55 | 1.22% |

Hold length is NOT the binding constraint: positions exit on stop/revert
before the cap almost always (the 3d variant changes one WETH exit by
+$0.34 and nothing else). Shortening the hold to manufacture slot
recycling would be tuning solely to hit 100, and the data shows it would
not even work. No hold, stop, or sizing change shipped. The 2× ATR stop
+ trend gate already matches the literature (§1.3).

### (c) Shorts — NO EXECUTABLE PATH (see §1.4)
Not implemented. No lending market and no perps exist on HSK Chain
(DeFiLlama, 29 Nov 2026); the Morpho/Base announcement is permissioned,
undated, and on Base.

### (d) Other levers considered, not pursued
- ADX hysteresis (25 entry / 20 exit): cited convention (§1.1), but
  entries are gate-limited (WHSK 1,636/1,956 signals gate-blocked), not
  mode-limited; a mode-flip refinement cannot plausibly add ~24 trades,
  and it would add stateful mode memory to a stateless replay. Not
  prototyped, not shipped; reasoning recorded here.
- Trailing / Chandelier exits (3× ATR below highest high): literature
  supports them for letting momentum winners run, but they lengthen holds
  and therefore reduce trade count — the binding leg is count, so this
  points the wrong way. Not shipped.
- Raising concurrent positions to 5: already tested and REJECTED in round 2
  (WHSK PF collapsed to 0.99). Not re-tested.
- Any threshold/cap change: barred by the stop rules; not attempted.

## 3. Final validation (this round)

`node dist/cli.js --backtest-mainnet` (shipped code, 3 pools):

| Pool | swaps | bars | trades | W/L | WR | PF | net PnL | maxDD |
|---|---|---|---|---|---|---|---|---|
| WHSK/USDT 0.3% | 27,057 | 281 | 39 | 21/18 | 53.8% | 1.04 | +0.63 (+0.06%) | 1.99% |
| WETH/USDT 0.3% | 12,956 | 197 | 34 | 16/18 | 47.1% | 2.88 | +30.92 (+3.09%) | 1.16% |
| WBTC/USDT 0.3% | 448 | 108 | 3 | 3/0 | 100% | ∞ (no losses) | +6.48 (+0.65%) | 0.08% |
| **COMBINED** | 40,461 | — | **76** | **40/36** | **52.6%** | **2.20** | **+38.03 (+1.27% on 3,000)** | **0.82%** |

Testnet variants re-run on the final code — see the parent report for the
table (unchanged by this round except the mainnet goldens; the WBTC leg
does not touch testnet code paths).

## 4. Verdict — THE BAR: NO (final honest miss)
- Wins leg: PASS (40 wins > 0 baseline wins; WR 52.6%).
- Drawdown leg: PASS (0.82% vs baseline 4.64%).
- Trade-count leg: FAIL — 76 trades vs 100 required; shortfall 24
  (was 27; the WBTC leg closed 3 of it, B would have closed 4 more and
  was excluded on principle).
The system is profitable on paper with low drawdown, but the count leg
does not close within the fixed rules, and no evidence-backed lever
remains: the gate is the binding constraint and it is a fixed safety
rule; the remaining mainnet pools have no USDT quote or no reference;
there is no short venue; hold length does not bind. This is the final
round; no further rounds are spun off.

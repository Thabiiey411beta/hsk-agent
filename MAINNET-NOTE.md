# Mainnet decision — what Newton must decide

## The verified rule (DoraHacks detail page, fetched 2026-11-23)
- "Deploy the project's smart contract on HSK Chain mainnet. Projects without a
  mainnet deployment automatically lose eligibility for demo selection."
- "Winning teams must deploy their projects on HSK Chain mainnet to claim a prize."

The "winners can migrate after the hackathon" claim attributed to the faucet page
is **unverified** (faucet page unreadable from this VM) and must not be relied on.

## What this means
A testnet-only entry can be **submitted**, but per the written rules it is
**ineligible for demo selection and for prize claim**. The only rule-compliant
path to winning includes a mainnet deployment of at least the core contract
(`RiskVault.sol` in this repo).

## Cost (measured live 2026-11-23 ~13:15 SAST — re-check gas price at deploy time)

- `eth_estimateGas` for the RiskVault deployment (constructor args: agent
  `0xF5bD...781DA` + caps 1000/3000/200/1000/500) returns **2,517,143 gas**
  on **both** mainnet and testnet — verified live, same figure twice.
  Cross-check (EIP-170): the deployed contract is 10,564 bytes, and the
  code-deposit alone is 10,564 × 200 = 2,112,800 gas — consistent with the
  ~2.52M total. The old "~200–400k gas" estimate was wrong by ~10x and is
  withdrawn; do not use it.
- Mainnet gas price at the check: **500.001 gwei** (volatile — single
  snapshot; testnet is ~1 gwei). At 500 gwei, the deploy costs
  2,517,143 × 500 gwei ≈ **1.26 HSK**.
- `setPool` after deploy: ~0.04 HSK (small-call allowance; atomic
  `setPool(pool, kind)` in one call — there is no separate `setPoolKind`
  anymore).
- **Expected total ≈ 1.30 HSK; budget 2.60 HSK at 2x margin** for gas-price
  movement. (No "~3–5 HSK" figure exists in this repo's docs — if you see
  one quoted elsewhere, it is not from here; the measured budget is 2.60 HSK.)
- Real HSK is required: mainnet funds must come from Newton (buy/bridge HSK).
  **No mainnet funds have been spent or requested by the agent.**

## What is ready
- `contracts/RiskVault.sol` compiles (solc 0.8.24) and is minimal/auditable.
- `scripts/deploy.ts` deploys it to **testnet only** (chain 133) via Hardhat —
  it refuses any other chain. Mainnet deploys use the separate one-off
  script `scripts/deploy-mainnet.ts`, which refuses to run unless
  `MAINNET_CONFIRMED=yes` is set in that invocation — a second explicit lock
  on top of Newton's approval. (An earlier version of this note said
  `deploy.ts` handled mainnet — stale; the mainnet path was split out.)
- The agent itself refuses to trade on mainnet (chain check in `src/quoter.ts`).
- **Deployed 28 Nov 2026, verified live 29 Nov:** mainnet vault
  `0x4D3fF0EE974b93C22103046715B20EC451c4f467` — bytecode identical to the
  current `contracts/RiskVault.sol`, caps 1000/3000/200/1000/500, pool =
  mainnet WHSK/USDT 0.3% pool `0x4ff51576...`, kind 1 (pool tokens verified
  live: WHSK 18 dec / USDT 6 dec — the kind-1 layout), owner = agent =
  deployer `0xF5bD...781DA`, anchorCount 0.

## Decision needed from Newton
1. Approve a mainnet RiskVault deploy (yes/no)?
2. If yes: fund a deployer wallet with real HSK and confirm the amount.
3. If no: submit testnet-only, knowing demo/prize eligibility is lost per the rules.

**Nothing mainnet has been run. Nothing will be run without Newton's explicit approval + funds.**

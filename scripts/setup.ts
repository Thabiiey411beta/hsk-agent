// Manual setup helpers — NOT part of the agent's poll loop.
// These are one-off, operator-invoked steps (fund a fresh testnet wallet,
// wrap HSK, approve the router, raise a pool's observation cardinality,
// register a NEW EAS schema). The agent itself never calls them: it never
// auto-approves, never wraps, and never registers schemas. Testnet only
// (chain 133) — every function chain-checks its wallet/provider first.
// Run individual functions from tsx; there is no CLI here on purpose —
// each step is deliberate and deserves its own invocation.
import { Contract, type JsonRpcProvider, type Wallet } from 'ethers';
import { ADDR, EAS, TEST_TOKENS } from '../src/config.js';
import { assertWalletTestnet, ERC20_ABI, type TxResult } from '../src/execution.js';
import { getCardinality, POOL_ABI } from '../src/observe.js';
import { assertTestnet } from '../src/quoter.js';
import { SCHEMA_REGISTRY_ABI, schemaUidFor } from '../src/attest.js';

export const WHSK_ABI = ['function deposit() payable'] as const;
export const FAUCET_ABI = ['function faucet()'] as const;

/** Minimal sent-tx surface (what wrap/approve/faucet need from a contract). */
export interface SentTxLike {
  hash: string;
  wait(): Promise<{ status: number | null } | null>;
}

/** Optional seams for tests: inject contract factories instead of building
 *  live ethers Contracts. Production passes nothing (live path). */
export interface ContractDeps {
  whskContract?: (wallet: Wallet) => { deposit(opts: { value: bigint }): Promise<SentTxLike> };
  erc20Contract?: (token: string, wallet: Wallet) => { approve(spender: string, amount: bigint): Promise<SentTxLike> };
  faucetContract?: (token: string, wallet: Wallet) => { faucet(): Promise<SentTxLike> };
}

/** Wrap native HSK -> WHSK via WHSK.deposit() (WETH9-style), value = amount. */
export async function wrapHsk(
  wallet: Wallet,
  amountWei: bigint,
  deps: ContractDeps = {},
): Promise<TxResult> {
  await assertWalletTestnet(wallet);
  if (amountWei <= 0n) throw new Error('wrapHsk: amount must be > 0');
  const whsk = deps.whskContract
    ? deps.whskContract(wallet)
    : (new Contract(ADDR.whsk, WHSK_ABI, wallet) as unknown as {
        deposit(opts: { value: bigint }): Promise<SentTxLike>;
      });
  const tx = await whsk.deposit({ value: amountWei });
  const receipt = await tx.wait();
  if (receipt?.status !== 1) throw new Error(`wrapHsk tx reverted: ${tx.hash}`);
  return { txHash: tx.hash as string };
}

/** Plain ERC20 approve(spender, amount). No permit — test tokens have none. */
export async function approveToken(
  wallet: Wallet,
  token: string,
  spender: string,
  amount: bigint,
  deps: ContractDeps = {},
): Promise<TxResult> {
  await assertWalletTestnet(wallet);
  if (amount <= 0n) throw new Error('approveToken: amount must be > 0');
  const erc20 = deps.erc20Contract
    ? deps.erc20Contract(token, wallet)
    : (new Contract(token, ERC20_ABI, wallet) as unknown as {
        approve(spender: string, amount: bigint): Promise<SentTxLike>;
      });
  const tx = await erc20.approve(spender, amount);
  const receipt = await tx.wait();
  if (receipt?.status !== 1) throw new Error(`approveToken tx reverted: ${tx.hash}`);
  return { txHash: tx.hash as string };
}

export type FaucetToken = 'tUSDT' | 'tWHSK';

/** Claim from Flow's public test-token faucets (testnet only, chain-checked).
 *  tUSDT: 1,000/call, 1h cooldown. tWHSK: 10,000/call. The faucet() call
 *  itself reverts while on cooldown — that revert is surfaced, not hidden. */
export async function getFaucetTokens(
  wallet: Wallet,
  which: FaucetToken | 'both',
  deps: ContractDeps = {},
): Promise<{ token: FaucetToken; txHash: string }[]> {
  await assertWalletTestnet(wallet);
  const wanted: FaucetToken[] = which === 'both' ? ['tUSDT', 'tWHSK'] : [which];
  const out: { token: FaucetToken; txHash: string }[] = [];
  for (const token of wanted) {
    const address = token === 'tUSDT' ? TEST_TOKENS.tUsdt : TEST_TOKENS.tWhsk;
    const faucet = deps.faucetContract
      ? deps.faucetContract(address, wallet)
      : (new Contract(address, FAUCET_ABI, wallet) as unknown as {
          faucet(): Promise<SentTxLike>;
        });
    const tx = await faucet.faucet();
    const receipt = await tx.wait();
    if (receipt?.status !== 1) throw new Error(`faucet(${token}) tx reverted: ${tx.hash}`);
    out.push({ token, txHash: tx.hash as string });
  }
  return out;
}

/** Permissionless setup step: raise a pool's observation cardinality so
 *  longer TWAP windows stop reverting OLD. Anyone may call this (Uniswap V3
 *  pools expose it without access control); it only writes the pool's own
 *  observation bookkeeping. Chain-checked to testnet 133; refuses mainnet.
 *  Returns the tx hash plus before/after cardinality. */
export async function increaseCardinality(
  provider: JsonRpcProvider,
  wallet: Wallet,
  poolAddress: string,
  target: number,
): Promise<{ txHash: string; before: number | null; after: number | null }> {
  await assertTestnet(provider);
  if (!Number.isInteger(target) || target < 1 || target > 65535) {
    throw new Error(`invalid cardinality target ${target}`);
  }
  const before = await getCardinality(provider, poolAddress);
  const pool = new Contract(poolAddress, POOL_ABI, wallet);
  const tx = await pool.increaseObservationCardinalityNext(target);
  const receipt = await tx.wait();
  if (receipt?.status !== 1) throw new Error(`increaseCardinality tx reverted: ${tx.hash}`);
  const after = await getCardinality(provider, poolAddress);
  return { txHash: tx.hash as string, before: before?.cardinality ?? null, after: after?.cardinalityNext ?? null };
}

/** Register a NEW schema on the testnet SchemaRegistry (explicit step only).
 *  Returns the schema UID, verified by reading it back from the registry.
 *  Do NOT call with Flow's schema string — it is already registered. */
export async function registerSchema(
  wallet: Wallet,
  schema: string,
  resolver: string,
  revocable: boolean,
): Promise<{ txHash: string; schemaUid: string }> {
  await assertWalletTestnet(wallet);
  const registry = new Contract(EAS.schemaRegistry, SCHEMA_REGISTRY_ABI, wallet);
  const tx = await registry.register(schema, resolver, revocable);
  const receipt = await tx.wait();
  if (receipt?.status !== 1) throw new Error(`registerSchema tx reverted: ${tx.hash}`);
  const uid = schemaUidFor(schema, resolver, revocable);
  const back = await registry.getSchema(uid);
  if (back.schema !== schema) {
    throw new Error(`registerSchema: UID ${uid} did not read back the registered schema`);
  }
  return { txHash: tx.hash as string, schemaUid: uid };
}

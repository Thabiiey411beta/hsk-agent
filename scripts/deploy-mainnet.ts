// RiskVault MAINNET deploy — HSK Chain, chain 177. ONE-OFF, deliberate only.
//
// Approval record (this run only, do NOT reuse as standing permission):
// - 2026-11-23 12:59 SAST Newton: "Work on it until you are satisfied with
//   the results then push to github and submit to DORAhacks on mainnet"
//   (mainnet deploy + DoraHacks submission authorised; live mainnet trading
//   with real funds NOT authorised).
// - 2026-11-28 13:46 SAST Newton, after funding 12.23 HSK to the deployer
//   and being told the deploy needs ~1.30 HSK (budget 2.60 HSK): "Yes"
//   to deploying RiskVault v3 on mainnet now.
//
// This script is NOT a standing mainnet path: it refuses to run unless
// MAINNET_CONFIRMED=yes is set in the environment of THIS invocation only.
// It never writes that value anywhere, and hardhat.config.ts still has no
// hskMainnet network. The agent itself still refuses mainnet trading
// (src/quoter.ts assertTestnet) — deploying the policy vault is not trading.
//
// What it does, in order:
//   1. Preflight: chain 177, deployer 0xF5bD...781DA, balance >= 2.60 HSK,
//      gas price <= 1000 gwei, estimated deploy cost <= 2.60 HSK.
//   2. Deploys RiskVault(agent=deployer, caps 1000/3000/200/1000/500).
//   3. setPool(mainnet WHSK/USDT 0.3% pool, kind 1) in ONE atomic call.
//      Kind 1 = token0 WHSK 18 dec / token1 USDT 6 dec — same layout as the
//      testnet t-pool, verified live 2026-11-23. Kind 0 would misprice the
//      on-chain stop and silently break exitIfBreached().
//   4. Verifies on-chain: code present, pool/kind read back, caps read back,
//      owner == agent == deployer. Any mismatch throws.
// Usage (from ~/workspace/hsk-agent, .env sourced for PRIVATE_KEY only):
//   MAINNET_CONFIRMED=yes npx tsx scripts/deploy-mainnet.ts
import { Contract, ContractFactory, JsonRpcProvider, Wallet, formatEther, parseEther } from 'ethers';
import { readFileSync } from 'node:fs';
import { loadEnv } from '../src/config.js';

const MAINNET_RPC = 'https://mainnet.hsk.xyz';
const MAINNET_CHAIN_ID = 177n;
const EXPECTED_DEPLOYER = '0xF5bDFE902718Bd75d2d6A6070dcdC6FBF9D781DA';
const MAINNET_POOL = '0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC';
const MAINNET_POOL_KIND = 1;
const MIN_BALANCE_HSK = parseEther('2.6');
const MAX_GAS_PRICE_GWEI = 1000n;
const MAX_COST_HSK = parseEther('2.6');

async function main() {
  if (process.env.MAINNET_CONFIRMED !== 'yes') {
    throw new Error(
      'DEPLOY REFUSED: MAINNET_CONFIRMED=yes is required in this invocation only. ' +
        'Mainnet deploy needs Newton\'s explicit approval for this run — it is never on by default.',
    );
  }
  const { privateKey } = loadEnv();
  if (!privateKey) throw new Error('DEPLOY REFUSED: no PRIVATE_KEY in .env');
  const provider = new JsonRpcProvider(MAINNET_RPC);
  const network = await provider.getNetwork();
  if (network.chainId !== MAINNET_CHAIN_ID) {
    throw new Error(`DEPLOY REFUSED: chain ${network.chainId}, expected 177 (HSK mainnet)`);
  }
  const wallet = new Wallet(privateKey, provider);
  if (wallet.address.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) {
    throw new Error(`DEPLOY REFUSED: deployer ${wallet.address}, expected ${EXPECTED_DEPLOYER}`);
  }
  const balance = await provider.getBalance(wallet.address);
  console.log(`Deployer: ${wallet.address}  chain: 177  balance: ${formatEther(balance)} HSK`);
  if (balance < MIN_BALANCE_HSK) {
    throw new Error(`DEPLOY REFUSED: balance ${formatEther(balance)} HSK < 2.60 HSK budget`);
  }
  const feeData = await provider.getFeeData();
  const gasPrice = feeData.gasPrice ?? feeData.maxFeePerGas;
  if (!gasPrice) throw new Error('DEPLOY REFUSED: could not read gas price');
  console.log(`Gas price: ${gasPrice / 1_000_000_000n} gwei`);
  if (gasPrice > MAX_GAS_PRICE_GWEI * 1_000_000_000n) {
    throw new Error(`DEPLOY REFUSED: gas price above ${MAX_GAS_PRICE_GWEI} gwei cap`);
  }

  const artifact = JSON.parse(
    readFileSync(new URL('../artifacts/contracts/RiskVault.sol/RiskVault.json', import.meta.url), 'utf8'),
  );
  // Staleness tripwire: this script runs under tsx, NOT hardhat, so nothing
  // recompiles RiskVault.sol first. If the source was edited after the
  // artifact was built, the deploy would ship STALE bytecode with no
  // warning — refuse instead, and run `npx hardhat compile` first.
  const { statSync } = await import('node:fs');
  const artifactPath = new URL('../artifacts/contracts/RiskVault.sol/RiskVault.json', import.meta.url);
  const sourcePath = new URL('../contracts/RiskVault.sol', import.meta.url);
  if (statSync(sourcePath).mtimeMs > statSync(artifactPath).mtimeMs) {
    throw new Error(
      'DEPLOY REFUSED: contracts/RiskVault.sol is newer than the compiled artifact — run `npx hardhat compile` first so the deploy ships the current source, not stale bytecode',
    );
  }
  if (artifact.sourceName !== 'contracts/RiskVault.sol') {
    throw new Error(`DEPLOY REFUSED: artifact sourceName is ${artifact.sourceName}, expected contracts/RiskVault.sol`);
  }
  const factory = new ContractFactory(artifact.abi, artifact.bytecode, wallet);
  const deployTx = await factory.getDeployTransaction(
    wallet.address, // agent
    1000, // per-trade cap 10%
    3000, // daily cap 30%
    200, // stop-loss 2%
    1000, // max drawdown 10%
    500, // daily loss limit 5%
  );
  const gasEstimate = await provider.estimateGas({ ...deployTx, from: wallet.address });
  const estCost = gasEstimate * gasPrice;
  console.log(`Deploy gas estimate: ${gasEstimate}  estimated cost: ${formatEther(estCost)} HSK`);
  if (estCost > MAX_COST_HSK) {
    throw new Error(`DEPLOY REFUSED: estimated cost ${formatEther(estCost)} HSK > 2.60 HSK budget`);
  }

  console.log('Sending RiskVault deploy transaction...');
  const deployed = await factory.deploy(
    wallet.address, 1000, 3000, 200, 1000, 500,
    { gasLimit: (gasEstimate * 120n) / 100n },
  );
  const deployReceipt = await deployed.deploymentTransaction()?.wait();
  if (deployReceipt?.status !== 1) {
    throw new Error(`DEPLOY FAILED: deploy tx reverted: ${deployed.deploymentTransaction()?.hash}`);
  }
  // ContractFactory.deploy() returns an untyped BaseContract — cast to the
  // vault's real surface so every call below (setPool, pool, caps, ...) is
  // typechecked instead of silently `any`/erroring under strict tsc.
  // (Audit 2026-11-29: scripts/ were never in tsconfig, so the old code
  // carried these type errors unnoticed.) A standalone interface (not
  // `extends Contract`) avoids Contract's method index signature.
  interface RiskVaultContract {
    getAddress(): Promise<string>;
    interface: Contract['interface'];
    setPool(pool: string, kind: number): Promise<{ hash: string; wait(): Promise<{ status: number | null; gasUsed: bigint; gasPrice: bigint | null } | null> }>;
    pool(): Promise<string>;
    poolKind(): Promise<bigint>;
    owner(): Promise<string>;
    agent(): Promise<string>;
    caps(): Promise<[bigint, bigint, bigint, bigint, bigint, boolean]>;
  }
  const vault = deployed as unknown as RiskVaultContract;
  const vaultAddress = await vault.getAddress();
  const deployCost = deployReceipt.gasUsed * (deployReceipt.gasPrice ?? gasPrice);
  console.log(`RiskVault deployed at ${vaultAddress}`);
  console.log(`Deploy tx ${deployReceipt.hash}  gas used ${deployReceipt.gasUsed}  cost ${formatEther(deployCost)} HSK`);
  const code = await provider.getCode(vaultAddress);
  if (code === '0x') throw new Error('DEPLOY FAILED: no code at vault address');

  // setPool preflight: the contract accepts ANY address as the pool (no
  // validation on-chain), so a typo'd MAINNET_POOL would deploy a vault
  // whose stop watches a dead address. Verify before sending: the pool has
  // code, slot0() reads, and its tokens are WHSK 18 dec / USDT 6 dec —
  // the kind-1 layout. This is the same layout check the agent applies
  // (poolKind + pool address) on testnet.
  console.log(`Preflight: verifying mainnet pool ${MAINNET_POOL} is a kind-1 (WHSK 18 / USDT 6) pool...`);
  const poolCode = await provider.getCode(MAINNET_POOL);
  if (poolCode === '0x') throw new Error(`DEPLOY FAILED: no code at mainnet pool ${MAINNET_POOL}`);
  const poolAbi = [
    'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
    'function token0() view returns (address)',
    'function token1() view returns (address)',
  ] as const;
  const erc20Abi = ['function decimals() view returns (uint8)', 'function symbol() view returns (string)'] as const;
  const pool = new Contract(MAINNET_POOL, poolAbi, provider);
  const [pToken0, pToken1] = await Promise.all([pool.token0(), pool.token1()]);
  const [dec0, sym0] = await Promise.all([
    new Contract(pToken0, erc20Abi, provider).decimals(),
    new Contract(pToken0, erc20Abi, provider).symbol(),
  ]);
  const [dec1, sym1] = await Promise.all([
    new Contract(pToken1, erc20Abi, provider).decimals(),
    new Contract(pToken1, erc20Abi, provider).symbol(),
  ]);
  const slot0 = await pool.slot0();
  console.log(`Pool tokens: ${sym0} (${Number(dec0)} dec) / ${sym1} (${Number(dec1)} dec), tick ${Number(slot0[1])}`);
  if (Number(dec0) !== 18 || Number(dec1) !== 6 || !/WHSK/i.test(sym0) || !/USDT/i.test(sym1)) {
    throw new Error(
      `DEPLOY FAILED: mainnet pool tokens are ${sym0}/${sym1} (${dec0}/${dec1} dec), not WHSK 18 / USDT 6 — kind 1 would misprice the stop`,
    );
  }

  // setPool cost is part of the 2.60 HSK budget (deploy ~1.26 + setPool
  // ~0.04 expected): estimate it BEFORE sending, and require the total
  // estimate to fit the budget. The old script estimated the deploy only
  // and never checked the setPool cost or the ACTUAL total spent.
  const setPoolData = vault.interface.encodeFunctionData('setPool', [MAINNET_POOL, MAINNET_POOL_KIND]);
  const setPoolGas = await provider.estimateGas({ from: wallet.address, to: vaultAddress, data: setPoolData });
  const setPoolEstCost = setPoolGas * gasPrice;
  console.log(`setPool gas estimate: ${setPoolGas}  estimated cost: ${formatEther(setPoolEstCost)} HSK`);
  if (estCost + setPoolEstCost > MAX_COST_HSK) {
    throw new Error(
      `DEPLOY REFUSED: estimated total ${formatEther(estCost + setPoolEstCost)} HSK (deploy ${formatEther(estCost)} + setPool ${formatEther(setPoolEstCost)}) > 2.60 HSK budget`,
    );
  }

  console.log(`Setting pool ${MAINNET_POOL} kind ${MAINNET_POOL_KIND}...`);
  const setTx = await vault.setPool(MAINNET_POOL, MAINNET_POOL_KIND);
  const setReceipt = await setTx.wait();
  if (setReceipt?.status !== 1) throw new Error(`DEPLOY FAILED: setPool tx reverted: ${setTx.hash}`);
  console.log(`setPool tx ${setTx.hash}  gas used ${setReceipt.gasUsed}`);
  const setPoolCost = setReceipt.gasUsed * (setReceipt.gasPrice ?? gasPrice);
  const totalCost = deployCost + setPoolCost;
  console.log(`TOTAL SPENT: ${formatEther(totalCost)} HSK (deploy ${formatEther(deployCost)} + setPool ${formatEther(setPoolCost)})`);
  if (totalCost > MAX_COST_HSK) {
    throw new Error(
      `DEPLOY OVER BUDGET: total spent ${formatEther(totalCost)} HSK > 2.60 HSK budget — the vault IS deployed, do not re-deploy; record the overrun and investigate gas before any further mainnet tx`,
    );
  }

  // Verify on-chain read-back.
  const onChainPool: string = await vault.pool();
  const onChainKind: bigint = await vault.poolKind();
  const owner: string = await vault.owner();
  const agent: string = await vault.agent();
  const caps: [bigint, bigint, bigint, bigint, bigint, boolean] = await vault.caps();
  if (onChainPool.toLowerCase() !== MAINNET_POOL.toLowerCase() || Number(onChainKind) !== MAINNET_POOL_KIND) {
    throw new Error(`DEPLOY FAILED: pool/kind did not read back (pool ${onChainPool}, kind ${onChainKind})`);
  }
  const expectedCaps = [1000n, 3000n, 200n, 1000n, 500n];
  for (let i = 0; i < 5; i++) {
    if (caps[i] !== expectedCaps[i]) throw new Error(`DEPLOY FAILED: cap ${i} read back ${caps[i]}, expected ${expectedCaps[i]}`);
  }
  if (owner.toLowerCase() !== wallet.address.toLowerCase() || agent.toLowerCase() !== wallet.address.toLowerCase()) {
    throw new Error(`DEPLOY FAILED: owner/agent mismatch (owner ${owner}, agent ${agent})`);
  }
  console.log(`VERIFIED: pool ${onChainPool} kind ${onChainKind}, caps 1000/3000/200/1000/500, owner=agent=deployer, halted=${caps[5]}`);
  console.log(`MAINNET VAULT: ${vaultAddress}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

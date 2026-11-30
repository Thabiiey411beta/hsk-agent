// Verify a freshly deployed testnet RiskVault on HSK testnet (chain 133).
// Read-only checks + the minimum testnet txs to prove the on-chain stop and
// the setAgent zero-address guard. TESTNET ONLY — refuses any other chain.
// Usage (from ~/workspace/hsk-agent, .env sourced):
//   VAULT=0x... npx tsx scripts/verify-testnet-vault.ts
import { Contract, JsonRpcProvider, Wallet, formatEther, keccak256, toUtf8Bytes } from 'ethers';
import { readFileSync } from 'node:fs';
import { loadEnv } from '../src/config.js';

const TESTNET_RPC = 'https://testnet.hsk.xyz';
const TESTNET_CHAIN_ID = 133n;
const EXPECTED_DEPLOYER = '0xF5bDFE902718Bd75d2d6A6070dcdC6FBF9D781DA';
const T_POOL = '0x840fa6e439F52cEa60dABec8BBB820DE80dDb542';

const VAULT_ABI = [
  'function caps() view returns (uint256,uint256,uint256,uint256,uint256,bool)',
  'function pool() view returns (address)',
  'function poolKind() view returns (uint8)',
  'function owner() view returns (address)',
  'function agent() view returns (address)',
  'function anchorCount() view returns (uint256)',
  'function positions(bytes32) view returns (uint256 entryPrice, uint256 stopPrice, bool exitTriggered, bool exists)',
  'function registerPosition(bytes32 id, uint256 entryPrice, uint256 stopPrice) external',
  'function exitIfBreached(bytes32 positionId) external',
  'function setAgent(address _agent) external',
] as const;

const POOL_ABI = [
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
] as const;

// 1.0001^n scaled by 1e18 (mirrors the contract's _pow10001).
function pow10001(n: bigint): bigint {
  let result = 10n ** 18n;
  let base = 10001n * 10n ** 14n;
  let m = n;
  while (m > 0n) {
    if (m & 1n) result = (result * base) / 10n ** 18n;
    base = (base * base) / 10n ** 18n;
    m >>= 1n;
  }
  return result;
}

// Kind-1 price: USDT per WHSK scaled 1e18, from a pool tick.
function priceFromTickKind1(tick: number): bigint {
  if (tick >= 0) return 10n ** 12n * pow10001(BigInt(tick));
  return 10n ** 48n / pow10001(BigInt(-tick));
}

async function main() {
  const vaultAddress = process.env.VAULT;
  if (!/^0x[0-9a-fA-F]{40}$/.test(vaultAddress ?? '')) {
    throw new Error('VAULT env var required: VAULT=0x... npx tsx scripts/verify-testnet-vault.ts');
  }
  const { privateKey } = loadEnv();
  if (!privateKey) throw new Error('no PRIVATE_KEY in .env');
  const provider = new JsonRpcProvider(TESTNET_RPC);
  const network = await provider.getNetwork();
  if (network.chainId !== TESTNET_CHAIN_ID) throw new Error(`chain ${network.chainId}, expected 133`);
  const wallet = new Wallet(privateKey, provider);
  if (wallet.address.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) {
    throw new Error(`deployer ${wallet.address}, expected ${EXPECTED_DEPLOYER}`);
  }
  const vault = new Contract(vaultAddress, VAULT_ABI, wallet);

  // 1. Bytecode matches the compiled artifact (source == deployed).
  const artifact = JSON.parse(
    readFileSync(new URL('../artifacts/contracts/RiskVault.sol/RiskVault.json', import.meta.url), 'utf8'),
  );
  const onChainCode = await provider.getCode(vaultAddress);
  const codeHash = keccak256(onChainCode);
  const artifactHash = keccak256(artifact.deployedBytecode);
  console.log(`code bytes on-chain: ${(onChainCode.length - 2) / 2} (artifact deployed: ${(artifact.deployedBytecode.length - 2) / 2})`);
  console.log(`code keccak match: ${codeHash === artifactHash} (${codeHash.slice(0, 18)}…)`);
  if (codeHash !== artifactHash) throw new Error('DEPLOYED BYTECODE != COMPILED ARTIFACT — drift!');

  // 2. Caps / pool / kind / owner / agent read-back.
  const caps = await vault.caps();
  const pool = await vault.pool();
  const kind = await vault.poolKind();
  const owner = await vault.owner();
  const agent = await vault.agent();
  const anchorCount = await vault.anchorCount();
  console.log(`caps: ${caps[0]}/${caps[1]}/${caps[2]}/${caps[3]}/${caps[4]} halted=${caps[5]}`);
  console.log(`pool: ${pool} kind=${kind} owner=${owner} agent=${agent} anchors=${anchorCount}`);
  const expectedCaps = [1000n, 3000n, 200n, 1000n, 500n];
  for (let i = 0; i < 5; i++) {
    if (caps[i] !== expectedCaps[i]) throw new Error(`cap ${i} read back ${caps[i]}, expected ${expectedCaps[i]}`);
  }
  if (pool.toLowerCase() !== T_POOL.toLowerCase() || Number(kind) !== 1) throw new Error('pool/kind mismatch');
  if (owner.toLowerCase() !== wallet.address.toLowerCase() || agent.toLowerCase() !== wallet.address.toLowerCase()) {
    throw new Error('owner/agent mismatch');
  }
  if (caps[5] !== false) throw new Error('vault halted on deploy');

  // 3. Current t-pool price (kind-1 math) for the stop tests.
  const tpool = new Contract(T_POOL, POOL_ABI, provider);
  const slot0 = await tpool.slot0();
  const tick = Number(slot0[1]);
  const spot = priceFromTickKind1(tick);
  console.log(`t-pool tick ${tick} -> spot ${spot} (1e18 units, ~${Number(spot) / 1e18} USDT/WHSK)`);
  const pct = (bps: bigint) => (spot * bps) / 10000n;

  // 4a. Stop ABOVE price must trigger: entry +15%, stop +10% (both above spot).
  const idA = keccak256(toUtf8Bytes('verify-stop-above-20261130'));
  const entryA = pct(11500n);
  const stopA = pct(11000n);
  const regA = await vault.registerPosition(idA, entryA, stopA);
  const regAReceipt = await regA.wait();
  if (regAReceipt?.status !== 1) throw new Error(`register A reverted: ${regA.hash}`);
  console.log(`register A (stop above price) tx ${regA.hash}`);
  const exitA = await vault.exitIfBreached(idA);
  const exitAReceipt = await exitA.wait();
  if (exitAReceipt?.status !== 1) throw new Error(`exit A reverted: ${exitA.hash}`);
  const posA = await vault.positions(idA);
  console.log(`exitIfBreached A tx ${exitA.hash} exitTriggered=${posA[2]}`);
  if (!posA[2]) throw new Error('stop-above-price did NOT trigger');

  // 4b. Stop BELOW price must NOT trigger (static call only — no tx sent).
  const idB = keccak256(toUtf8Bytes('verify-stop-below-20261130'));
  const entryB = spot;
  const stopB = pct(9000n);
  const regB = await vault.registerPosition(idB, entryB, stopB);
  const regBReceipt = await regB.wait();
  if (regBReceipt?.status !== 1) throw new Error(`register B reverted: ${regB.hash}`);
  console.log(`register B (stop below price) tx ${regB.hash}`);
  try {
    await vault.exitIfBreached.staticCall(idB);
    throw new Error('stop-below-price TRIGGERED — expected revert');
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/TRIGGERED — expected revert/.test(msg)) throw e;
    console.log(`exitIfBreached B correctly reverted (static call): ${msg.slice(0, 120)}`);
  }
  const posB = await vault.positions(idB);
  if (posB[2]) throw new Error('position B exitTriggered unexpectedly true');

  // 5. setAgent(0) must revert (new zero-address guard); setAgent(deployer) must work.
  try {
    await vault.setAgent.staticCall('0x0000000000000000000000000000000000000000');
    throw new Error('setAgent(0) did NOT revert — guard missing on-chain!');
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/did NOT revert/.test(msg)) throw e;
    console.log(`setAgent(0) correctly reverted (static call): ${msg.slice(0, 120)}`);
  }
  const setAgentTx = await vault.setAgent(wallet.address);
  const setAgentReceipt = await setAgentTx.wait();
  if (setAgentReceipt?.status !== 1) throw new Error(`setAgent(deployer) reverted: ${setAgentTx.hash}`);
  const agentAfter = await vault.agent();
  console.log(`setAgent(deployer) tx ${setAgentTx.hash} agent=${agentAfter}`);
  if (agentAfter.toLowerCase() !== wallet.address.toLowerCase()) throw new Error('agent changed unexpectedly');

  const balance = await provider.getBalance(wallet.address);
  console.log(`deployer balance now: ${formatEther(balance)} tHSK`);
  console.log(`VERIFIED: ${vaultAddress} matches current source, caps/pool/kind/owner/agent correct, stop-above triggers, stop-below does not, setAgent(0) reverts.`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

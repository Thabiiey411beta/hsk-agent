// RiskVault deploy script (Hardhat) — TESTNET ONLY (chain 133).
//   npx hardhat run scripts/deploy.ts --network hskTestnet
// Mainnet deploy support was REMOVED in the 2026-11-23 SOUL-audit fix:
// the old script's only mainnet "lock" was the MAINNET_CONFIRMED=yes env
// var, which is not a second approval. There is no mainnet path in this
// file anymore — it refuses any chain other than 133. A mainnet deploy, if
// ever decided, needs a new script with a real second approval, not this one.
// Testnet deploy is allowed only with testnet HSK obtained legitimately (faucet).
import { network } from 'hardhat';

async function main() {
  const { ethers } = await network.connect();
  const [deployer] = await ethers.getSigners();
  const chainId = (await ethers.provider.getNetwork()).chainId;
  console.log(`Deployer: ${deployer.address}  chain: ${chainId}`);
  if (chainId !== 133n) {
    throw new Error(
      `DEPLOY REFUSED: this script deploys to HSK testnet (chain 133) only, not chain ${chainId}. Mainnet deploy support was removed — see the header comment.`,
    );
  }
  const agent = process.env.AGENT_ADDRESS ?? deployer.address;
  const Vault = await ethers.getContractFactory('RiskVault');
  const vault = await Vault.deploy(
    agent,
    1000, // per-trade cap 10% (contract ceiling: 1000)
    3000, // daily cap 30%
    200, // stop-loss 2%
    1000, // max drawdown 10% (contract ceiling: 5000)
    500, // daily loss limit 5% (contract ceiling: 2000)
  );
  await vault.waitForDeployment();
  const vaultAddress = await vault.getAddress();
  console.log(`RiskVault deployed at ${vaultAddress} (agent=${agent})`);
  // Point the vault at the fairly-priced tWHSK/tUSDT pool, atomically with
  // its kind (one setPool(pool, kind) call — a mismatched kind makes
  // exitIfBreached compute a nonsense price and the on-chain stop silently
  // never fire). kind 1 = tWHSK/tUSDT (token0 tWHSK 18 dec, token1 tUSDT
  // 6 dec); kind 0 = demo USDT/WHSK (18/18).
  const pool = process.env.VAULT_POOL ?? '0x840fa6e439F52cEa60dABec8BBB820DE80dDb542';
  const kind = Number(process.env.VAULT_POOL_KIND ?? 1);
  if (!/^0x[0-9a-fA-F]{40}$/.test(pool)) {
    throw new Error(`DEPLOY REFUSED: VAULT_POOL ${pool} is not a valid address`);
  }
  if (kind !== 0 && kind !== 1) {
    throw new Error(`DEPLOY REFUSED: VAULT_POOL_KIND ${kind} is not 0 or 1`);
  }
  // Known-pool/kind consistency: a mismatched kind makes exitIfBreached()
  // compute a nonsense price and the on-chain stop silently never fire.
  // The agent blocks trading on a kind mismatch, but the deployed vault
  // would still be wrong — refuse the deploy instead of shipping it.
  const KNOWN_POOL_KIND: Record<string, number> = {
    '0x840fa6e439f52cea60dabec8bbb820de80ddb542': 1, // tWHSK/tUSDT (18/6)
    '0xff2b7e501c870980bf5641b4a70d0f9fb0f6f6ab': 0, // USDT/WHSK 0.05% (18/18)
    '0xc076fb478b77633736738579c7f48d2539604a50': 0, // USDT/WHSK 0.3% (18/18)
  };
  const expectedKind = KNOWN_POOL_KIND[pool.toLowerCase()];
  if (expectedKind !== undefined && expectedKind !== kind) {
    throw new Error(
      `DEPLOY REFUSED: pool ${pool} is a known pool requiring kind ${expectedKind}, not ${kind} — a mismatched kind silently breaks the on-chain stop`,
    );
  }
  if (expectedKind === undefined) {
    console.log(`WARNING: pool ${pool} is not a known pool — kind ${kind} is operator-attested, not verified. Double-check the token order/decimals before proceeding.`);
  }
  const tx = await vault.setPool(pool, kind);
  await tx.wait();
  console.log(`RiskVault pool set to ${pool} kind ${kind} (tx ${tx.hash})`);
  // Verify on-chain: the deploy fails unless pool/kind are actually set.
  const onChainPool = await vault.pool();
  const onChainKind = await vault.poolKind();
  if (onChainPool.toLowerCase() !== pool.toLowerCase() || Number(onChainKind) !== kind) {
    throw new Error(
      `DEPLOY FAILED: pool/kind did not read back (pool ${onChainPool}, kind ${onChainKind}) — refusing to report success`,
    );
  }
  console.log('NOTE: v1 vault 0x4D3fF0EE974b93C22103046715B20EC451c4f467 and v2 vault 0x9bF92125ba39c9a23D373aeFb408d7aF1C14A193 stay deployed; this vault supersedes them.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

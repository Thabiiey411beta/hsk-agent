// Register Flow's trade schema on HSK mainnet (chain 177) — ONE-OFF.
//
// Approval record: parent task 2026-11-30 (HSK polish work before the
// 3 Dec deadline): "Register a fresh EAS schema on HSK mainnet (chain
// 177) via the EAS predeploy. This is the ONLY mainnet transaction you
// may make, gas only, from the already-funded deployer wallet."
// Gas only — no funds moved, no trades, no attestations.
//
// What it does:
//   1. Preflight: chain 177, deployer 0xF5bD...781DA, balance >= 0.50 HSK,
//      gas price <= 1000 gwei, SchemaRegistry code present.
//   2. Computes the expected UID = keccak256(abi.encodePacked(schema,
//      resolver 0x0, revocable false)) — identical inputs to Flow's
//      testnet registration, so the UID equals Flow's testnet UID.
//   3. If the schema is ALREADY registered on mainnet, exits without a tx.
//   4. Otherwise sends SchemaRegistry.register(schema, 0x0, false) and
//      verifies the read-back via getSchema() (resolver 0x0,
//      revocable false, schema string exact).
// NOTE: the register() call lives on the SchemaRegistry predeploy
// 0x4200000000000000000000000000000000000020 (the EAS attestation
// contract itself is 0x4200000000000000000000000000000000000021).
// Usage (from ~/workspace/hsk-agent, .env sourced for PRIVATE_KEY only):
//   MAINNET_CONFIRMED=yes npx tsx scripts/register-eas-schema-mainnet.ts
import { Contract, JsonRpcProvider, Wallet, formatEther, parseEther } from 'ethers';
import { EAS, loadEnv } from '../src/config.js';
import { schemaUidFor, SCHEMA_REGISTRY_ABI } from '../src/attest.js';

const MAINNET_RPC = 'https://mainnet.hsk.xyz';
const MAINNET_CHAIN_ID = 177n;
const EXPECTED_DEPLOYER = '0xF5bDFE902718Bd75d2d6A6070dcdC6FBF9D781DA';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const MIN_BALANCE_HSK = parseEther('0.5');
const MAX_GAS_PRICE_GWEI = 1000n;
const MAX_COST_HSK = parseEther('0.5');

async function main() {
  if (process.env.MAINNET_CONFIRMED !== 'yes') {
    throw new Error(
      'REGISTER REFUSED: MAINNET_CONFIRMED=yes is required in this invocation only. ' +
        'Mainnet schema registration needs explicit approval for this run — it is never on by default.',
    );
  }
  const { privateKey } = loadEnv();
  if (!privateKey) throw new Error('REGISTER REFUSED: no PRIVATE_KEY in .env');
  const provider = new JsonRpcProvider(MAINNET_RPC);
  const network = await provider.getNetwork();
  if (network.chainId !== MAINNET_CHAIN_ID) {
    throw new Error(`REGISTER REFUSED: chain ${network.chainId}, expected 177 (HSK mainnet)`);
  }
  const wallet = new Wallet(privateKey, provider);
  if (wallet.address.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) {
    throw new Error(`REGISTER REFUSED: deployer ${wallet.address}, expected ${EXPECTED_DEPLOYER}`);
  }
  const balance = await provider.getBalance(wallet.address);
  console.log(`Deployer: ${wallet.address}  chain: 177  balance: ${formatEther(balance)} HSK`);
  if (balance < MIN_BALANCE_HSK) {
    throw new Error(`REGISTER REFUSED: balance ${formatEther(balance)} HSK < 0.50 HSK floor`);
  }
  const feeData = await provider.getFeeData();
  const gasPrice = feeData.gasPrice ?? feeData.maxFeePerGas;
  if (!gasPrice) throw new Error('REGISTER REFUSED: could not read gas price');
  console.log(`Gas price: ${gasPrice / 1_000_000_000n} gwei`);
  if (gasPrice > MAX_GAS_PRICE_GWEI * 1_000_000_000n) {
    throw new Error(`REGISTER REFUSED: gas price above ${MAX_GAS_PRICE_GWEI} gwei cap`);
  }
  const registryCode = await provider.getCode(EAS.schemaRegistry);
  if (registryCode === '0x') throw new Error(`REGISTER REFUSED: no code at SchemaRegistry ${EAS.schemaRegistry}`);

  const schema = EAS.flowSchema;
  const expectedUid = schemaUidFor(schema, ZERO_ADDRESS, false);
  console.log(`Schema: ${schema}`);
  console.log(`Expected UID: ${expectedUid}`);
  console.log(`Flow testnet UID: ${EAS.flowSchemaUid} (equal: ${expectedUid === EAS.flowSchemaUid})`);

  const registry = new Contract(EAS.schemaRegistry, SCHEMA_REGISTRY_ABI, provider);
  const existing = await registry.getSchema(expectedUid);
  if (existing.schema !== '') {
    console.log(`ALREADY REGISTERED on mainnet: resolver=${existing.resolver} revocable=${existing.revocable}`);
    if (existing.resolver.toLowerCase() !== ZERO_ADDRESS || existing.revocable !== false || existing.schema !== schema) {
      throw new Error('REGISTER REFUSED: UID already registered on mainnet with DIFFERENT parameters — do not re-register');
    }
    console.log('No transaction sent — schema already live on mainnet with the expected parameters.');
    return;
  }
  console.log('Schema not yet registered on mainnet — proceeding.');

  const registryWithSigner = registry.connect(wallet) as Contract;
  const registerData = registry.interface.encodeFunctionData('register', [schema, ZERO_ADDRESS, false]);
  const gasEstimate = await provider.estimateGas({ from: wallet.address, to: EAS.schemaRegistry, data: registerData });
  const estCost = gasEstimate * gasPrice;
  console.log(`Register gas estimate: ${gasEstimate}  estimated cost: ${formatEther(estCost)} HSK`);
  if (estCost > MAX_COST_HSK) {
    throw new Error(`REGISTER REFUSED: estimated cost ${formatEther(estCost)} HSK > 0.50 HSK cap`);
  }

  console.log('Sending SchemaRegistry.register transaction...');
  const tx = await registryWithSigner.register(schema, ZERO_ADDRESS, false, {
    gasLimit: (gasEstimate * 120n) / 100n,
  });
  const receipt = await tx.wait();
  if (receipt?.status !== 1) throw new Error(`REGISTER FAILED: tx reverted: ${tx.hash}`);
  const cost = receipt.gasUsed * (receipt.gasPrice ?? gasPrice);
  console.log(`Register tx ${tx.hash}  gas used ${receipt.gasUsed}  cost ${formatEther(cost)} HSK`);

  // Verify on-chain read-back.
  const after = await registry.getSchema(expectedUid);
  if (after.schema !== schema || after.resolver.toLowerCase() !== ZERO_ADDRESS || after.revocable !== false) {
    throw new Error(`REGISTER FAILED: read-back mismatch (resolver=${after.resolver} revocable=${after.revocable} schema-len=${after.schema.length})`);
  }
  console.log(`VERIFIED: schema live on mainnet 177, UID ${expectedUid}`);
  console.log(`Explorer: https://hsk.blockscout.com/tx/${tx.hash}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

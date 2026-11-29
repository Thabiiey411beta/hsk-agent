import hardhatEthers from '@nomicfoundation/hardhat-ethers';
import type { HardhatUserConfig } from 'hardhat/types';

const config: HardhatUserConfig = {
  plugins: [hardhatEthers],
  solidity: '0.8.24',
  networks: {
    hskTestnet: {
      type: 'http',
      url: 'https://testnet.hsk.xyz',
      chainId: 133,
      accounts: process.env.PRIVATE_KEY ? [process.env.PRIVATE_KEY] : [],
    },
    // No hskMainnet network: removed in the 2026-11-23 SOUL-audit fix.
    // A preconfigured mainnet network with PRIVATE_KEY accounts made any
    // Hardhat task able to target chain 177. Re-add it only as part of a
    // deliberate mainnet deploy decision, with a second approval — never
    // as a standing network entry.
  },
};

export default config;

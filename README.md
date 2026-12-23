<div align="center">
<img alt="Candide AbstractionKit" src="https://raw.githubusercontent.com/candidelabs/abstractionkit/dev/docs/banner.jpg">
</div>

# AbstractionKit

A TypeScript library for building ERC-4337 smart wallets, with first-class support for Safe accounts and EIP-7702.

It works with ethers, viem, or neither, and with any standard bundler or ERC-7677 paymaster.

[Documentation](https://docs.candide.dev/wallet/abstractionkit/introduction) · [Examples](https://github.com/candidelabs/abstractionkit-examples) · [Changelog](https://github.com/candidelabs/abstractionkit/blob/main/CHANGELOG.md)

## Install

```bash
npm install abstractionkit
```

Requires Node.js 18 or later.

## Quickstart

Create a Safe account and send a transaction with sponsored gas. This runs on Arbitrum Sepolia with Candide's public endpoint, so it needs no API key and no ETH.

```typescript
import { Erc7677Paymaster, fromPrivateKey, SafeMultiChainSigAccountV1 } from "abstractionkit";

const chainId = 421614n; // Arbitrum Sepolia
const nodeRpc = "https://sepolia-rollup.arbitrum.io/rpc";
const candideRpc = `https://api.candide.dev/public/v4/${chainId}`; // bundler and paymaster

const owner = fromPrivateKey(process.env.OWNER_PRIVATE_KEY as `0x${string}`);

// The address is computed offline. The first operation deploys the account.
const account = SafeMultiChainSigAccountV1.initializeNewAccount([owner.address]);

// Pass several transactions to batch them.
const userOp = await account.createUserOperation(
  [{ to: owner.address, value: 0n, data: "0x" }],
  nodeRpc,
  candideRpc,
);

const paymaster = new Erc7677Paymaster(candideRpc);
const { userOperation } = await paymaster.createPaymasterUserOperation(account, userOp, candideRpc);

userOperation.signature = await account.signUserOperationWithSigners(userOperation, [owner], chainId);

const response = await account.sendUserOperation(userOperation, candideRpc);
const receipt = await response.included();
console.log(account.accountAddress, receipt?.receipt.transactionHash);
```

For production, get an API key from the [dashboard](https://dashboard.candide.dev).

## Choosing an account

| You want to | Use | EntryPoint |
|---|---|---|
| Create a new Safe account, on one chain or many | [`SafeMultiChainSigAccountV1`](https://docs.candide.dev/wallet/abstractionkit/safe-unified-account) | v0.9 |
| The same, on the Safe v1.5.0 contracts | [`SafeMultiChainSigAccountV2`](https://docs.candide.dev/wallet/abstractionkit/safe-unified-account) | v0.9 |
| Upgrade an existing EOA, keeping its address | [`Simple7702AccountV09`](https://docs.candide.dev/wallet/abstractionkit/simple-7702-account-v09) | v0.9 |
| Upgrade an EOA and add passkeys or multiple keys | [`Calibur7702Account`](https://docs.candide.dev/wallet/abstractionkit/calibur-account) | v0.8 |

`SafeAccountV0_3_0` (EntryPoint v0.7), `SafeAccountV0_2_0` (v0.6) and `Simple7702Account` (v0.8) remain supported for existing integrations.

## Guides

- [Sponsor gas, or let users pay it in ERC-20 tokens](https://docs.candide.dev/wallet/abstractionkit/paymaster)
- [Sign once for several chains](https://docs.candide.dev/wallet/guides/chain-abstraction-overview)
- [Sign with viem, ethers, passkeys or a custom signer](https://docs.candide.dev/wallet/abstractionkit/external-signers)
- [Manage Safe owners and modules](https://docs.candide.dev/wallet/abstractionkit/safe-account-management)

Using a coding agent? Point it at [docs.candide.dev/llms.txt](https://docs.candide.dev/llms.txt), an index of the docs as Markdown.

## License

MIT

## Acknowledgments

- [eth-infinitism](https://github.com/eth-infinitism/account-abstraction) EntryPoint and Simple7702 contracts
- [Safe Accounts, Modules, and SGP](https://safe.global/)
- [Uniswap Calibur Account](https://github.com/Uniswap/calibur)
- [noble](https://github.com/paulmillr/noble-curves) cryptography libraries by Paul Miller

# Signers

AbstractionKit uses capability-oriented signers for account methods that accept external signing backends. A signer exposes an address and at least one signing method:

- `signHash(hash, context)` signs a raw 32-byte digest with no EIP-191 prefix.
- `signTypedData(data, context)` signs an EIP-712 payload.

Account implementations choose the best supported scheme for the operation. Every account accepts both schemes and prefers typed data when the signer offers it, so a typed-data-only signer such as a browser wallet works with Safe, Simple7702, Calibur, and Safe multi-chain Merkle signing alike.

## Built-in adapters

- `fromPrivateKey(privateKey)` exposes both hash and typed-data signing.
- `fromEthersWallet(wallet)` exposes both hash and typed-data signing.
- `fromViem(account)` exposes typed-data signing for viem local accounts, and hash signing when the account has a `sign` method.
- `fromViemWalletClient(client)` exposes typed-data signing only, which fits browser and JSON-RPC wallets.
- `fromSafeWebauthn(params)` exposes hash signing only and marks the signer as a Safe contract signer.

## Context

The SDK passes context whenever it invokes a signer through an account method. Single-operation paths receive `{ userOperation, chainId, entryPoint }`. Safe multi-chain Merkle signing receives `{ userOperations, entryPoint }`.

Use context in custom signers for policy checks, audit logs, user prompts, or telemetry. Built-in local-key adapters intentionally ignore context because they only adapt lower-level signing primitives.

## Safe Contract Signers

Safe WebAuthn and EIP-1271 signers must be tagged with `type: "contract"` so Safe signature formatting uses a dynamic contract-signature segment. EOA signers can omit `type` or set `type: "ecdsa"`.

For WebAuthn, pass the same account class and WebAuthn overrides used when the Safe was initialized. The signer address is the shared signer for init operations and the deterministic verifier proxy after deployment.

## Experimental: leanSPHINCS (post-quantum) signers

> **Experimental — not ready for production.** [leanSPHINCS](https://github.com/ethereum/lean-sphincs) is a hash-based, post-quantum signature scheme that is still under audit and may change. The [Safe leanSPHINCS signer contracts](https://github.com/candidelabs/safe-leansphincs-signer) are not audited, and are deployed only on the chains where somebody ran their deployment script. Everything here carries the `Experimental` prefix, and may change or be removed in any release.

`ExperimentalSafeLeanSphincsAccount` is a `SafeMultiChainSigAccountV2` (Safe v1.5.0 on EntryPoint v0.9, with the multi-chain signature module) that takes a leanSPHINCS public key wherever the Safe account classes take an owner or a signer, and handles it as they handle a passkey:

```ts
import {
  ExperimentalLeanSphincsSigner,
  ExperimentalSafeLeanSphincsAccount,
  fromExperimentalSafeLeanSphincs,
} from "abstractionkit";

// A key, from a 32-byte secret seed. This takes a couple of seconds.
const key = ExperimentalLeanSphincsSigner.fromSeed(seed);

// A new Safe owned with the key. Not deployed yet: its first user operation deploys it.
const account = ExperimentalSafeLeanSphincsAccount.initializeNewAccount([key.publicKey]);

const userOperation = await account.createUserOperation(transactions, nodeRpc, bundlerRpc);

// isInit as for fromSafeWebauthn: true for the operation that deploys the Safe.
const signer = fromExperimentalSafeLeanSphincs({ signer: key, isInit: userOperation.nonce === 0n });
userOperation.signature = await account.signUserOperationWithSigners(userOperation, [signer], chainId);
```

A leanSPHINCS key owns a Safe through a contract that the Safe asks (EIP-1271) whether a signature is valid. As for passkeys, there are two:

- the **shared signer**, which reads the key from the storage of the Safe. It is the owner that a new Safe is set up with, so that the first user operation, which deploys the Safe, can be signed with the key;
- the **signer proxy** of the key, at an address that follows from the key. The first user operation replaces the shared signer by it, and it is the owner from then on.

For an account attached by its address (`new ExperimentalSafeLeanSphincsAccount(address)`), say which key signs, so that gas is estimated with a signature of the right size:

```ts
const userOperation = await account.createUserOperation(transactions, nodeRpc, bundlerRpc, {
  expectedSigners: [key.publicKey],
});
```

To change the key of a Safe, swap the owners: `account.createSwapOwnerMetaTransactions(nodeRpc, newKey.publicKey, oldKey.publicKey)`.

For a multi-operation (Merkle) signature, the key signs the root once, and the signature is formatted for every operation:

```ts
const root = ExperimentalSafeLeanSphincsAccount.getMultiChainSingleSignatureUserOperationsEip712Hash(operations);
const signatures = ExperimentalSafeLeanSphincsAccount.formatSignaturesToUseroperationsSignatures(operations, [
  { signer: key.publicKey, signature: key.signHash(root) },
]);
```

Each operation gets the signature for the owner that stands for the key in it: the shared signer in an operation that deploys its Safe, the signer proxy in the others. `signUserOperationsWithSigners` signs for one owner address, so use it only when the operations are all first operations, or all later ones.

What to know before using it:

- **Check the addresses.** The `DEFAULT_LEAN_SPHINCS_*` addresses are where the contracts are when deployed with their deployment script. Check that there is code at them on your chain, or pass your own (`experimentalLeanSphincsOverrides`).
- **A signature is 5646 bytes.** It is calldata on every user operation: expect a `preVerificationGas` of about 250,000, and a verification of about 85,000 gas.
- **A key must not sign more than 340,000 messages**, and nothing counts them for you.
- **`ExperimentalLeanSphincsSigner` is a port of the reference signer.** For a seed it gives the same key and the same signatures. It is not audited, not constant time, and keeps the seed in memory. To sign elsewhere, pass `fromExperimentalSafeLeanSphincs` any object with the `publicKey` and a `signHash(hash)` that returns the signature of `hash || 0x2ee407d5`.
- **The Safe's hash is 32 bytes.** leanSPHINCS signs 36-byte messages so that the message can be a 288-bit hash; here it is the Safe's 256-bit hash and 4 constant bytes, as for every other owner of a Safe.
- **No precompile.** The verifier contract is used alone by default: a signer that names a precompile that does not exist is refused by ERC-4337 bundlers.
- **One leanSPHINCS owner at creation.** A new account takes one leanSPHINCS key, as its first owner, with ECDSA owners; add other keys, or a passkey, afterwards.

The other Safe account classes do not take leanSPHINCS public keys. With them, an owner is the address of its signer contract (`ExperimentalSafeLeanSphincsVerifier.createSignerAddress`), and its signature a contract signature (`createSignerSignaturePair`, `createDummySignerSignaturePair`); `ExperimentalSafeLeanSphincsVerifier` holds those helpers, which the account class is built on.

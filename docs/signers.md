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

`ExperimentalSafeLeanSphincsAccount` is a Safe account whose keys are leanSPHINCS keys: a `SafeMultiChainSigAccountV2` (Safe v1.5.0 on EntryPoint v0.9, with the multi-chain signature module) that signs with leanSPHINCS signers by default, and takes a leanSPHINCS public key wherever the Safe account classes take an owner.

```ts
import { ExperimentalLeanSphincsSigner, ExperimentalSafeLeanSphincsAccount } from "abstractionkit";

// A key, from a 32-byte secret seed. This takes a couple of seconds.
const key = ExperimentalLeanSphincsSigner.fromSeed(seed);

// A new Safe owned with the key. Not deployed yet: its first user operation deploys it.
const account = ExperimentalSafeLeanSphincsAccount.initializeNewAccount([key.publicKey]);
// Or an existing one, by its address.
const existing = new ExperimentalSafeLeanSphincsAccount(accountAddress);

const userOperation = await account.createUserOperation(transactions, nodeRpc, bundlerRpc);
userOperation.signature = account.signUserOperation(userOperation, [key], chainId);
await account.sendUserOperation(userOperation, bundlerRpc);
```

The account does not hold the key: the signer is given to `signUserOperation`, as a private key is to the other account classes. Nor does it hold the owners of the Safe: by default it estimates the gas of a user operation for one leanSPHINCS signature, as the other account classes do for one ECDSA signature. That placeholder signature is of no owner, so its verification is not part of the estimation: the account adds `DUMMY_SIGNATURE_VERIFICATION_GAS_ALLOWANCE` (60,000 gas) to the estimated `verificationGasLimit` to make room for it. For other signers, several keys or an ECDSA co-owner, pass `expectedSigners`, which takes leanSPHINCS public keys: `{ expectedSigners: [key.publicKey, ownerAddress] }`.

A leanSPHINCS key owns a Safe through a contract that the Safe asks (EIP-1271) whether a signature is valid. As for passkeys, there are two:

- the **shared signer**, which reads the key from the storage of the Safe. It is the owner that a new Safe is set up with, so that the first user operation, which deploys the Safe, can be signed with the key;
- the **signer proxy** of the key, at an address that follows from the key. The first user operation replaces the shared signer by it, and it is the owner from then on.

The account tells the two apart from the user operation itself, so there is no `isInit` to pass.

To rotate the key of a Safe, which a key that nears its limit of signatures needs, swap the owners in a user operation signed with the old key:

```ts
const transactions = await account.createSwapOwnerMetaTransactions(nodeRpc, newKey.publicKey, oldKey.publicKey);
```

For several user operations under one signature (a multi-chain signature), the key signs their Merkle root once:

```ts
const signatures = account.signUserOperations(
  [
    { userOperation: userOperationA, chainId: chainIdA },
    { userOperation: userOperationB, chainId: chainIdB },
  ],
  [key],
);
```

Other signers:

- **An ECDSA co-owner** signs with its private key, next to the leanSPHINCS signer: `account.signUserOperation(userOperation, [key, privateKey], chainId)`.
- **A leanSPHINCS signer that lives elsewhere** is any object with the `publicKey` and an asynchronous `signHash(hash)` that returns the signature of `hash || 0x2ee407d5`: pass it to `signUserOperationWithSigners`, which also takes the `ExternalSigner`s of the SDK.

What to know before using it:

- **Check the addresses.** The `DEFAULT_LEAN_SPHINCS_*` addresses are where the contracts are when deployed with their deployment script. Check that there is code at them on your chain, or pass your own (`experimentalLeanSphincsOverrides`).
- **A signature is 5646 bytes.** It is calldata on every user operation: expect a `preVerificationGas` of about 250,000, and a verification of about 85,000 gas.
- **A key must not sign more than 340,000 messages**, and nothing counts them for you.
- **`ExperimentalLeanSphincsSigner` is a port of the reference signer.** For a seed it gives the same key and the same signatures. It is not audited, not constant time, and keeps the seed in memory.
- **The Safe's hash is 32 bytes.** leanSPHINCS signs 36-byte messages so that the message can be a 288-bit hash; here it is the Safe's 256-bit hash and 4 constant bytes, as for every other owner of a Safe.
- **No precompile.** The verifier contract is used alone by default: a signer that names a precompile that does not exist is refused by ERC-4337 bundlers.
- **One leanSPHINCS owner at creation.** A new account takes one leanSPHINCS key, as its first owner, with ECDSA owners; add other keys, or a passkey, afterwards.

The other Safe account classes do not take leanSPHINCS public keys. With them, an owner is the address of its signer contract (`ExperimentalSafeLeanSphincsVerifier.createSignerAddress`), and its signature a contract signature (`createSignerSignaturePair`, `createDummySignerSignaturePair`, or the `ExternalSigner` of `fromExperimentalSafeLeanSphincs`); `ExperimentalSafeLeanSphincsVerifier` holds those helpers, which the account class is built on.

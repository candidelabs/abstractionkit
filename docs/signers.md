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
- **The key of a passkey**: `ExperimentalLeanSphincsSigner.fromPasskeyPrf(prfOutput)` makes the key of the secret that a passkey gives through the PRF extension of WebAuthn. See [post-quantum.md](./post-quantum.md#a-passkey-as-the-source-of-a-key).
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

## Experimental: Falcon and WebAuthn ML-DSA owners of a Safe

> **Experimental — not ready for production.** The signer contracts ([Safe Falcon signer](https://github.com/candidelabs/safe-falcon-signer), [Safe WebAuthn ML-DSA signer](https://github.com/candidelabs/safe-webauthn-mldsa-signer)) and the verifiers they call ([ZKNOX's ETHFALCON](https://github.com/ZKNoxHQ/ETHFALCON) and [ETHDILITHIUM](https://github.com/ZKNoxHQ/ETHDILITHIUM)) are not audited, and are deployed only where somebody ran their deployment script.

`ExperimentalSafeLeanSphincsAccount` also takes, wherever it takes a leanSPHINCS public key or signer:

- **a Falcon-512 public key**, `{ falconPublicKey }`: the 1024 bytes of the key in the NTT domain, as ZKNOX's ETHFALCON verifier takes it. ETHFALCON is not the Falcon of NIST: its hash-to-point is Keccak-based;
- **the public key of a WebAuthn credential of the ML-DSA-44 algorithm**, `{ expandedPublicKey }`: the key as ZKNOX's ML-DSA verifier reads it, some 22,400 bytes.

Each is handled as a leanSPHINCS key is: the shared signer of its scheme in the user operation that creates the Safe, its signer proxy afterwards.

A Falcon signer is an `ExperimentalFalconSigner`, or any object with the `publicKey` and a `signMessage`; a WebAuthn ML-DSA signer is an object that asks an authenticator, which the SDK does not stand in for:

```ts
import {
  ExperimentalFalconSigner,
  ExperimentalSafeLeanSphincsAccount,
  ExperimentalSafeWebAuthnMlDsaVerifier,
} from "abstractionkit";

// Falcon: a key from a secret seed of 32 bytes. This takes a second or two.
const falconSigner = ExperimentalFalconSigner.fromSeed(seed);

// WebAuthn ML-DSA: the 1312-byte public key of the credential, expanded as the verifier reads it,
// and signChallenge, which asks the authenticator for an assertion of the challenge
const passkey = {
  publicKey: ExperimentalSafeWebAuthnMlDsaVerifier.expandPublicKey(credentialPublicKey),
  signChallenge: async (challenge) => ({ authenticatorData, clientDataFields, signature }),
};

const account = ExperimentalSafeLeanSphincsAccount.initializeNewAccount([falconSigner.publicKey]);
const userOperation = await account.createUserOperation([tx], nodeRpc, bundlerRpc);
userOperation.signature = await account.signUserOperationWithSigners(userOperation, [falconSigner], chainId);
```

What to know before using them:

- **An account attached by its address has to be told the key that signs.** The gas of a user operation is estimated with a dummy signature, whose verification stops before the verifier is called, and a fixed allowance is added to the `verificationGasLimit` for it: 1.5 million gas for Falcon, 9.4 million for ML-DSA. An account made with `initializeNewAccount` knows its key; `new ExperimentalSafeLeanSphincsAccount(address)` estimates for a leanSPHINCS signature unless `createUserOperation` gets `expectedSigners: [publicKey]`.
- **ML-DSA is at the limit of what a bundler accepts.** Its verification takes about 8 million gas, and the Voltaire bundler refuses a `verificationGasLimit` over 10 million.
- **The public key contract of an ML-DSA key comes first.** The verifier reads the expanded key from a contract, which a transaction of its own has to create (`ExperimentalSafeWebAuthnMlDsaVerifier.createDeployPublicKeyMetaTransaction`, about 5 million gas) before the first user operation signed with the key.
- **`ExperimentalFalconSigner` is a port of the Python reference of ETHFALCON.** The reference verifies its signatures, and it verifies the reference's. It is not audited and **not constant time**: Falcon samples Gaussians in floating point, and the time that a signature takes says something of the key. It keeps the secret key in memory, and a seed gives a key of this signer only.
- **The overrides of their contracts go with those of leanSPHINCS**, in `experimentalLeanSphincsOverrides` (`falconVerifier`, `webAuthnMlDsaSignerFactory`, ...).
- **A Falcon signature carries the public key**, 2088 bytes in all: the contracts keep the hash of a key.
- **The message that an ML-DSA authenticator signs is presumed**, not tested against one: `authenticatorData || SHA-256(clientDataJSON)`, with the empty context.

`ExperimentalSafeFalconVerifier` and `ExperimentalSafeWebAuthnMlDsaVerifier` hold the helpers of each scheme (signer addresses, the transactions that create and configure signers, signature pairs, and `fromExperimentalSafeFalcon` / `fromExperimentalSafeWebAuthnMlDsa` for the other Safe account classes), as `ExperimentalSafeLeanSphincsVerifier` does for leanSPHINCS.

## Experimental: simple accounts owned with leanSPHINCS and Falcon keys

> **Experimental — not ready for production.** The account contracts ([leanSPHINCS](https://github.com/candidelabs/simple-leansphincs-account), [Falcon](https://github.com/candidelabs/simple-falcon-account)) are not audited, and are deployed only where somebody ran their deployment script.

`ExperimentalSimpleLeanSphincsAccount` and `ExperimentalSimpleFalconAccount` are the `SimpleAccount` of the ERC-4337 reference, for the EntryPoint v0.9, with a post-quantum public key in place of its ECDSA owner. The key signs user operations and nothing else: there is no other way into the account, and no recovery.

```ts
import { ExperimentalLeanSphincsSigner, ExperimentalSimpleLeanSphincsAccount } from "abstractionkit";

const key = ExperimentalLeanSphincsSigner.fromSeed(seed);

// a new account, or an existing one
const account = ExperimentalSimpleLeanSphincsAccount.initializeNewAccount(key.publicKey);
const existing = new ExperimentalSimpleLeanSphincsAccount(address);

const userOperation = await account.createUserOperation([{ to, value, data }], nodeRpc, bundlerRpc);
userOperation.signature = account.signUserOperation(userOperation, key, chainId);
await account.sendUserOperation(userOperation, bundlerRpc);

// replace the key, before it has signed 340,000 messages
await account.createUserOperation([account.createSetPublicKeyMetaTransaction(newKey.publicKey)], nodeRpc, bundlerRpc);
```

`ExperimentalSimpleFalconAccount` is used the same way, with an `ExperimentalFalconSigner` (or a Falcon signer of your own: `signUserOperation` for one that signs synchronously, `signUserOperationWithSigner` otherwise).

- **A signature for a simple account is not one for a Safe**, and the reverse: each kind of contract tags what its key signs.
- **A leanSPHINCS simple account costs less than a leanSPHINCS Safe**, about 150,000 gas an operation without its calldata; a Falcon one about 1.4 million.

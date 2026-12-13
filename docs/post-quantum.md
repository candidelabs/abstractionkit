# Post-quantum accounts (experimental)

> **Experimental — not ready for production.** Everything here carries the `Experimental` prefix, and may change or be removed in any release. The signature schemes are drafts or variants of drafts, none of the contracts is audited, and they are deployed only where somebody ran their deployment script.

abstractionkit has accounts whose owners are post-quantum keys, for the EntryPoint v0.9. This page says what there is, what each costs, and how the figures are measured. [signers.md](./signers.md) has the API.

## What there is

| Scheme | Kind | Signature | Public key | Signer in the SDK |
| --- | --- | ---: | ---: | --- |
| [leanSPHINCS](https://github.com/ethereum/lean-sphincs) | Hash-based, stateless | 5,646 bytes | 36 bytes | `ExperimentalLeanSphincsSigner` |
| Falcon-512, as [ETHFALCON](https://github.com/ZKNoxHQ/ETHFALCON) | Lattice-based | 1,064 bytes, and the 1,024-byte key with it | 1,024 bytes (its hash on chain) | `ExperimentalFalconSigner` |
| ML-DSA-44, in a WebAuthn assertion | Lattice-based | 2,420 bytes, in some 2,750 of assertion | 1,312 bytes (22,400 expanded, in a contract) | none: an authenticator signs |

| Account | Class | Keys | Contracts |
| --- | --- | --- | --- |
| Safe v1.5.0, multi-chain signature module | `ExperimentalSafeLeanSphincsAccount` | leanSPHINCS, Falcon, WebAuthn ML-DSA, with ECDSA co-owners | [safe-leansphincs-signer](https://github.com/candidelabs/safe-leansphincs-signer), [safe-falcon-signer](https://github.com/candidelabs/safe-falcon-signer), [safe-webauthn-mldsa-signer](https://github.com/candidelabs/safe-webauthn-mldsa-signer) |
| Simple account | `ExperimentalSimpleLeanSphincsAccount` | one leanSPHINCS key | [simple-leansphincs-account](https://github.com/candidelabs/simple-leansphincs-account) |
| Simple account | `ExperimentalSimpleFalconAccount` | one Falcon key | [simple-falcon-account](https://github.com/candidelabs/simple-falcon-account) |

A Safe is owned through a signer contract, as with a passkey: the shared signer of the scheme in the user operation that creates the Safe, the signer proxy of the key afterwards. A simple account has its key in place of the ECDSA owner of the `SimpleAccount` of the ERC-4337 reference, and nothing else: no other owner, no recovery.

## Gas

Each account sends two user operations: the one that creates it, and one that follows. Both transfer ETH. Next to the post-quantum accounts are the ones that they are alternatives to: a Safe with an ECDSA owner, a Safe with a passkey, and the simple account of an ECDSA key (EIP-7702).

- **Gas of the bundle** is the gas that the bundler's transaction used, with that user operation alone in it: what the operation costs on chain, its calldata included.
- **vs ECDSA** compares it with the same operation of the ECDSA account of the same kind (Safe, or simple account).
- **Gas charged to the account** is what the EntryPoint charged: the gas of the operation as it counts it, and the `preVerificationGas` that the bundler asked for, whatever the bundle then cost.
- **The public key contract** of an ML-DSA key is created by a transaction of its own, once per key and per chain, before the first user operation.
- **The simple account of an ECDSA key is not created**: its first operation carries the EIP-7702 authorization that delegates the key's own account, which costs far less than creating a contract. The post-quantum simple accounts are contracts, created by a factory.

<!-- gas:start -->
Measured on a fork of ethereum (chain id 1), with the Voltaire bundler.

| Account | Operation | Signature (bytes) | Calldata of the bundle (bytes) | preVerificationGas | Gas of the bundle | vs ECDSA | Gas charged to the account |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Safe, ECDSA owner | creates the account, and transfers ETH | 78 | 1,508 | 49,424 | 451,556 | 1.0x | 453,409 |
| Safe, ECDSA owner | transfers ETH | 78 | 836 | 44,924 | 126,551 | 1.0x | 128,308 |
| Safe, passkey (P-256) | creates the account, and transfers ETH | 398 | 2,756 | 57,452 | 632,247 | 1.4x | 651,602 |
| Safe, passkey (P-256) | transfers ETH | 398 | 1,156 | 47,360 | 145,089 | 1.1x | 146,922 |
| Safe, leanSPHINCS | creates the account, and transfers ETH | 5,756 | 8,100 | 271,206 | 814,194 | 1.8x | 960,743 |
| Safe, leanSPHINCS | transfers ETH | 5,756 | 6,500 | 255,495 | 328,726 | 2.6x | 451,486 |
| Safe, Falcon | creates the account, and transfers ETH | 2,198 | 4,484 | 128,602 | 1,971,986 | 4.4x | 2,035,825 |
| Safe, Falcon | transfers ETH | 2,198 | 2,948 | 113,235 | 1,515,536 | 12.0x | 1,555,196 |
| Safe, WebAuthn ML-DSA | public key contract (a transaction, once per key) | n/a | 22,468 | n/a | 4,868,175 |  | n/a |
| Safe, WebAuthn ML-DSA | creates the account, and transfers ETH | 2,862 | 5,156 | 147,566 | 8,780,892 | 19.4x | 8,853,555 |
| Safe, WebAuthn ML-DSA | transfers ETH | 2,862 | 3,620 | 132,945 | 8,264,370 | 65.3x | 8,313,744 |
| Simple account (EIP-7702), ECDSA owner | creates the account, and transfers ETH | 65 | 836 | 69,816 | 132,253 | 1.0x | 146,387 |
| Simple account (EIP-7702), ECDSA owner | transfers ETH | 65 | 804 | 44,648 | 87,482 | 1.0x | 89,112 |
| Simple account, leanSPHINCS | creates the account, and transfers ETH | 5,646 | 6,500 | 257,263 | 465,578 | 3.5x | 589,599 |
| Simple account, leanSPHINCS | transfers ETH | 5,646 | 6,372 | 254,153 | 267,852 | 3.1x | 390,031 |
| Simple account, Falcon | creates the account, and transfers ETH | 2,088 | 2,916 | 114,571 | 1,649,951 | 12.5x | 1,690,880 |
| Simple account, Falcon | transfers ETH | 2,088 | 2,820 | 111,871 | 1,465,216 | 16.7x | 1,504,417 |
<!-- gas:end -->

What the figures say:

- **leanSPHINCS is the cheapest to verify, and the largest in calldata.** Its verifier takes some 83,000 gas; its 5,646-byte signature is most of what an operation costs, and of the `preVerificationGas`. The account is charged more than the bundle used: the bundler prices the calldata of an operation at its floor price, which the transaction of one operation does not reach.
- **Falcon is small in calldata, and costly to verify**: its verifier takes some 1.35 million gas, which is nearly all of an operation. A precompile ([EIP-8052](https://eips.ethereum.org/EIPS/eip-8052)) would remove that.
- **ML-DSA costs the most**: some 8 million gas to verify, which leaves an operation just under the 10 million of verification gas that the Voltaire bundler accepts, and some 5 million once for the public key contract.
- **A simple account costs less than a Safe** with the same key: there is no signer contract between the account and the verifier, and no module.
- **The first operation of a Safe with a post-quantum key does more than create it**: it also creates the signer proxy of the key, and makes it the owner in the place of the shared signer.

### Measuring

The figures come from an integration test, which sends the operations on forks of Ethereum and Optimism through the Voltaire bundler:

```sh
yarn test:integration test/integration/e2e/experimental-post-quantum/gas.test.js

# and to write the table above, from the fork of Ethereum
UPDATE_PQ_GAS=1 yarn test:integration test/integration/e2e/experimental-post-quantum/gas.test.js
```

Run that file alone to write the table: with other tests running, the bundler may put several user operations in one transaction, and the gas of a bundle is then not that of one operation (the test leaves it out).

What they are not:

- **Not the cost on a rollup**, where the calldata of an operation is paid for as data of the layer 1: there the sizes of the signatures matter more than this table says.
- **Not what the next fork prices**: the cost of calldata and of new state is changing ([EIP-7623](https://eips.ethereum.org/EIPS/eip-7623), [EIP-8037](https://eips.ethereum.org/EIPS/eip-8037)), and with it what the largest signatures and the public key contract cost.
- **Not exact to the unit**: a signature is random bytes, and the gas of its calldata depends on how many are zero.

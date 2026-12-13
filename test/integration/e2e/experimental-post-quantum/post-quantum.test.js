const { Wallet } = require('ethers');
const {
    ExperimentalLeanSphincsSigner,
    ExperimentalSafeFalconVerifier: Falcon,
    ExperimentalSafeLeanSphincsAccount,
    ExperimentalSafeWebAuthnMlDsaVerifier: MlDsa,
    ExperimentalSimpleFalconAccount,
    ExperimentalSimpleLeanSphincsAccount,
    sendJsonRpcRequest,
} = require('../../../../dist/index.cjs');
const { runnable, unrunnable, nodeUrl, bundlerUrl } = require('../../_runnable.cjs');
const { ensurePostQuantumContracts, ensureMlDsaPublicKeyContract } = require('./_contracts.cjs');
const { falconSigner, webAuthnMlDsaSigner } = require('./_signers.cjs');

jest.setTimeout(600000);

const ONE_ETH = 10n ** 18n;
const toHex = (n) => `0x${n.toString(16)}`;
const getBalance = async (node, address) => BigInt(await sendJsonRpcRequest(node, 'eth_getBalance', [address, 'latest']));
const getCode = (node, address) => sendJsonRpcRequest(node, 'eth_getCode', [address, 'latest']);
const randomSeed = () => Wallet.createRandom().privateKey;

// EXPERIMENTAL: accounts of the EntryPoint v0.9 owned with post-quantum keys.
const matrix = runnable.map((chain) => ({ ...chain, chainName: chain.name, entrypoint: 'v9' }));

async function included(account, userOperation, entry) {
    const response = await account.sendUserOperation(userOperation, bundlerUrl(entry));
    const receipt = await response.included();
    expect(receipt.success).toBe(true);
    return userOperation;
}

describe('experimental post-quantum simple accounts', () => {
    // A simple account: the user operation is signed with the key alone.
    async function send(account, transactions, sign, entry) {
        const userOperation = await account.createUserOperation(transactions, nodeUrl(entry), bundlerUrl(entry));
        userOperation.signature = await sign(userOperation);
        return included(account, userOperation, entry);
    }

    async function exercise(entry, Account, newSigner, publicKeyOf, signWith) {
        const node = nodeUrl(entry);
        await ensurePostQuantumContracts(node);
        const chainId = BigInt(entry.chainId);

        // a new key for every run: a new account
        const signer = newSigner();
        const account = Account.initializeNewAccount(publicKeyOf(signer));
        expect(account.accountAddress).toBe(Account.createAccountAddress(publicKeyOf(signer)));
        expect(await getCode(node, account.accountAddress)).toBe('0x');
        await sendJsonRpcRequest(node, 'anvil_setBalance', [account.accountAddress, toHex(ONE_ETH)]);

        const recipient = Wallet.createRandom().address;
        const value = 1_000_000_000_000_000n;
        const transfer = { to: recipient, value, data: '0x' };

        // the first user operation creates the account, at the address that the SDK computed
        const first = await send(account, [transfer], (op) => signWith(account, op, signer, chainId), entry);
        expect(first.nonce).toBe(0n);
        expect(first.factory).toBe(Account.DEFAULT_FACTORY_ADDRESS);
        expect(await getCode(node, account.accountAddress)).not.toBe('0x');
        expect(await getBalance(node, recipient)).toBe(value);

        // the account, attached again by its address alone, sends a batch
        const attached = new Account(account.accountAddress);
        const second = await send(attached, [transfer, transfer], (op) => signWith(attached, op, signer, chainId), entry);
        expect(second.factory).toBeNull();
        expect(await getBalance(node, recipient)).toBe(3n * value);

        // the key is replaced, in a user operation signed with the old key
        const newKeySigner = newSigner();
        await send(
            attached,
            [attached.createSetPublicKeyMetaTransaction(publicKeyOf(newKeySigner))],
            (op) => signWith(attached, op, signer, chainId),
            entry,
        );
        await send(attached, [transfer], (op) => signWith(attached, op, newKeySigner, chainId), entry);
        expect(await getBalance(node, recipient)).toBe(4n * value);

        // and the old key signs no more: the bundler refuses the operation
        const refused = await attached.createUserOperation([transfer], node, bundlerUrl(entry));
        refused.signature = await signWith(attached, refused, signer, chainId);
        await expect(attached.sendUserOperation(refused, bundlerUrl(entry))).rejects.toThrow();
    }

    test.concurrent.each(matrix)(
        'leanSPHINCS simple account deploys, executes userops and replaces its key: $chainName (chainId $chainId)',
        (entry) =>
            exercise(
                entry,
                ExperimentalSimpleLeanSphincsAccount,
                () => ExperimentalLeanSphincsSigner.fromSeed(randomSeed()),
                (signer) => signer.publicKey,
                (account, userOperation, signer, chainId) => account.signUserOperation(userOperation, signer, chainId),
            ),
    );

    test.concurrent.each(matrix)(
        'Falcon simple account deploys, executes userops and replaces its key: $chainName (chainId $chainId)',
        (entry) =>
            exercise(
                entry,
                ExperimentalSimpleFalconAccount,
                () => falconSigner(randomSeed()),
                (signer) => signer.publicKey,
                (account, userOperation, signer, chainId) => account.signUserOperation(userOperation, signer, chainId),
            ),
    );
});

describe('experimental post-quantum owners of a Safe', () => {
    async function send(account, transactions, signer, entry, overrides = {}) {
        const userOperation = await account.createUserOperation(transactions, nodeUrl(entry), bundlerUrl(entry), overrides);
        userOperation.signature = account.signUserOperation(userOperation, [signer], BigInt(entry.chainId));
        return included(account, userOperation, entry);
    }

    async function exercise(entry, signer, signerProxy) {
        const node = nodeUrl(entry);
        const account = ExperimentalSafeLeanSphincsAccount.initializeNewAccount([signer.publicKey]);
        expect(account.accountAddress).toBe(ExperimentalSafeLeanSphincsAccount.createAccountAddress([signer.publicKey]));
        await sendJsonRpcRequest(node, 'anvil_setBalance', [account.accountAddress, toHex(ONE_ETH)]);

        const recipient = Wallet.createRandom().address;
        const value = 1_000_000_000_000_000n;
        const transfer = { to: recipient, value, data: '0x' };

        // The first user operation creates the Safe, whose owner is the shared
        // signer of the scheme, configured with the key, which signs; and
        // replaces the shared signer by the signer proxy of the key.
        const first = await send(account, [transfer], signer, entry);
        expect(first.nonce).toBe(0n);
        expect(first.factory).not.toBeNull();
        expect(await account.getOwners(node)).toEqual([signerProxy]);
        expect(await getBalance(node, recipient)).toBe(value);

        // From then on the signer proxy is the owner that the Safe asks. An
        // account attached by its address alone is told the key that signs,
        // for its gas estimation.
        const attached = new ExperimentalSafeLeanSphincsAccount(account.accountAddress);
        const second = await send(attached, [transfer], signer, entry, { expectedSigners: [signer.publicKey] });
        expect(second.factory).toBeNull();
        expect(await getBalance(node, recipient)).toBe(2n * value);

        // A leanSPHINCS key is added as a second owner, and signs alone.
        const leanSphincs = ExperimentalLeanSphincsSigner.fromSeed(randomSeed());
        await send(
            attached,
            await attached.createAddOwnerWithThresholdMetaTransactions(leanSphincs.publicKey, 1, { nodeRpcUrl: node }),
            signer,
            entry,
            { expectedSigners: [signer.publicKey] },
        );
        expect((await attached.getOwners(node)).length).toBe(2);
        await send(attached, [transfer], leanSphincs, entry);
        expect(await getBalance(node, recipient)).toBe(3n * value);
    }

    test.concurrent.each(matrix)('Falcon-owned Safe deploys and executes userops: $chainName (chainId $chainId)', async (entry) => {
        await ensurePostQuantumContracts(nodeUrl(entry));
        const signer = falconSigner(randomSeed());
        await exercise(entry, signer, Falcon.createSignerAddress(signer.publicKey));
    });

    test.concurrent.each(matrix)('WebAuthn ML-DSA-owned Safe deploys and executes userops: $chainName (chainId $chainId)', async (entry) => {
        const node = nodeUrl(entry);
        await ensurePostQuantumContracts(node);
        const signer = webAuthnMlDsaSigner(randomSeed());
        // the public key contract, before the first user operation
        expect(await ensureMlDsaPublicKeyContract(node, signer.publicKey)).toBe(MlDsa.createPublicKeyAddress(signer.publicKey));
        await exercise(entry, signer, MlDsa.createSignerAddress(signer.publicKey));
    });

    if (unrunnable.length > 0) {
        test.skip.each(unrunnable)('$name (chainId $chainId) — chain unavailable at setup', () => {});
    }
});

const { Wallet } = require('ethers');
const {
    ExperimentalLeanSphincsSigner,
    ExperimentalSafeLeanSphincsAccount,
    ExperimentalSafeLeanSphincsVerifier: Verifier,
    fromExperimentalSafeLeanSphincs,
    sendJsonRpcRequest,
} = require('../../../../dist/index.cjs');
const { runnable, unrunnable, nodeUrl, bundlerUrl } = require('../../_runnable.cjs');
const { ensureLeanSphincsContracts } = require('./_contracts.cjs');

jest.setTimeout(240000);

const ONE_ETH = 10n ** 18n;
const toHex = (n) => `0x${n.toString(16)}`;
const getBalance = async (node, address) => BigInt(await sendJsonRpcRequest(node, 'eth_getBalance', [address, 'latest']));

// EXPERIMENTAL: ExperimentalSafeLeanSphincsAccount is a SafeMultiChainSigAccountV2
// (Safe v1.5.0, EntryPoint v0.9) that takes leanSPHINCS public keys.
const matrix = runnable.map((chain) => ({ ...chain, chainName: chain.name, entrypoint: 'v9' }));

async function sendUserOperation(account, transactions, key, entry, overrides = {}) {
    const userOp = await account.createUserOperation(transactions, nodeUrl(entry), bundlerUrl(entry), overrides);
    const signer = fromExperimentalSafeLeanSphincs({ signer: key, isInit: userOp.nonce === 0n });
    userOp.signature = await account.signUserOperationWithSigners(userOp, [signer], BigInt(entry.chainId));
    const response = await account.sendUserOperation(userOp, bundlerUrl(entry));
    const receipt = await response.included();
    expect(receipt.success).toBe(true);
    return userOp;
}

describe('experimental leanSPHINCS', () => {
    test.concurrent.each(matrix)(
        'leanSPHINCS-owned Safe deploys, executes userops and rotates its key: $chainName (chainId $chainId)',
        async (entry) => {
            const node = nodeUrl(entry);
            await ensureLeanSphincsContracts(node);

            // a new key for every run: a new Safe
            const key = ExperimentalLeanSphincsSigner.fromSeed(Wallet.createRandom().privateKey);
            const account = ExperimentalSafeLeanSphincsAccount.initializeNewAccount([key.publicKey]);
            expect(account.accountAddress).toBe(ExperimentalSafeLeanSphincsAccount.createAccountAddress([key.publicKey]));
            await sendJsonRpcRequest(node, 'anvil_setBalance', [account.accountAddress, toHex(ONE_ETH)]);

            const recipient = Wallet.createRandom().address;
            const value = 1_000_000_000_000_000n;
            const transfer = { to: recipient, value, data: '0x' };

            // The first user operation creates the Safe, whose owner is the
            // shared signer configured with the key, which signs; and replaces
            // the shared signer by the signer proxy of the key.
            const first = await sendUserOperation(account, [transfer], key, entry);
            expect(first.nonce).toBe(0n);
            expect(first.factory).not.toBeNull();
            const signerProxy = Verifier.createSignerAddress(key.publicKey);
            expect(await account.getOwners(node)).toEqual([signerProxy]);
            expect(await getBalance(node, recipient)).toBe(value);

            // From then on the signer proxy is the owner that the Safe asks. The
            // account, attached again by its address, does not know its key:
            // the expected signers say which signature to estimate the gas with.
            const attached = new ExperimentalSafeLeanSphincsAccount(account.accountAddress);
            const second = await sendUserOperation(attached, [transfer], key, entry, {
                expectedSigners: [key.publicKey],
            });
            expect(second.factory).toBeNull();
            expect(await getBalance(node, recipient)).toBe(2n * value);

            // The key is rotated: the signer proxy of a new key takes the place of
            // the old one, in a user operation signed with the old key.
            const newKey = ExperimentalLeanSphincsSigner.fromSeed(Wallet.createRandom().privateKey);
            await sendUserOperation(
                attached,
                await attached.createSwapOwnerMetaTransactions(node, newKey.publicKey, key.publicKey),
                key,
                entry,
                { expectedSigners: [key.publicKey] },
            );
            expect(await account.getOwners(node)).toEqual([Verifier.createSignerAddress(newKey.publicKey)]);

            await sendUserOperation(attached, [transfer], newKey, entry, { expectedSigners: [newKey.publicKey] });
            expect(await getBalance(node, recipient)).toBe(3n * value);

            // A multi-operation (Merkle) signature: the key signs the root of two
            // user operations once, here two of this chain under two nonce keys,
            // and each one is verified with its Merkle proof.
            const expectedSigners = [newKey.publicKey];
            const operations = [
                await attached.createUserOperation([transfer], node, bundlerUrl(entry), { expectedSigners }),
                await attached.createUserOperation([transfer], node, bundlerUrl(entry), { expectedSigners, nonce: 1n << 64n }),
            ].map((userOperation) => ({ userOperation, chainId: BigInt(entry.chainId) }));
            const root = ExperimentalSafeLeanSphincsAccount.getMultiChainSingleSignatureUserOperationsEip712Hash(operations);
            const signatures = ExperimentalSafeLeanSphincsAccount.formatSignaturesToUseroperationsSignatures(operations, [
                { signer: newKey.publicKey, signature: newKey.signHash(root) },
            ]);
            for (const [index, { userOperation }] of operations.entries()) {
                userOperation.signature = signatures[index];
                const response = await attached.sendUserOperation(userOperation, bundlerUrl(entry));
                expect((await response.included()).success).toBe(true);
            }
            expect(await getBalance(node, recipient)).toBe(5n * value);
        },
    );

    if (unrunnable.length > 0) {
        test.skip.each(unrunnable)('$name (chainId $chainId) — chain unavailable at setup', () => {});
    }
});

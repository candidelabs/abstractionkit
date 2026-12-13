const { Wallet } = require('ethers');
const {
    ExperimentalLeanSphincsSigner,
    ExperimentalSafeLeanSphincsAccount,
    ExperimentalSafeLeanSphincsVerifier: Verifier,
    ExperimentalSimpleLeanSphincsAccount,
    experimentalCreatePasskeyPrfExtension,
    experimentalGetPasskeyPrfOutput,
    experimentalRequestPasskeyPrfOutput,
    sendJsonRpcRequest,
} = require('../../../../dist/index.cjs');
const { runnable, unrunnable, nodeUrl, bundlerUrl } = require('../../_runnable.cjs');
const { WebAuthnCredentials } = require('../passkeys/_webauthn.cjs');
const { ensurePostQuantumContracts } = require('./_contracts.cjs');

jest.setTimeout(600000);

const ONE_ETH = 10n ** 18n;
const RP_ID = 'candide.dev';
const toHex = (n) => `0x${n.toString(16)}`;
const getBalance = async (node, address) => BigInt(await sendJsonRpcRequest(node, 'eth_getBalance', [address, 'latest']));

// EXPERIMENTAL: a passkey as the source of a leanSPHINCS key. The passkey
// signs nothing that goes on chain: the PRF extension of WebAuthn has it give
// a secret, the seed of the leanSPHINCS key that owns the account.
const matrix = runnable.map((chain) => ({ ...chain, chainName: chain.name, entrypoint: 'v9' }));

/** The device of a user: an authenticator, with a new passkey that has the PRF extension. */
function newDevice() {
    const navigator = { credentials: new WebAuthnCredentials() };
    const credential = navigator.credentials.create({
        publicKey: {
            rp: { name: 'Candide', id: RP_ID },
            user: { id: Wallet.createRandom().address, name: 'prf', displayName: 'PRF' },
            challenge: new Uint8Array(32),
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
            userVerification: 'required',
            extensions: { prf: {} },
        },
    });
    expect(credential.getClientExtensionResults().prf.enabled).toBe(true);
    return { navigator, credentialId: new Uint8Array(credential.rawId) };
}

/** A "session": the passkey is asked for its PRF output, and the leanSPHINCS signer is made of it. */
async function signIn({ navigator, credentialId }, options) {
    const prfOutput = await experimentalRequestPasskeyPrfOutput({ rpId: RP_ID, credentialId, credentials: navigator.credentials });
    return ExperimentalLeanSphincsSigner.fromPasskeyPrf(prfOutput, options);
}

describe('experimental passkey PRF', () => {
    test.concurrent.each(matrix)(
        'a Safe owned with the leanSPHINCS key of a passkey deploys, executes userops and rotates its key: $chainName (chainId $chainId)',
        async (entry) => {
            const node = nodeUrl(entry);
            const bundler = bundlerUrl(entry);
            const chainId = BigInt(entry.chainId);
            await ensurePostQuantumContracts(node);
            const device = newDevice();

            // The first session: the key of the passkey owns a new Safe.
            const key = await signIn(device);
            const account = ExperimentalSafeLeanSphincsAccount.initializeNewAccount([key.publicKey]);
            await sendJsonRpcRequest(node, 'anvil_setBalance', [account.accountAddress, toHex(ONE_ETH)]);

            const recipient = Wallet.createRandom().address;
            const value = 1_000_000_000_000_000n;
            const transfer = { to: recipient, value, data: '0x' };

            const first = await account.createUserOperation([transfer], node, bundler);
            first.signature = account.signUserOperation(first, [key], chainId);
            expect((await (await account.sendUserOperation(first, bundler)).included()).success).toBe(true);
            expect(await account.getOwners(node)).toEqual([Verifier.createSignerAddress(key.publicKey)]);
            expect(await getBalance(node, recipient)).toBe(value);

            // Another session, which has nothing of the first but the passkey and
            // the address of the Safe: the passkey gives the same key again. The
            // extension and the output can also be handled by hand.
            const credential = device.navigator.credentials.get({
                publicKey: {
                    challenge: new Uint8Array(32),
                    rpId: RP_ID,
                    allowCredentials: [{ type: 'public-key', id: device.credentialId }],
                    userVerification: 'required',
                    extensions: experimentalCreatePasskeyPrfExtension(),
                },
            });
            const sameKey = ExperimentalLeanSphincsSigner.fromPasskeyPrf(experimentalGetPasskeyPrfOutput(credential));
            expect(sameKey.publicKey).toEqual(key.publicKey);
            const attached = new ExperimentalSafeLeanSphincsAccount(account.accountAddress);
            const second = await attached.createUserOperation([transfer], node, bundler);
            second.signature = attached.signUserOperation(second, [sameKey], chainId);
            expect((await (await attached.sendUserOperation(second, bundler)).included()).success).toBe(true);
            expect(await getBalance(node, recipient)).toBe(2n * value);

            // The key is rotated to the next key of the same passkey.
            const nextKey = await signIn(device, { index: 1 });
            expect(nextKey.publicKey).not.toEqual(key.publicKey);
            const rotate = await attached.createUserOperation(
                await attached.createSwapOwnerMetaTransactions(node, nextKey.publicKey, key.publicKey),
                node,
                bundler,
            );
            rotate.signature = attached.signUserOperation(rotate, [sameKey], chainId);
            expect((await (await attached.sendUserOperation(rotate, bundler)).included()).success).toBe(true);
            expect(await attached.getOwners(node)).toEqual([Verifier.createSignerAddress(nextKey.publicKey)]);

            const third = await attached.createUserOperation([transfer], node, bundler);
            third.signature = attached.signUserOperation(third, [nextKey], chainId);
            expect((await (await attached.sendUserOperation(third, bundler)).included()).success).toBe(true);
            expect(await getBalance(node, recipient)).toBe(3n * value);

            // The passkey of another device is another key: it does not sign for this Safe.
            const stranger = await signIn(newDevice());
            const refused = await attached.createUserOperation([transfer], node, bundler);
            refused.signature = attached.formatUserOperationSignature(
                [{ signer: nextKey.publicKey, signature: stranger.signHash(attached.getUserOperationEip712Hash(refused, chainId)) }],
                { isInit: false },
            );
            await expect(attached.sendUserOperation(refused, bundler)).rejects.toThrow();
        },
    );

    test.concurrent.each(matrix)(
        'a simple account owned with the leanSPHINCS key of a passkey deploys and executes a userop: $chainName (chainId $chainId)',
        async (entry) => {
            const node = nodeUrl(entry);
            const bundler = bundlerUrl(entry);
            const chainId = BigInt(entry.chainId);
            await ensurePostQuantumContracts(node);

            const key = await signIn(newDevice());
            const account = ExperimentalSimpleLeanSphincsAccount.initializeNewAccount(key.publicKey);
            await sendJsonRpcRequest(node, 'anvil_setBalance', [account.accountAddress, toHex(ONE_ETH)]);

            const recipient = Wallet.createRandom().address;
            const value = 1_000_000_000_000_000n;
            const userOperation = await account.createUserOperation([{ to: recipient, value, data: '0x' }], node, bundler);
            userOperation.signature = account.signUserOperation(userOperation, key, chainId);
            expect((await (await account.sendUserOperation(userOperation, bundler)).included()).success).toBe(true);
            expect(await getBalance(node, recipient)).toBe(value);
        },
    );

    if (unrunnable.length > 0) {
        test.skip.each(unrunnable)('$name (chainId $chainId) — chain unavailable at setup', () => {});
    }
});

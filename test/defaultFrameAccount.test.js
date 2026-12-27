// The migration functions of DefaultFrameAccount, offline: a stand-in node
// answers the requests of createMigrationTransaction. The migration itself is
// tested on a real node, in test/hegota.

const { createServer } = require('node:http');
const { Wallet } = require('ethers');
const {
    createFrameTransactionHash,
    createFrameTransactionSignatureHash,
    DefaultFrameAccount,
    EIP8141_DEFAULT_ACCOUNT,
    EIP8141_LEANSPHINCS_VERIFIER,
    EIP8141_SECP256K1_VERIFIER,
    FrameMode,
    LeanSphincsSigner,
    memorySignatureCountStore,
    WasmLeanSphincsSigner,
} = require('../dist/index.cjs');

// A store for each key of a test: its counts are not kept.
const counted = () => [memorySignatureCountStore(), { startAt: 0 }];

const WALLET = `0x${'11'.repeat(20)}`;
const BASE_FEE = 7n;

describe('DefaultFrameAccount migration, offline', () => {
    const account = Wallet.createRandom();
    const leanSphincs = LeanSphincsSigner.fromSeed(new Uint8Array(32).fill(5), ...counted());
    const key = `${leanSphincs.publicKey.seed}${leanSphincs.publicKey.root.slice(2)}`;

    let server;
    let rpcUrl;
    // The code that the stand-in node gives the account.
    let code = '0x';
    let requests = [];

    beforeAll(async () => {
        server = createServer((request, response) => {
            let raw = '';
            request.on('data', (chunk) => {
                raw += chunk;
            });
            request.on('end', () => {
                const { id, method } = JSON.parse(raw);
                requests.push(method);
                const result = {
                    eth_getCode: code,
                    eth_chainId: '0x539',
                    eth_getTransactionCount: '0x9',
                    eth_getBlockByNumber: { baseFeePerGas: `0x${BASE_FEE.toString(16)}` },
                }[method];
                response.setHeader('content-type', 'application/json');
                response.end(
                    JSON.stringify(
                        result === undefined
                            ? { jsonrpc: '2.0', id, error: { code: -32601, message: 'not stubbed' } }
                            : { jsonrpc: '2.0', id, result },
                    ),
                );
            });
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        rpcUrl = `http://127.0.0.1:${server.address().port}`;
    });

    afterAll(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });

    beforeEach(() => {
        code = '0x';
        requests = [];
    });

    const create = (overrides) =>
        DefaultFrameAccount.createMigrationTransaction(account.address, leanSphincs.publicKey, rpcUrl, overrides);

    test('the transaction of an account without code', async () => {
        const transaction = await create();
        const paddedAddress = account.address.slice(2).toLowerCase().padStart(64, '0');

        expect(transaction.chainId).toBe(1337n);
        expect(transaction.nonce).toBe(9n);
        expect(transaction.sender).toBe(account.address);
        expect(transaction.maxPriorityFeePerGas).toBe(10n ** 9n);
        expect(transaction.frames).toEqual([
            {
                mode: FrameMode.PROOF,
                flags: 0,
                target: EIP8141_SECP256K1_VERIFIER,
                executionGasLimit: 3100n,
                stateGasLimit: 0n,
                value: 0n,
                data: `0x2020${paddedAddress}${'00'.repeat(32)}${'00'.repeat(65)}`,
            },
            {
                mode: FrameMode.PROOF,
                flags: 0,
                target: EIP8141_LEANSPHINCS_VERIFIER,
                executionGasLimit: 23600n,
                stateGasLimit: 0n,
                value: 0n,
                data: `0x2828${key.slice(2)}${'00'.repeat(40)}${'00'.repeat(6772)}`,
            },
            {
                mode: FrameMode.VERIFY,
                flags: 3,
                target: null,
                executionGasLimit: 100n,
                stateGasLimit: 0n,
                value: 0n,
                data: '0x',
            },
            {
                mode: FrameMode.SENDER,
                flags: 0,
                target: null,
                executionGasLimit: 40000n,
                stateGasLimit: 240000n,
                value: 0n,
                data: `0x01${EIP8141_LEANSPHINCS_VERIFIER.slice(2)}${key.slice(2)}`,
            },
        ]);
        // a total, that covers the floor price of the 6,772 bytes of the signature
        const price = 2n * BASE_FEE + 10n ** 9n;
        expect(transaction.maxFee % price).toBe(0n);
        expect(transaction.maxFee / price).toBeGreaterThan(6772n * 64n);
        expect(transaction.maxFee / price).toBeLessThan(1_000_000n);
    });

    test('the nonce and the fees can be given, and are then not read', async () => {
        const transaction = await create({ nonce: 3n, maxFee: 5n, maxPriorityFeePerGas: 2n });
        expect(transaction.nonce).toBe(3n);
        expect(transaction.maxFee).toBe(5n);
        expect(transaction.maxPriorityFeePerGas).toBe(2n);
        expect(requests.sort()).toEqual(['eth_chainId', 'eth_getCode']);
    });

    test.each([
        ['an EIP-7702 delegated account', `0xef0100${WALLET.slice(2)}`, /delegated to 0x1111.*clear the delegation first/],
        ['an account delegated to a wallet for good', `0xef0101${WALLET.slice(2)}`, /only an account without code/],
        ['a contract', '0x6080604052', /only an account without code/],
    ])('%s does not migrate', async (_name, accountCode, message) => {
        code = accountCode;
        await expect(create()).rejects.toThrow(message);
        // nothing else was asked of the node
        expect(requests).toEqual(['eth_getCode']);
    });

    test('an account already on the default code does not migrate', async () => {
        code = `0xef0101${EIP8141_DEFAULT_ACCOUNT.slice(2)}`;
        // the stand-in node has no storage for it
        await expect(create()).rejects.toThrow();
    });

    test('a public key of another length is refused', async () => {
        // 18-byte halves, as the previous parameters of leanSPHINCS had
        const shorter = {
            seed: leanSphincs.publicKey.seed.slice(0, 2 + 36),
            root: leanSphincs.publicKey.root.slice(0, 2 + 36),
        };
        await expect(
            DefaultFrameAccount.createMigrationTransaction(account.address, shorter, rpcUrl),
        ).rejects.toThrow(/20 bytes each/);
        expect(requests).toEqual([]);
    });

    test('each key signs a form of the signature hash of the transaction', async () => {
        const transaction = await create();
        const hashes = DefaultFrameAccount.createMigrationTransactionHash(transaction);
        expect(hashes.leanSphincs).toBe(createFrameTransactionSignatureHash(transaction));
        expect(hashes.ecdsa).toBe(createFrameTransactionHash(transaction));
        expect(hashes.leanSphincs.startsWith(hashes.ecdsa)).toBe(true);
        expect(hashes.leanSphincs.length).toBe(2 + 80);
    });

    test('signing with the keys gives the signatures of the two values', async () => {
        const transaction = await create();
        const hashes = DefaultFrameAccount.createMigrationTransactionHash(transaction);
        const expected = {
            ecdsa: account.signingKey.sign(hashes.ecdsa).serialized,
            leanSphincs: await leanSphincs.signMessage(hashes.leanSphincs),
        };

        // a private key
        expect(
            await DefaultFrameAccount.signMigrationTransaction(transaction, account.privateKey, leanSphincs),
        ).toEqual(expected);
        // a signer that holds the key elsewhere
        const external = {
            address: account.address,
            signHash: async (hash) => account.signingKey.sign(hash).serialized,
        };
        expect(await DefaultFrameAccount.signMigrationTransaction(transaction, external, leanSphincs)).toEqual(
            expected,
        );
        expect(LeanSphincsSigner.verifyMessage(leanSphincs.publicKey, hashes.leanSphincs, expected.leanSphincs)).toBe(
            true,
        );
    });

    test('the signer in WebAssembly signs as the one in TypeScript', async () => {
        const transaction = await create();
        const hashes = DefaultFrameAccount.createMigrationTransactionHash(transaction);
        const wasm = await WasmLeanSphincsSigner.fromSeed(new Uint8Array(32).fill(5), ...counted());
        expect(wasm.publicKey).toEqual(leanSphincs.publicKey);
        expect(await DefaultFrameAccount.signMigrationTransaction(transaction, account.privateKey, wasm)).toEqual({
            ecdsa: account.signingKey.sign(hashes.ecdsa).serialized,
            leanSphincs: await leanSphincs.signMessage(hashes.leanSphincs),
        });

        // the key of another seed is not the key of the transaction
        const other = await WasmLeanSphincsSigner.fromSeed(new Uint8Array(32).fill(6), ...counted());
        await expect(
            DefaultFrameAccount.signMigrationTransaction(transaction, account.privateKey, other),
        ).rejects.toThrow(/does not hold the key/);
        // and a key that was freed signs no more
        wasm.free();
        await expect(
            DefaultFrameAccount.signMigrationTransaction(transaction, account.privateKey, wasm),
        ).rejects.toThrow(/freed/);
        other.free();
    });

    test('a key that is not the one of the transaction does not sign', async () => {
        const transaction = await create();
        let signed = 0;
        const counting = {
            publicKey: leanSphincs.publicKey,
            signMessage: (message) => {
                signed++;
                return leanSphincs.signMessage(message);
            },
        };
        await expect(
            DefaultFrameAccount.signMigrationTransaction(transaction, Wallet.createRandom().privateKey, counting),
        ).rejects.toThrow(/ECDSA signer is not the account/);

        const other = LeanSphincsSigner.fromSeed(new Uint8Array(32).fill(6), ...counted());
        await expect(
            DefaultFrameAccount.signMigrationTransaction(transaction, account.privateKey, other),
        ).rejects.toThrow(/does not hold the key/);

        const typedDataOnly = { address: account.address, signTypedData: async () => '0x' };
        await expect(
            DefaultFrameAccount.signMigrationTransaction(transaction, typedDataOnly, counting),
        ).rejects.toThrow(/signHash/);
        // no signature of the leanSPHINCS key was spent
        expect(signed).toBe(0);
    });

    test('only a migration transaction is hashed, signed or sent', async () => {
        const transaction = await create();
        const signatures = { ecdsa: `0x${'00'.repeat(65)}`, leanSphincs: `0x${'00'.repeat(6772)}` };
        const altered = [
            { ...transaction, frames: transaction.frames.slice(0, 3) },
            // the key that is set is not the key that is proven
            {
                ...transaction,
                frames: [
                    ...transaction.frames.slice(0, 3),
                    { ...transaction.frames[3], data: `${transaction.frames[3].data.slice(0, -2)}00` },
                ],
            },
            // another account
            { ...transaction, sender: WALLET },
            // a call elsewhere in the place of the set-key operation
            {
                ...transaction,
                frames: [...transaction.frames.slice(0, 3), { ...transaction.frames[3], target: WALLET }],
            },
        ];
        for (const other of altered) {
            expect(() => DefaultFrameAccount.createMigrationTransactionHash(other)).toThrow(/not a migration/);
            await expect(
                DefaultFrameAccount.signMigrationTransaction(other, account.privateKey, leanSphincs),
            ).rejects.toThrow(/not a migration/);
            await expect(DefaultFrameAccount.sendMigrationTransaction(other, signatures, rpcUrl)).rejects.toThrow(
                /not a migration/,
            );
        }
        expect(requests.filter((method) => method === 'eth_sendRawTransaction')).toEqual([]);
    });

    test('signatures of the wrong length are refused before anything is sent', async () => {
        const transaction = await create();
        const good = { ecdsa: `0x${'00'.repeat(64)}1b`, leanSphincs: `0x${'00'.repeat(6772)}` };
        requests = [];
        await expect(
            DefaultFrameAccount.sendMigrationTransaction(transaction, { ...good, ecdsa: `0x${'00'.repeat(64)}` }, rpcUrl),
        ).rejects.toThrow(/65 bytes/);
        await expect(
            DefaultFrameAccount.sendMigrationTransaction(transaction, { ...good, ecdsa: `0x${'00'.repeat(64)}05` }, rpcUrl),
        ).rejects.toThrow(/27 or 28/);
        await expect(
            DefaultFrameAccount.sendMigrationTransaction(
                transaction,
                { ...good, leanSphincs: `0x${'00'.repeat(5646)}` },
                rpcUrl,
            ),
        ).rejects.toThrow(/6772 bytes/);
        expect(requests).toEqual([]);
    });
});

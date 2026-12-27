// Migrating accounts to the default code of frame transactions, with a
// leanSPHINCS key, on reth of hegota-devnet-1.

const { randomBytes } = require('node:crypto');
const { Wallet } = require('ethers');
const {
    createAndSignEip7702DelegationAuthorization,
    createAndSignEip7702RawTransaction,
    createFrameTransactionSignatureHash,
    createProofFrame,
    DefaultFrameAccount,
    EIP8141_LEANSPHINCS_VERIFIER,
    encodeFrameTransaction,
    FRAME_FLAG_APPROVE_EXECUTION_AND_PAYMENT,
    FrameMode,
    getAccountInfo,
    memorySignatureCountStore,
    setFrameProof,
    WasmLeanSphincsSigner,
} = require('../../dist/index.cjs');
const { startReth } = require('./_reth.cjs');

// The first developer account of the genesis, which funds the accounts of the tests.
const FUNDER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ONE_ETH = 10n ** 18n;
const MIGRATED = { kind: 'eip7851Delegated', delegate: 'default', verifier: 'leanSphincs' };

describe('DefaultFrameAccount migration on reth of hegota-devnet-1', () => {
    let node;
    let chainId;

    const waitForReceipt = async (hash) => {
        for (let i = 0; i < 120; i++) {
            const receipt = await node.rpc('eth_getTransactionReceipt', [hash]);
            if (receipt) return receipt;
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        throw new Error(`no receipt of ${hash}`);
    };

    const fees = async () => {
        const block = await node.rpc('eth_getBlockByNumber', ['latest', false]);
        const tip = 10n ** 9n;
        return { tip, maxFeePerGas: 2n * BigInt(block.baseFeePerGas) + tip };
    };

    // A new account, with a key that nobody else has, and one ETH.
    const fundedAccount = async () => {
        const account = Wallet.createRandom();
        const funder = new Wallet(FUNDER_KEY);
        const { tip, maxFeePerGas } = await fees();
        const raw = await funder.signTransaction({
            type: 2,
            chainId,
            nonce: Number(await node.rpc('eth_getTransactionCount', [funder.address, 'pending'])),
            to: account.address,
            value: ONE_ETH,
            // a transfer, and the state gas of a new account (EIP-8037)
            gasLimit: 300000n,
            maxFeePerGas,
            maxPriorityFeePerGas: tip,
        });
        const receipt = await waitForReceipt(await node.rpc('eth_sendRawTransaction', [raw]));
        expect(Number(receipt.status)).toBe(1);
        expect(BigInt(await node.rpc('eth_getBalance', [account.address, 'latest']))).toBe(ONE_ETH);
        return account;
    };

    // The signer in WebAssembly: the keys and the signatures of the one in TypeScript, far faster.
    const signers = [];
    const newLeanSphincsSigner = async () => {
        const signer = await WasmLeanSphincsSigner.fromSeed(randomBytes(32), memorySignatureCountStore(), { startAt: 0 });
        signers.push(signer);
        return signer;
    };

    // An EIP-7702 transaction that the account sends itself: it delegates to
    // `delegate`, or clears its delegation when that is the zero address.
    const setDelegation = async (account, delegate) => {
        const nonce = BigInt(await node.rpc('eth_getTransactionCount', [account.address, 'pending']));
        // the authorization of a sender is checked after its own nonce is used
        const signed = createAndSignEip7702DelegationAuthorization(chainId, delegate, nonce + 1n, account.privateKey);
        const authorization = {
            chainId: BigInt(signed.chainId),
            address: signed.address,
            nonce: BigInt(signed.nonce),
            yParity: Number(signed.yParity),
            r: BigInt(signed.r),
            s: BigInt(signed.s),
        };
        const { tip, maxFeePerGas } = await fees();
        const raw = createAndSignEip7702RawTransaction(
            chainId,
            nonce,
            tip,
            maxFeePerGas,
            300000n,
            // to an account without code: a call to the account itself would run its new delegate
            new Wallet(FUNDER_KEY).address,
            0n,
            '0x',
            [],
            [authorization],
            account.privateKey,
        );
        const receipt = await waitForReceipt(await node.rpc('eth_sendRawTransaction', [raw]));
        expect(Number(receipt.status)).toBe(1);
    };

    beforeAll(async () => {
        node = await startReth();
        chainId = BigInt(await node.rpc('eth_chainId'));
    });

    afterAll(async () => {
        // zeroes the secrets of the keys in the memory of the module
        for (const signer of signers) signer.free();
        await node?.stop();
    });

    test('an ordinary account migrates, with its keys in hand', async () => {
        const account = await fundedAccount();
        const leanSphincs = await newLeanSphincsSigner();
        expect(await getAccountInfo(account.address, node.rpcUrl)).toEqual({ kind: 'empty' });

        const transaction = await DefaultFrameAccount.createMigrationTransaction(
            account.address,
            leanSphincs.publicKey,
            node.rpcUrl,
        );
        const signatures = await DefaultFrameAccount.signMigrationTransaction(
            transaction,
            account.privateKey,
            leanSphincs,
        );
        const result = await DefaultFrameAccount.sendMigrationTransaction(transaction, signatures, node.rpcUrl);

        expect(result.accountInfo).toEqual(MIGRATED);
        expect(await getAccountInfo(account.address, node.rpcUrl)).toEqual(MIGRATED);
        // the hash of a frame transaction is the first 32 bytes of what was signed
        expect(result.transactionHash).toBe(
            DefaultFrameAccount.createMigrationTransactionHash(transaction).ecdsa,
        );
        // the account paid: it keeps what is left of its ETH
        const balance = BigInt(await node.rpc('eth_getBalance', [account.address, 'latest']));
        expect(balance).toBeGreaterThan(0n);
        expect(balance).toBeLessThan(ONE_ETH);
    });

    test('an ordinary account migrates, with signatures made elsewhere', async () => {
        const account = await fundedAccount();
        const leanSphincs = await newLeanSphincsSigner();

        const transaction = await DefaultFrameAccount.createMigrationTransaction(
            account.address,
            leanSphincs.publicKey,
            node.rpcUrl,
        );
        // each signer is given its value, and nothing else
        const hashes = DefaultFrameAccount.createMigrationTransactionHash(transaction);
        const signatures = {
            ecdsa: account.signingKey.sign(hashes.ecdsa).serialized,
            leanSphincs: await leanSphincs.signMessage(hashes.leanSphincs),
        };
        const result = await DefaultFrameAccount.sendMigrationTransaction(transaction, signatures, node.rpcUrl);
        expect(result.accountInfo).toEqual(MIGRATED);
    });

    test('a migrated account sends with its new key, and no longer with its ECDSA key', async () => {
        const account = await fundedAccount();
        const leanSphincs = await newLeanSphincsSigner();
        const migration = await DefaultFrameAccount.createMigrationTransaction(
            account.address,
            leanSphincs.publicKey,
            node.rpcUrl,
        );
        await DefaultFrameAccount.sendMigrationTransaction(
            migration,
            await DefaultFrameAccount.signMigrationTransaction(migration, account.privateKey, leanSphincs),
            node.rpcUrl,
        );

        const recipient = Wallet.createRandom().address;
        const key = `${leanSphincs.publicKey.seed}${leanSphincs.publicKey.root.slice(2)}`;
        const transfer = async (proofFrame) => {
            const block = await node.rpc('eth_getBlockByNumber', ['latest', false]);
            return {
                chainId,
                nonce: BigInt(await node.rpc('eth_getTransactionCount', [account.address, 'pending'])),
                sender: account.address,
                frames: [
                    proofFrame,
                    {
                        mode: FrameMode.VERIFY,
                        flags: FRAME_FLAG_APPROVE_EXECUTION_AND_PAYMENT,
                        target: null,
                        // the default code reads the key of the account from its storage
                        executionGasLimit: 5000n,
                        stateGasLimit: 0n,
                        value: 0n,
                        data: '0x',
                    },
                    {
                        mode: FrameMode.SENDER,
                        flags: 0,
                        target: recipient,
                        executionGasLimit: 30000n,
                        // a new account
                        stateGasLimit: 200000n,
                        value: 10n ** 16n,
                        data: '0x',
                    },
                ],
                maxFee: 1500000n * (2n * BigInt(block.baseFeePerGas) + 10n ** 9n),
                maxPriorityFeePerGas: 10n ** 9n,
            };
        };

        // with the leanSPHINCS key
        let transaction = await transfer(
            createProofFrame(EIP8141_LEANSPHINCS_VERIFIER, key, 40, 6772, DefaultFrameAccount.LEANSPHINCS_PROOF_GAS),
        );
        const signature = await leanSphincs.signMessage(createFrameTransactionSignatureHash(transaction));
        transaction.frames[0] = setFrameProof(transaction.frames[0], signature);
        const receipt = await waitForReceipt(
            await node.rpc('eth_sendRawTransaction', [encodeFrameTransaction(transaction)]),
        );
        expect(receipt.frameReceipts.map((frame) => Number(frame.status))).toEqual([1, 1, 1]);
        expect(BigInt(await node.rpc('eth_getBalance', [recipient, 'latest']))).toBe(10n ** 16n);

        // with the ECDSA key, as before the migration: the node refuses it
        transaction = await transfer(
            createProofFrame(
                `0x${'00'.repeat(18)}81a1`,
                `0x${account.address.slice(2).toLowerCase().padStart(64, '0')}`,
                32,
                65,
                DefaultFrameAccount.SECP256K1_PROOF_GAS,
            ),
        );
        const ecdsa = account.signingKey.sign(createFrameTransactionSignatureHash(transaction).slice(0, 66));
        transaction.frames[0] = setFrameProof(
            transaction.frames[0],
            `0x0${ecdsa.yParity}${ecdsa.r.slice(2)}${ecdsa.s.slice(2)}`,
        );
        await expect(node.rpc('eth_sendRawTransaction', [encodeFrameTransaction(transaction)])).rejects.toThrow();
    });

    test('an account cannot migrate twice', async () => {
        const account = await fundedAccount();
        const leanSphincs = await newLeanSphincsSigner();
        const transaction = await DefaultFrameAccount.createMigrationTransaction(
            account.address,
            leanSphincs.publicKey,
            node.rpcUrl,
        );
        await DefaultFrameAccount.sendMigrationTransaction(
            transaction,
            await DefaultFrameAccount.signMigrationTransaction(transaction, account.privateKey, leanSphincs),
            node.rpcUrl,
        );
        await expect(
            DefaultFrameAccount.createMigrationTransaction(account.address, leanSphincs.publicKey, node.rpcUrl),
        ).rejects.toThrow(/only an account without code/);
    });

    test('the node refuses a migration with a signature of another key', async () => {
        const account = await fundedAccount();
        const leanSphincs = await newLeanSphincsSigner();
        const transaction = await DefaultFrameAccount.createMigrationTransaction(
            account.address,
            leanSphincs.publicKey,
            node.rpcUrl,
        );
        const hashes = DefaultFrameAccount.createMigrationTransactionHash(transaction);
        const good = await DefaultFrameAccount.signMigrationTransaction(transaction, account.privateKey, leanSphincs);

        // the new key did not sign
        await expect(
            DefaultFrameAccount.sendMigrationTransaction(
                transaction,
                { ...good, leanSphincs: await (await newLeanSphincsSigner()).signMessage(hashes.leanSphincs) },
                node.rpcUrl,
            ),
        ).rejects.toThrow();
        // the account did not sign
        await expect(
            DefaultFrameAccount.sendMigrationTransaction(
                transaction,
                { ...good, ecdsa: Wallet.createRandom().signingKey.sign(hashes.ecdsa).serialized },
                node.rpcUrl,
            ),
        ).rejects.toThrow();
        expect(await getAccountInfo(account.address, node.rpcUrl)).toEqual({ kind: 'empty' });

        // and the same transaction goes through with the right ones
        const result = await DefaultFrameAccount.sendMigrationTransaction(transaction, good, node.rpcUrl);
        expect(result.accountInfo).toEqual(MIGRATED);
    });

    test('an EIP-7702 delegated account migrates once it has cleared its delegation', async () => {
        const account = await fundedAccount();
        const leanSphincs = await newLeanSphincsSigner();
        // any contract: the deposit contract of the genesis
        const wallet = '0x00000000219ab540356cbb839cbe05303d7705fa';

        await setDelegation(account, wallet);
        expect(await getAccountInfo(account.address, node.rpcUrl)).toEqual({
            kind: 'eip7702Delegated',
            delegate: wallet,
        });
        await expect(
            DefaultFrameAccount.createMigrationTransaction(account.address, leanSphincs.publicKey, node.rpcUrl),
        ).rejects.toThrow(/clear the delegation first/);

        await setDelegation(account, `0x${'00'.repeat(20)}`);
        expect(await getAccountInfo(account.address, node.rpcUrl)).toEqual({ kind: 'empty' });

        const transaction = await DefaultFrameAccount.createMigrationTransaction(
            account.address,
            leanSphincs.publicKey,
            node.rpcUrl,
        );
        const result = await DefaultFrameAccount.sendMigrationTransaction(
            transaction,
            await DefaultFrameAccount.signMigrationTransaction(transaction, account.privateKey, leanSphincs),
            node.rpcUrl,
        );
        expect(result.accountInfo).toEqual(MIGRATED);
    });
});

// Transactions of an account on the default code of frame transactions, with
// its leanSPHINCS key, on reth of hegota-devnet-1.

const { randomBytes } = require('node:crypto');
const { Wallet } = require('ethers');
const {
    createFrameTransactionSignatureHash,
    DefaultFrameAccount,
    FRAME_FLAG_ATOMIC_BATCH,
    getDefaultAccountKey,
    memorySignatureCountStore,
    WasmLeanSphincsSigner,
} = require('../../dist/index.cjs');
const { startReth } = require('./_reth.cjs');

// The first developer account of the genesis, which funds the accounts of the tests.
const FUNDER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ONE_ETH = 10n ** 18n;
// The deposit contract of the genesis: it has no function for a call without data, which fails.
const DEPOSIT_CONTRACT = '0x00000000219ab540356cbb839cbe05303d7705fa';
const GET_DEPOSIT_COUNT = '0x621fd130';

describe('DefaultFrameAccount transactions on reth of hegota-devnet-1', () => {
    let node;
    let chainId;
    // One account for all of the tests: migrated, with a leanSPHINCS key.
    let account;
    let signer;

    const waitForReceipt = async (hash) => {
        for (let i = 0; i < 120; i++) {
            const receipt = await node.rpc('eth_getTransactionReceipt', [hash]);
            if (receipt) return receipt;
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        throw new Error(`no receipt of ${hash}`);
    };
    const balanceOf = async (address) => BigInt(await node.rpc('eth_getBalance', [address, 'latest']));
    const newAddress = () => Wallet.createRandom().address;
    const transfer = (to, value) => ({ to, value, data: '0x' });
    const send = async (calls, overrides) => {
        const transaction = await DefaultFrameAccount.createFrameTransaction(
            account.address,
            calls,
            node.rpcUrl,
            overrides,
        );
        const signature = await DefaultFrameAccount.signFrameTransaction(transaction, signer);
        const result = await DefaultFrameAccount.sendFrameTransaction(transaction, signature, node.rpcUrl);
        return { transaction, result, receipt: await waitForReceipt(result.transactionHash) };
    };

    beforeAll(async () => {
        node = await startReth();
        chainId = BigInt(await node.rpc('eth_chainId'));

        account = Wallet.createRandom();
        const funder = new Wallet(FUNDER_KEY);
        const block = await node.rpc('eth_getBlockByNumber', ['latest', false]);
        const raw = await funder.signTransaction({
            type: 2,
            chainId,
            nonce: Number(await node.rpc('eth_getTransactionCount', [funder.address, 'pending'])),
            to: account.address,
            value: ONE_ETH,
            gasLimit: 300000n,
            maxFeePerGas: 2n * BigInt(block.baseFeePerGas) + 10n ** 9n,
            maxPriorityFeePerGas: 10n ** 9n,
        });
        await waitForReceipt(await node.rpc('eth_sendRawTransaction', [raw]));

        signer = await WasmLeanSphincsSigner.fromSeed(randomBytes(32), memorySignatureCountStore(), { startAt: 0 });
        const migration = await DefaultFrameAccount.createMigrationTransaction(
            account.address,
            signer.publicKey,
            node.rpcUrl,
        );
        await DefaultFrameAccount.sendMigrationTransaction(
            migration,
            await DefaultFrameAccount.signMigrationTransaction(migration, account.privateKey, signer),
            node.rpcUrl,
        );
    });

    afterAll(async () => {
        signer?.free();
        await node?.stop();
    });

    test('the key of a migrated account is read from its storage', async () => {
        expect(await getDefaultAccountKey(account.address, node.rpcUrl)).toEqual({
            verifier: '0x00000000000000000000000000000000000081a3',
            key: `${signer.publicKey.seed}${signer.publicKey.root.slice(2)}`,
        });
        expect(await getDefaultAccountKey(newAddress(), node.rpcUrl)).toEqual({
            verifier: `0x${'00'.repeat(20)}`,
            key: '0x',
        });
    });

    test('a transfer to a new account, with the limits of the node', async () => {
        const recipient = newAddress();
        const { transaction, result, receipt } = await send([transfer(recipient, 10n ** 16n)]);

        expect(result).toEqual({ transactionHash: receipt.transactionHash, success: true, calls: ['success'] });
        expect(await balanceOf(recipient)).toBe(10n ** 16n);
        expect(receipt.payer.toLowerCase()).toBe(account.address.toLowerCase());

        // the limits are what the transaction used, and a fifth
        const used = receipt.frameReceipts.map((frame) => ({
            execution: BigInt(frame.executionGasUsed),
            state: BigInt(frame.stateGasUsed),
        }));
        const call = transaction.frames[2];
        expect(used[2].state).toBe(183600n);
        expect(call.stateGasLimit).toBe((used[2].state * 12n) / 10n);
        expect(call.executionGasLimit).toBe((used[2].execution * 12n) / 10n);
        expect(transaction.frames[1].executionGasLimit).toBeGreaterThanOrEqual(used[1].execution);
        // what a key signs for is what the node counts
        expect(BigInt(await node.rpc('eth_getTransactionCount', [account.address, 'latest']))).toBe(
            transaction.nonce + 1n,
        );
    });

    test('calls that depend on each other, and a call of a contract', async () => {
        const recipient = newAddress();
        const { transaction, result } = await send([
            transfer(recipient, 3n),
            // the account is no longer new: no state is added
            transfer(recipient, 4n),
            { to: DEPOSIT_CONTRACT, value: 0n, data: GET_DEPOSIT_COUNT },
        ]);
        expect(result.success).toBe(true);
        expect(result.calls).toEqual(['success', 'success', 'success']);
        expect(await balanceOf(recipient)).toBe(7n);
        expect(transaction.frames.slice(2).map((frame) => frame.flags)).toEqual([
            FRAME_FLAG_ATOMIC_BATCH,
            FRAME_FLAG_ATOMIC_BATCH,
            0,
        ]);
        expect(transaction.frames[2].stateGasLimit).toBeGreaterThan(0n);
        expect(transaction.frames[3].stateGasLimit).toBe(0n);
    });

    test('a call that fails is found when the transaction is created, before anything is signed', async () => {
        const create = DefaultFrameAccount.createFrameTransaction(
            account.address,
            [transfer(newAddress(), 1n), { to: DEPOSIT_CONTRACT, value: 0n, data: '0x' }],
            node.rpcUrl,
        );
        await expect(create).rejects.toMatchObject({ code: 'EXECUTION_REVERTED', context: { failedCalls: [{ index: 1 }] } });
        await expect(create).rejects.toThrow(/call 1 fails/);
    });

    test('a batch with a call that fails does nothing, and is paid for', async () => {
        const recipient = newAddress();
        const before = await balanceOf(account.address);
        const limits = { executionGasLimit: 100000n, stateGasLimit: 200000n };
        // with the limits given, the node is not asked to simulate
        const { result, receipt } = await send(
            [transfer(recipient, 9n), { to: DEPOSIT_CONTRACT, value: 0n, data: '0x' }, transfer(recipient, 9n)],
            { callGasLimits: [limits, limits, limits] },
        );
        expect(result.success).toBe(false);
        expect(result.calls).toEqual(['success', 'failed', 'skipped']);
        expect(await balanceOf(recipient)).toBe(0n);
        expect(Number(receipt.status)).toBe(0);
        expect(await balanceOf(account.address)).toBe(
            before - BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice),
        );
    });

    test('calls that are not a batch happen each alone', async () => {
        const recipient = newAddress();
        const limits = { executionGasLimit: 100000n, stateGasLimit: 200000n };
        const { transaction, result } = await send(
            [transfer(recipient, 9n), { to: DEPOSIT_CONTRACT, value: 0n, data: '0x' }, transfer(recipient, 9n)],
            { atomic: false, callGasLimits: [limits, limits, limits] },
        );
        expect(transaction.frames.slice(2).map((frame) => frame.flags)).toEqual([0, 0, 0]);
        expect(result.success).toBe(false);
        expect(result.calls).toEqual(['success', 'failed', 'success']);
        expect(await balanceOf(recipient)).toBe(18n);
    });

    test('the node refuses a signature of another key, and one of another transaction', async () => {
        const transaction = await DefaultFrameAccount.createFrameTransaction(
            account.address,
            [transfer(newAddress(), 1n)],
            node.rpcUrl,
        );
        const other = await WasmLeanSphincsSigner.fromSeed(randomBytes(32), memorySignatureCountStore(), { startAt: 0 });
        await expect(DefaultFrameAccount.signFrameTransaction(transaction, other)).rejects.toThrow(
            /does not hold the key/,
        );
        const message = createFrameTransactionSignatureHash(transaction);
        await expect(
            DefaultFrameAccount.sendFrameTransaction(transaction, await other.signMessage(message), node.rpcUrl),
        ).rejects.toThrow();
        other.free();

        const signature = await DefaultFrameAccount.signFrameTransaction(transaction, signer);
        const changed = { ...transaction, frames: [...transaction.frames] };
        changed.frames[2] = { ...changed.frames[2], value: 2n };
        await expect(DefaultFrameAccount.sendFrameTransaction(changed, signature, node.rpcUrl)).rejects.toThrow();
        // and takes it as it was signed
        const result = await DefaultFrameAccount.sendFrameTransaction(transaction, signature, node.rpcUrl);
        expect(result.success).toBe(true);
    });

    test('an account that has not migrated has no transaction', async () => {
        await expect(
            DefaultFrameAccount.createFrameTransaction(newAddress(), [transfer(newAddress(), 1n)], node.rpcUrl),
        ).rejects.toThrow(/migrate it first/);
    });
});

// The transaction functions of DefaultFrameAccount, offline: a stand-in node
// answers the requests of createFrameTransaction. They are tested on a real
// node in test/hegota.

const { createServer } = require('node:http');
const { Wallet } = require('ethers');
const {
    createFrameTransactionSignatureHash,
    DefaultFrameAccount,
    EIP8141_KEY_SLOT,
    EIP8141_LEANSPHINCS_VERIFIER,
    EIP8141_SECP256K1_VERIFIER,
    encodeFrameTransaction,
    FRAME_FLAG_APPROVE_EXECUTION_AND_PAYMENT,
    FRAME_FLAG_ATOMIC_BATCH,
    FrameMode,
    getDefaultAccountKey,
    LeanSphincsSigner,
    memorySignatureCountStore,
    WasmLeanSphincsSigner,
} = require('../dist/index.cjs');

// A store for each key of a test: its counts are not kept.
const counted = () => [memorySignatureCountStore(), { startAt: 0 }];

const BASE_FEE = 7n;
const TIP = 10n ** 9n;
const DEFAULT_CODE = `0xef0101${'00'.repeat(18)}8141`;
const slot = (index) => `0x${(BigInt(EIP8141_KEY_SLOT) + BigInt(index)).toString(16)}`;
// verifier (20 bytes) || k (1 byte) || key (k bytes), in words
const keyWords = (verifier, key) => {
    const stored = `${verifier.slice(2)}${(key.length / 2 - 1).toString(16).padStart(2, '0')}${key.slice(2)}`;
    const padded = stored.padEnd(64 * Math.ceil(stored.length / 64), '0');
    return Object.fromEntries(
        Array.from({ length: padded.length / 64 }, (_, i) => [slot(i), `0x${padded.slice(64 * i, 64 * i + 64)}`]),
    );
};
const mode = (value) => `0x${value.toString(16)}`;
const frame = (execution, state, status = 1) => ({
    status: `0x${status.toString(16)}`,
    executionGasUsed: `0x${execution.toString(16)}`,
    stateGasUsed: `0x${state.toString(16)}`,
    returnData: '0x',
});

describe('DefaultFrameAccount transactions, offline', () => {
    const account = Wallet.createRandom().address;
    const recipient = Wallet.createRandom().address;
    const transfer = { to: recipient, value: 5n, data: '0x' };
    let signer;
    let key;

    let server;
    let rpcUrl;
    // What the stand-in node tells of the account, and of a simulation.
    let code;
    let storage;
    let simulations;
    let receipt;
    let requests = [];

    beforeAll(async () => {
        signer = await WasmLeanSphincsSigner.fromSeed(new Uint8Array(32).fill(5), ...counted());
        key = `${signer.publicKey.seed}${signer.publicKey.root.slice(2)}`;
        server = createServer((request, response) => {
            let raw = '';
            request.on('data', (chunk) => {
                raw += chunk;
            });
            request.on('end', () => {
                const { id, method, params } = JSON.parse(raw);
                requests.push({ method, params });
                const answers = {
                    eth_getCode: () => code,
                    eth_getStorageAt: () => storage[params[1]] ?? `0x${'00'.repeat(32)}`,
                    eth_chainId: () => '0x539',
                    eth_getTransactionCount: () => '0x9',
                    eth_getBlockByNumber: () => ({ baseFeePerGas: `0x${BASE_FEE.toString(16)}`, gasLimit: '0x3938700' }),
                    eth_getBalance: () => '0x64',
                    eth_simulateV1: simulations.length > 0 ? () => simulations.shift()(params) : undefined,
                    eth_sendRawTransaction: () => `0x${'ab'.repeat(32)}`,
                    eth_getTransactionReceipt: () => receipt,
                };
                let body;
                try {
                    body =
                        answers[method] === undefined
                            ? { error: { code: -32601, message: 'Method not found' } }
                            : { result: answers[method]() };
                } catch (error) {
                    body = { error: { code: -32000, message: error.message } };
                }
                response.setHeader('content-type', 'application/json');
                response.end(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
            });
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        rpcUrl = `http://127.0.0.1:${server.address().port}`;
    });

    afterAll(async () => {
        signer.free();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });

    // A simulation that uses, for each call, 3,000 of execution and 1,000 of state.
    const uses = (calls, verify = 4300) => () => [
        { calls: [{ frameResults: [frame(3100, 0), frame(verify, 0), ...Array(calls).fill(frame(3000, 1000))] }] },
    ];

    beforeEach(() => {
        code = DEFAULT_CODE;
        storage = keyWords(EIP8141_LEANSPHINCS_VERIFIER, key);
        simulations = [];
        receipt = null;
        requests = [];
    });

    const methods = () => requests.map((request) => request.method);
    const create = (calls = [transfer], overrides) =>
        DefaultFrameAccount.createFrameTransaction(account, calls, rpcUrl, overrides);
    const limits = { executionGasLimit: 50000n, stateGasLimit: 60000n };

    test('the key of an account is read from as many words as it takes', async () => {
        expect(await getDefaultAccountKey(account, rpcUrl)).toEqual({ verifier: EIP8141_LEANSPHINCS_VERIFIER, key });
        expect(methods()).toEqual(['eth_getStorageAt', 'eth_getStorageAt']);
        requests = [];
        const address = `0x${'5a'.repeat(32)}`;
        storage = keyWords(EIP8141_SECP256K1_VERIFIER, address);
        expect(await getDefaultAccountKey(account, rpcUrl)).toEqual({ verifier: EIP8141_SECP256K1_VERIFIER, key: address });
        storage = {};
        expect(await getDefaultAccountKey(account, rpcUrl)).toEqual({ verifier: `0x${'00'.repeat(20)}`, key: '0x' });
        await expect(getDefaultAccountKey('0x12', rpcUrl)).rejects.toThrow(/not an address/);
    });

    test('the transaction of calls, with the limits that are given', async () => {
        const transaction = await create([transfer, { to: recipient, value: 0n, data: '0x1234' }], {
            callGasLimits: [limits, { executionGasLimit: 1n, stateGasLimit: 0n }],
        });
        expect(transaction.chainId).toBe(1337n);
        expect(transaction.nonce).toBe(9n);
        expect(transaction.sender).toBe(account);
        expect(transaction.maxPriorityFeePerGas).toBe(TIP);

        const [proof, verify, first, second] = transaction.frames;
        expect(transaction.frames.length).toBe(4);
        expect(proof.mode).toBe(FrameMode.PROOF);
        expect(proof.target).toBe(EIP8141_LEANSPHINCS_VERIFIER);
        expect(proof.executionGasLimit).toBe(DefaultFrameAccount.LEANSPHINCS_PROOF_GAS);
        // the lengths of the key and of the message, the key, and room for the message and the signature
        expect(proof.data.toLowerCase().startsWith(`0x2828${key.slice(2)}`)).toBe(true);
        expect(proof.data.length).toBe(2 + 2 * (2 + 40 + 40 + 6772));
        expect(verify).toEqual({
            mode: FrameMode.VERIFY,
            flags: FRAME_FLAG_APPROVE_EXECUTION_AND_PAYMENT,
            target: null,
            executionGasLimit: DefaultFrameAccount.KEY_VERIFY_GAS,
            stateGasLimit: 0n,
            value: 0n,
            data: '0x',
        });
        expect(first).toEqual({ mode: FrameMode.SENDER, flags: FRAME_FLAG_ATOMIC_BATCH, target: recipient, ...limits, value: 5n, data: '0x' });
        expect(second).toEqual({
            mode: FrameMode.SENDER,
            flags: 0,
            target: recipient,
            executionGasLimit: 1n,
            stateGasLimit: 0n,
            value: 0n,
            data: '0x1234',
        });

        // a bound on the gas, at twice the base fee and the tip
        const bytes = BigInt(encodeFrameTransaction(transaction).length / 2 - 1);
        const gas = 12000n + 475n * 4n + 64n * bytes + 23600n + 5000n + 50000n + 60000n + 1n;
        expect(transaction.maxFee).toBe(gas * (2n * BASE_FEE + TIP));
        // the node was not asked to simulate
        expect(methods()).not.toContain('eth_simulateV1');
        expect(methods()).not.toContain('eth_getBalance');
    });

    test('the limits of the node: what a simulation uses, and a fifth', async () => {
        simulations = [uses(2), uses(2)];
        const transaction = await create([transfer, transfer]);
        for (const call of transaction.frames.slice(2)) {
            expect(call.executionGasLimit).toBe(3600n);
            expect(call.stateGasLimit).toBe(1200n);
        }
        // the default code used 4,300: with a fifth, more than the 5,000 that it has otherwise
        expect(transaction.frames[1].executionGasLimit).toBe(5160n);
        expect(methods().filter((method) => method === 'eth_simulateV1').length).toBe(2);

        // the simulation: another key in the storage of the account, and a proof of that key
        const [first, second] = requests.filter((request) => request.method === 'eth_simulateV1');
        const [{ blockStateCalls }, block] = first.params;
        expect(block).toBe('latest');
        const override = blockStateCalls[0].stateOverrides[account];
        expect(override.stateDiff[slot(0)].startsWith(`0x${EIP8141_SECP256K1_VERIFIER.slice(2)}20`)).toBe(true);
        expect(Object.keys(override.stateDiff)).toEqual([slot(0), slot(1)]);
        const simulated = blockStateCalls[0].calls[0];
        expect(simulated.type).toBe('0x6');
        expect(simulated.from).toBe(account);
        expect(simulated.nonce).toBe('0x9');
        // the balance of the account, and the bound on the fee of the simulation
        expect(BigInt(override.balance)).toBe(100n + BigInt(simulated.maxFee));
        expect(simulated.frames.map((f) => [f.mode, f.flags, f.target])).toEqual([
            [mode(FrameMode.PROOF), '0x0', EIP8141_SECP256K1_VERIFIER],
            [mode(FrameMode.VERIFY), '0x3', null],
            [mode(FrameMode.SENDER), '0x4', recipient],
            [mode(FrameMode.SENDER), '0x0', recipient],
        ]);
        // no signature of the leanSPHINCS key is in it: the proof is 65 bytes
        expect(simulated.frames[0].data.length).toBe(2 + 2 * (2 + 32 + 32 + 65));
        expect(JSON.stringify(first.params)).not.toContain(key.slice(2));
        // with room at first, and then with the limits of the transaction
        expect(BigInt(simulated.frames[2].executionGas)).toBe(60000000n / 4n / 2n);
        expect(second.params[0].blockStateCalls[0].calls[0].frames.slice(2).map((f) => [f.executionGas, f.stateGas])).toEqual([
            ['0xe10', '0x4b0'],
            ['0xe10', '0x4b0'],
        ]);
    });

    test('the margin can be given, and the limit of the default code follows the simulation', async () => {
        simulations = [uses(1, 9000), uses(1, 9000)];
        let transaction = await create([transfer], { gasLimitPercentageMultiplier: 0 });
        expect(transaction.frames[2].executionGasLimit).toBe(3000n);
        expect(transaction.frames[2].stateGasLimit).toBe(1000n);
        expect(transaction.frames[1].executionGasLimit).toBe(9000n);

        simulations = [uses(1), uses(1)];
        transaction = await create([transfer], { gasLimitPercentageMultiplier: 12.5, verifyGasLimit: 7777n });
        expect(transaction.frames[2].executionGasLimit).toBe(3375n);
        expect(transaction.frames[1].executionGasLimit).toBe(7777n);

        for (const gasLimitPercentageMultiplier of [-1, NaN, Infinity]) {
            await expect(create([transfer], { gasLimitPercentageMultiplier })).rejects.toThrow(/gasLimitPercentageMultiplier/);
        }
    });

    test('a call that needs more than it used gets more', async () => {
        const fails = () => [{ calls: [{ frameResults: [frame(3100, 0), frame(4300, 0), frame(3000, 1000, 0)] }] }];
        simulations = [uses(1), fails, fails, uses(1)];
        const transaction = await create();
        expect(transaction.frames[2].executionGasLimit).toBe(3600n * 4n);
        expect(transaction.frames[2].stateGasLimit).toBe(1200n);

        simulations = [uses(1), fails, fails, fails, fails, fails];
        await expect(create()).rejects.toMatchObject({ code: 'EXECUTION_REVERTED' });
    });

    test('a call that fails in the simulation makes no transaction', async () => {
        simulations = [
            () => [{ calls: [{ frameResults: [frame(3100, 0), frame(4300, 0), frame(3000, 0), frame(3046, 0, 0), frame(0, 0, 2)] }] }],
        ];
        const failing = create([transfer, transfer, transfer]);
        await expect(failing).rejects.toMatchObject({ code: 'EXECUTION_REVERTED', context: { failedCalls: [{ index: 1 }] } });
        await expect(failing).rejects.toThrow(/call 1 fails in the simulation/);
    });

    test('a node that does not simulate asks for the limits', async () => {
        // no eth_simulateV1
        await expect(create()).rejects.toMatchObject({ code: 'NODE_ERROR' });
        await expect(create()).rejects.toThrow(/callGasLimits/);
        // an answer that does not tell of the frames
        simulations = [() => [{ calls: [{ status: '0x1' }] }]];
        await expect(create()).rejects.toThrow(/does not tell of each frame/);
        simulations = [uses(3)];
        await expect(create()).rejects.toThrow(/does not tell of each frame/);
    });

    test('the nonce and the fees can be given', async () => {
        const transaction = await create([transfer], {
            nonce: 3n,
            maxFee: 123n,
            maxPriorityFeePerGas: 2n,
            callGasLimits: [limits],
        });
        expect(transaction.nonce).toBe(3n);
        expect(transaction.maxFee).toBe(123n);
        expect(transaction.maxPriorityFeePerGas).toBe(2n);
        expect(methods()).not.toContain('eth_getTransactionCount');
    });

    test('calls that are not a batch carry no flag', async () => {
        const transaction = await create([transfer, transfer, transfer], {
            atomic: false,
            callGasLimits: [limits, limits, limits],
        });
        expect(transaction.frames.slice(2).map((f) => f.flags)).toEqual([0, 0, 0]);
        const batch = await create([transfer, transfer, transfer], { callGasLimits: [limits, limits, limits] });
        expect(batch.frames.slice(2).map((f) => f.flags)).toEqual([FRAME_FLAG_ATOMIC_BATCH, FRAME_FLAG_ATOMIC_BATCH, 0]);
    });

    test('calls that the default code does not make are refused', async () => {
        await expect(create([])).rejects.toThrow(/needs a call/);
        await expect(create([{ to: '0x12', value: 0n, data: '0x' }])).rejects.toThrow(/not to an address/);
        // a frame to the account itself is an operation of the default code: it could change its key
        await expect(create([transfer, { to: account.toLowerCase(), value: 0n, data: '0x01' }])).rejects.toThrow(
            /call 1 is to the account itself/,
        );
        await expect(create([{ ...transfer, operation: 1 }])).rejects.toThrow(/delegate call/);
        await expect(create([{ ...transfer, operation: 0 }], { callGasLimits: [limits] })).resolves.toBeDefined();
        await expect(create([transfer], { callGasLimits: [limits, limits] })).rejects.toThrow(/a limit for each call/);
        // nothing was asked of the node for the ones that were refused
        expect(methods()).not.toContain('eth_simulateV1');
    });

    test('only an account on the default code with a leanSPHINCS key has a transaction', async () => {
        code = '0x';
        await expect(create()).rejects.toThrow(/migrate it first/);
        code = `0xef0100${'11'.repeat(20)}`;
        await expect(create()).rejects.toThrow(/migrate it first/);
        code = DEFAULT_CODE;
        storage = keyWords(EIP8141_SECP256K1_VERIFIER, `0x${'5a'.repeat(32)}`);
        await expect(create()).rejects.toThrow(/migrate it first/);
        expect(methods()).not.toContain('eth_simulateV1');
    });

    test('the key of the account signs the signature hash of the transaction', async () => {
        const transaction = await create([transfer], { callGasLimits: [limits] });
        const before = await signer.signatureCount();
        const signature = await DefaultFrameAccount.signFrameTransaction(transaction, signer);
        expect(signature.length).toBe(2 + 2 * 6772);
        // one signing attempt of the key
        expect(await signer.signatureCount()).toBe(before + 1);
        const message = createFrameTransactionSignatureHash(transaction);
        expect(LeanSphincsSigner.verifyMessage(signer.publicKey, message, signature)).toBe(true);
        // a signer that holds the key elsewhere
        const external = { publicKey: signer.publicKey, signMessage: async (m) => signer.signMessage(m) };
        expect(await DefaultFrameAccount.signFrameTransaction(transaction, external)).toBe(signature);
        // and it makes no request
        requests = [];
        await DefaultFrameAccount.signFrameTransaction(transaction, signer);
        expect(requests).toEqual([]);
    });

    test('nothing is signed for another key, or for another kind of transaction', async () => {
        const transaction = await create([transfer, transfer], { callGasLimits: [limits, limits] });
        const attempts = await signer.signatureCount();
        let signed = 0;
        const counting = (publicKey) => ({
            publicKey,
            signMessage: (message) => {
                signed++;
                return signer.signMessage(message);
            },
        });
        const other = await WasmLeanSphincsSigner.fromSeed(new Uint8Array(32).fill(6), ...counted());
        await expect(DefaultFrameAccount.signFrameTransaction(transaction, counting(other.publicKey))).rejects.toThrow(
            /does not hold the key of the transaction/,
        );
        other.free();

        const withFrame = (index, change) => ({
            ...transaction,
            frames: transaction.frames.map((f, at) => (at === index ? { ...f, ...change } : f)),
        });
        const altered = [
            { ...transaction, frames: transaction.frames.slice(0, 2) },
            // an operation of the default code, such as a change of the key of the account
            withFrame(2, { target: null }),
            withFrame(3, { target: account }),
            withFrame(2, { mode: FrameMode.DEFAULT }),
            // the flag of a batch on its last frame, and flags that are not of a call
            withFrame(3, { flags: FRAME_FLAG_ATOMIC_BATCH }),
            withFrame(2, { flags: FRAME_FLAG_APPROVE_EXECUTION_AND_PAYMENT }),
            withFrame(1, { flags: 0 }),
            withFrame(1, { target: recipient }),
            withFrame(0, { target: EIP8141_SECP256K1_VERIFIER }),
            withFrame(0, { data: transaction.frames[0].data.slice(0, -2) }),
        ];
        for (const transaction of altered) {
            await expect(
                DefaultFrameAccount.signFrameTransaction(transaction, counting(signer.publicKey)),
            ).rejects.toThrow(/not a transaction of calls/);
            await expect(
                DefaultFrameAccount.sendFrameTransaction(transaction, `0x${'00'.repeat(6772)}`, rpcUrl),
            ).rejects.toThrow(/not a transaction of calls/);
        }
        // no signature of the key was spent, and nothing was sent
        expect(signed).toBe(0);
        expect(await signer.signatureCount()).toBe(attempts);
        expect(methods()).not.toContain('eth_sendRawTransaction');
    });

    test('sending tells what became of each call', async () => {
        const transaction = await create([transfer, transfer, transfer], { callGasLimits: [limits, limits, limits] });
        const signature = await DefaultFrameAccount.signFrameTransaction(transaction, signer);
        const receiptOf = (...statuses) => ({ frameReceipts: [1, 1, ...statuses].map((s) => ({ status: `0x${s}` })) });
        const send = () =>
            DefaultFrameAccount.sendFrameTransaction(transaction, signature, rpcUrl, { requestIntervalInSeconds: 0.01 });

        receipt = receiptOf(1, 1, 1);
        expect(await send()).toEqual({
            transactionHash: `0x${'ab'.repeat(32)}`,
            success: true,
            calls: ['success', 'success', 'success'],
        });
        // what was sent is the transaction, with the signature in its proof
        const sent = requests.find((request) => request.method === 'eth_sendRawTransaction').params[0];
        expect(sent.startsWith('0x06')).toBe(true);
        expect(sent).toContain(signature.slice(2));

        receipt = receiptOf(1, 0, 2);
        expect(await send()).toMatchObject({ success: false, calls: ['success', 'failed', 'skipped'] });
        receipt = receiptOf(1, 1);
        await expect(send()).rejects.toThrow(/does not tell of each of its frames/);

        // a signature of the wrong length is not sent
        requests = [];
        await expect(DefaultFrameAccount.sendFrameTransaction(transaction, signature.slice(0, -2), rpcUrl)).rejects.toThrow();
        expect(methods()).toEqual([]);

        receipt = null;
        await expect(
            DefaultFrameAccount.sendFrameTransaction(transaction, signature, rpcUrl, {
                timeoutInSeconds: 0.05,
                requestIntervalInSeconds: 0.01,
            }),
        ).rejects.toMatchObject({ code: 'TIMEOUT' });
    });
});

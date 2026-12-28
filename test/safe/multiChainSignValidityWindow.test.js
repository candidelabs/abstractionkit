// The multi-operation sign methods and the Merkle hash helper must use the
// validity window set in `options`, with the same priority as
// formatSignaturesToUseroperationsSignatures. Offline, throwaway key.

const ak = require('../../dist/index.cjs');
const { Wallet } = require('ethers');

const Account = ak.SafeMultiChainSigAccountV1;
const ACCOUNT = '0x' + '43'.repeat(20);
const { privateKey } = Wallet.createRandom();
const account = new Account(ACCOUNT);

const makeOp = (nonce) => ({
    sender: ACCOUNT, nonce, callData: '0x7bb37428',
    callGasLimit: 1n, verificationGasLimit: 1n, preVerificationGas: 1n,
    maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, signature: '0x',
    factory: null, factoryData: null, paymaster: null,
    paymasterVerificationGasLimit: null, paymasterPostOpGasLimit: null,
    paymasterData: null, eip7702Auth: null,
});
const makeOps = (count, fields) =>
    [1n, 2n].slice(0, count).map((chainId) => ({ chainId, userOperation: makeOp(chainId), ...fields }));

const WINDOW = { validAfter: 1000n, validUntil: 2000000000n };
const OTHER = { validAfter: 5n, validUntil: 6n };

const METHODS = [
    ['signUserOperations', async (ops) => account.signUserOperations(ops, [privateKey])],
    ['signUserOperationsWithSigners', (ops) =>
        account.signUserOperationsWithSigners(ops, [ak.fromPrivateKey(privateKey)])],
];

describe.each(METHODS)('%s', (_name, sign) => {
    describe.each([1, 2])('with %i operation(s)', (count) => {
        test.each([
            ['is used', { options: WINDOW }, WINDOW],
            ['wins over the top-level window', { ...OTHER, options: WINDOW }, WINDOW],
            ['falls back per field to the top level',
                { ...OTHER, options: { validUntil: WINDOW.validUntil } },
                { validAfter: OTHER.validAfter, validUntil: WINDOW.validUntil }],
        ])('a window in options %s', async (_case, fields, expected) => {
            const signatures = await sign(makeOps(count, fields));
            // the whole signature matches, so the signed digest covers the window too
            expect(signatures).toEqual(await sign(makeOps(count, expected)));
            for (const signature of signatures) {
                // depth (1 byte), validAfter (6 bytes), validUntil (6 bytes)
                expect(BigInt('0x' + signature.slice(4, 16))).toBe(expected.validAfter);
                expect(BigInt('0x' + signature.slice(16, 28))).toBe(expected.validUntil);
            }
        });
    });
});

test('the Merkle hash helper uses the window in options', () => {
    const hash = (fields) =>
        Account.getMultiChainSingleSignatureUserOperationsEip712Hash(makeOps(2, fields));
    expect(hash({ options: WINDOW })).toBe(hash(WINDOW));
    expect(hash({ ...OTHER, options: WINDOW })).toBe(hash(WINDOW));
    expect(hash(WINDOW)).not.toBe(hash({}));
});

test.each([1, 2])('a window changed while a signer is pending is not used, %i operation(s)', async (count) => {
    const ops = makeOps(count, {}).map((op) => ({ ...op, options: { ...WINDOW } }));
    const base = ak.fromPrivateKey(privateKey);
    const mutatingSigner = {
        address: base.address,
        signHash: async (...args) => {
            for (const op of ops) op.options.validUntil = OTHER.validUntil;
            return base.signHash(...args);
        },
    };
    const signatures = await account.signUserOperationsWithSigners(ops, [mutatingSigner]);
    expect(ops[0].options.validUntil).toBe(OTHER.validUntil);
    expect(signatures).toEqual(account.signUserOperations(makeOps(count, WINDOW), [privateKey]));
});

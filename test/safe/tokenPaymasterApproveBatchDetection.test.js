// prependTokenPaymasterApproveToCallData adds an approve to an operation. It
// must unpack an existing MultiSend batch only when the operation really is a
// delegatecall to the MultiSend contract, and keep anything else whole. Offline.

const ak = require('../../dist/index.cjs');
const { Interface } = require('ethers');

const ACCOUNT = '0x' + '43'.repeat(20);
const TOKEN = '0x' + 'aa'.repeat(20);
const PAYMASTER = '0x' + 'bb'.repeat(20);
const TARGET = '0x' + 'e1'.repeat(20);
const OTHER = '0x' + 'cc'.repeat(20);
const CUSTOM_MULTISEND = '0x' + 'ab'.repeat(20);

const erc20 = new Interface(['function approve(address spender, uint256 amount)']);
const multiSend = new Interface(['function multiSend(bytes transactions)']);
const approveTx = (amount) => ({
    operation: 0,
    to: TOKEN,
    value: 0n,
    data: erc20.encodeFunctionData('approve', [PAYMASTER, amount]),
});

const BATCH = [
    { operation: 0, to: TARGET, value: 1n, data: '0x' },
    { operation: 1, to: OTHER, value: 0n, data: '0x1234' },
];

// Independent of the SDK's own packing
function pack(transactions) {
    return '0x' + transactions.map((tx) =>
        tx.operation.toString(16).padStart(2, '0') +
        tx.to.slice(2) +
        tx.value.toString(16).padStart(64, '0') +
        ((tx.data.length - 2) / 2).toString(16).padStart(64, '0') +
        tx.data.slice(2)).join('');
}

function unpack(multiSendData) {
    const hex = multiSend.decodeFunctionData('multiSend', multiSendData)[0].slice(2);
    const transactions = [];
    for (let i = 0; i < hex.length; ) {
        const length = parseInt(hex.slice(i + 106, i + 170), 16) * 2;
        transactions.push({
            operation: parseInt(hex.slice(i, i + 2), 16),
            to: '0x' + hex.slice(i + 2, i + 42),
            value: BigInt('0x' + hex.slice(i + 42, i + 106)),
            data: '0x' + hex.slice(i + 170, i + 170 + length),
        });
        i += 170 + length;
    }
    return transactions;
}

const MULTISEND_DATA = multiSend.encodeFunctionData('multiSend', [pack(BATCH)]);

describe.each([
    ['SafeAccountV0_2_0', ak.SafeAccountV0_2_0],
    ['SafeAccountV0_3_0', ak.SafeAccountV0_3_0],
    ['SafeMultiChainSigAccountV1', ak.SafeMultiChainSigAccountV1],
])('%s token paymaster approve', (_name, Account) => {
    const DEFAULT_MULTISEND = Account.DEFAULT_MULTISEND_CONTRACT_ADDRESS;
    const account = new Account(ACCOUNT);

    const prepend = (callData, amount = 7n, overrides) =>
        account.prependTokenPaymasterApproveToCallData(callData, TOKEN, PAYMASTER, amount, overrides);

    // Jest workers cannot report a failure that holds a bigint
    const printable = (transactions) => transactions.map((tx) => ({ ...tx, value: tx.value.toString() }));

    function expectBatch(callData, multisendAddress, transactions) {
        const [outer] = Account.decodeAccountCallData(callData);
        expect(outer.operation).toBe(1);
        expect(outer.to.toLowerCase()).toBe(multisendAddress.toLowerCase());
        expect(printable(unpack(outer.data))).toEqual(printable(transactions));
    }

    test.each([
        ['a call to another contract', TARGET, 0, 5n],
        ['a call to the MultiSend contract', DEFAULT_MULTISEND, 0, 0n],
        ['a delegatecall to another contract', TARGET, 1, 0n],
        ['a batch of a custom MultiSend contract', CUSTOM_MULTISEND, 1, 0n],
    ])('keeps %s with multiSend data whole', (_case, to, operation, value) => {
        const callData = Account.createAccountCallData(to, value, MULTISEND_DATA, operation);
        expectBatch(prepend(callData), DEFAULT_MULTISEND, [
            approveTx(7n),
            { operation, to: to.toLowerCase(), value, data: MULTISEND_DATA },
        ]);
    });

    test('adds the approve to a MultiSend batch', () => {
        const callData = Account.createAccountCallDataBatchTransactions(BATCH);
        expectBatch(prepend(callData), DEFAULT_MULTISEND, [approveTx(7n), ...BATCH]);
    });

    test('keeps one flat batch when the allowance is reset first', () => {
        const callData = Account.createAccountCallDataBatchTransactions(BATCH);
        expectBatch(prepend(prepend(callData), 0n), DEFAULT_MULTISEND, [
            approveTx(0n),
            approveTx(7n),
            ...BATCH,
        ]);
    });

    test('unpacks a custom MultiSend batch when given its address, in any case', () => {
        const callData = Account.createAccountCallDataBatchTransactions(BATCH, {
            multisendContractAddress: CUSTOM_MULTISEND,
        });
        const multisendContractAddress = '0x' + 'AB'.repeat(20);
        expectBatch(prepend(callData, 7n, { multisendContractAddress }), CUSTOM_MULTISEND, [
            approveTx(7n),
            ...BATCH,
        ]);
    });
});

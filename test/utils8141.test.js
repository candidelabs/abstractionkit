// The kinds of account of the Hegota upgrade (EIP-7702, EIP-7851, EIP-8141),
// read from the code and the storage of an account. Offline: a stand-in node
// answers with the code and storage of the cases.

const { createServer } = require('node:http');
const {
    EIP8141_DEFAULT_ACCOUNT,
    EIP8141_KEY_SLOT,
    EIP8141_LEANSPHINCS_VERIFIER,
    EIP8141_SECP256K1_VERIFIER,
    getAccountInfo,
    isEcdsaDisabled,
    parseAccountInfo,
} = require('../dist/index.cjs');

const WALLET = `0x${'11'.repeat(20)}`;
const CONTRACT_VERIFIER = `0x${'22'.repeat(20)}`;
const ON_DEFAULT_CODE = `0xef0101${EIP8141_DEFAULT_ACCOUNT.slice(2)}`;
const ZERO_WORD = `0x${'00'.repeat(32)}`;

// The value at the key slot: verifier (20 bytes), k (1 byte), then the start of the key.
const keySlotValue = (verifier, k) => `${verifier}${k.toString(16).padStart(2, '0')}${'ab'.repeat(11)}`;

// name, code, value at the key slot, what is expected
const cases = [
    ['an account without code', '0x', undefined, { kind: 'empty' }],
    [
        'an EIP-7702 delegation (0xef0100)',
        `0xef0100${WALLET.slice(2)}`,
        undefined,
        { kind: 'eip7702Delegated', delegate: WALLET },
    ],
    [
        'an EIP-7702 delegation to the default account',
        `0xef0100${EIP8141_DEFAULT_ACCOUNT.slice(2)}`,
        keySlotValue(EIP8141_LEANSPHINCS_VERIFIER, 40),
        { kind: 'eip7702Delegated', delegate: EIP8141_DEFAULT_ACCOUNT },
    ],
    [
        'a wallet delegation (0xef0101)',
        `0xef0101${WALLET.slice(2)}`,
        undefined,
        { kind: 'eip7851Delegated', delegate: WALLET },
    ],
    [
        'a wallet delegation in upper case',
        `0xEF0101${WALLET.slice(2).toUpperCase()}`,
        undefined,
        { kind: 'eip7851Delegated', delegate: WALLET },
    ],
    [
        'a wallet delegation with a secp256k1 key left in storage',
        `0xef0101${WALLET.slice(2)}`,
        keySlotValue(EIP8141_SECP256K1_VERIFIER, 32),
        { kind: 'eip7851Delegated', delegate: WALLET },
    ],
    [
        'the default code with a leanSPHINCS key',
        ON_DEFAULT_CODE,
        keySlotValue(EIP8141_LEANSPHINCS_VERIFIER, 40),
        { kind: 'eip7851Delegated', delegate: 'default', verifier: 'leanSphincs' },
    ],
    [
        'the default code with a secp256k1 key',
        ON_DEFAULT_CODE,
        keySlotValue(EIP8141_SECP256K1_VERIFIER, 32),
        { kind: 'eip7851Delegated', delegate: 'default', verifier: 'secp256k1' },
    ],
    [
        'the default code with a contract verifier',
        ON_DEFAULT_CODE,
        keySlotValue(CONTRACT_VERIFIER, 32),
        { kind: 'eip7851Delegated', delegate: 'default', verifier: CONTRACT_VERIFIER },
    ],
    ['a contract', '0x6080604052', undefined, { kind: 'contract' }],
    [
        'code that starts with 0xef0101 but is not 23 bytes',
        `0xef0101${WALLET.slice(2)}00`,
        undefined,
        { kind: 'contract' },
    ],
    ['23 bytes of other code', `0x60${'00'.repeat(22)}`, undefined, { kind: 'contract' }],
];

describe('parseAccountInfo', () => {
    test.each(cases)('%s', (_name, code, word, expected) => {
        expect(parseAccountInfo(code, word)).toEqual(expected);
    });

    test('the default code needs its storage', () => {
        expect(() => parseAccountInfo(ON_DEFAULT_CODE)).toThrow(/key slot is needed/);
    });

    test('the default code with a zero verifier is an invalid account', () => {
        expect(() => parseAccountInfo(ON_DEFAULT_CODE, ZERO_WORD)).toThrow(/invalid account/);
        expect(() => parseAccountInfo(ON_DEFAULT_CODE, '0x0')).toThrow(/invalid account/);
    });

    test('the storage of an account that is not on the default code is not read', () => {
        expect(parseAccountInfo('0x', 'not a word')).toEqual({ kind: 'empty' });
    });

    test('rejects what is not code or not a storage word', () => {
        expect(() => parseAccountInfo('ef0101')).toThrow(/not the code/);
        expect(() => parseAccountInfo('0xabc')).toThrow(/not the code/);
        expect(() => parseAccountInfo(ON_DEFAULT_CODE, '0xzz')).toThrow(/not a storage word/);
    });
});

describe('isEcdsaDisabled', () => {
    test.each([
        ['an account without code', { kind: 'empty' }, false],
        ['an EIP-7702 delegation', { kind: 'eip7702Delegated', delegate: WALLET }, false],
        ['a wallet delegation', { kind: 'eip7851Delegated', delegate: WALLET }, null],
        [
            'the default code with a leanSPHINCS key',
            { kind: 'eip7851Delegated', delegate: 'default', verifier: 'leanSphincs' },
            true,
        ],
        [
            'the default code with a secp256k1 key',
            { kind: 'eip7851Delegated', delegate: 'default', verifier: 'secp256k1' },
            false,
        ],
        [
            'the default code with a contract verifier',
            { kind: 'eip7851Delegated', delegate: 'default', verifier: CONTRACT_VERIFIER },
            null,
        ],
        ['a contract', { kind: 'contract' }, null],
    ])('%s', (_name, account, expected) => {
        expect(isEcdsaDisabled(account)).toBe(expected);
    });
});

describe('getAccountInfo', () => {
    // The address of case `i`, and of an account on the default code with no key after them.
    const addressOf = (i) => `0x${(0xa0 + i).toString(16).padStart(40, '0')}`;
    const NO_KEY = addressOf(cases.length);

    let server;
    let rpcUrl;
    // The requests the stand-in node received.
    let requests = [];

    beforeAll(async () => {
        server = createServer((request, response) => {
            let raw = '';
            request.on('data', (chunk) => {
                raw += chunk;
            });
            request.on('end', () => {
                const { id, method, params } = JSON.parse(raw);
                requests.push(method);
                const at = Number.parseInt(params[0].slice(-2), 16) - 0xa0;
                const [, code, word] = cases[at] ?? ['', ON_DEFAULT_CODE, undefined];
                let result;
                if (method === 'eth_getCode') result = code;
                if (method === 'eth_getStorageAt' && params[1] === EIP8141_KEY_SLOT) {
                    result = word ?? ZERO_WORD;
                }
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
        // fetch keeps its connections alive, and close() alone would wait for them
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });

    test.each(cases.map((c, i) => [c[0], i, c[3]]))('%s', async (_name, i, expected) => {
        requests = [];
        expect(await getAccountInfo(addressOf(i), rpcUrl)).toEqual(expected);
        // the storage is read only for an account on the default code
        const onDefaultCode = expected.kind === 'eip7851Delegated' && expected.delegate === 'default';
        expect(requests).toEqual(onDefaultCode ? ['eth_getCode', 'eth_getStorageAt'] : ['eth_getCode']);
    });

    test('the default code with a zero verifier is an invalid account', async () => {
        await expect(getAccountInfo(NO_KEY, rpcUrl)).rejects.toThrow(/invalid account/);
    });

    test('rejects what is not an address', async () => {
        await expect(getAccountInfo('0x1234', rpcUrl)).rejects.toThrow(/not an address/);
    });
});

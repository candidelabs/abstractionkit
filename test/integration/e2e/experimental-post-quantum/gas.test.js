// Gas of user operations of the post-quantum accounts, next to the accounts
// that they are alternatives to: for each kind of account, the user operation
// that creates it and one that follows, measured on the forks.
//
// The figures are printed, and written to docs/post-quantum.md with
//
//   UPDATE_PQ_GAS=1 yarn test:integration test/integration/e2e/experimental-post-quantum/gas.test.js
//
// (this file alone: the gas of a bundle is that of one user operation only
// when the bundler has no other to put with it).
const fs = require('node:fs');
const path = require('node:path');
const { Wallet } = require('ethers');
const { hexToBytes, keccak256, numberToBytes, toBytes } = require('viem');
const {
    createAndSignEip7702DelegationAuthorization,
    ExperimentalLeanSphincsSigner,
    ExperimentalSafeLeanSphincsAccount,
    ExperimentalSimpleFalconAccount,
    ExperimentalSimpleLeanSphincsAccount,
    fromSafeWebauthn,
    SafeMultiChainSigAccountV2,
    sendJsonRpcRequest,
    Simple7702AccountV09,
    webauthnSignatureFromAssertion,
} = require('../../../../dist/index.cjs');
const { runnable, unrunnable, nodeUrl, bundlerUrl } = require('../../_runnable.cjs');
const { WebAuthnCredentials, UserVerificationRequirement, extractPublicKey } = require('../passkeys/_webauthn.cjs');
const { ensurePostQuantumContracts, ensureMlDsaPublicKeyContract } = require('./_contracts.cjs');
const { falconSigner, webAuthnMlDsaSigner } = require('./_signers.cjs');

jest.setTimeout(900000);

const ONE_ETH = 10n ** 18n;
const toHex = (n) => `0x${n.toString(16)}`;
const randomSeed = () => Wallet.createRandom().privateKey;
const byteLength = (hex) => (hex.length - 2) / 2;
// UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)
const USER_OPERATION_EVENT = '0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f';
const DOCUMENT = path.join(__dirname, '../../../../docs/post-quantum.md');
const [START, END] = ['<!-- gas:start -->', '<!-- gas:end -->'];

const matrix = runnable.map((chain) => ({ ...chain, chainName: chain.name, entrypoint: 'v9' }));

// ---------------------------------------------------------------- the accounts

/**
 * Each account: what makes a new one, and what creates and signs a user operation of it, the first (which creates
 * the account) and the ones that follow.
 */
const ACCOUNTS = [
    {
        name: 'Safe, ECDSA owner',
        baseline: 'safe',
        async setUp() {
            const owner = Wallet.createRandom();
            const account = SafeMultiChainSigAccountV2.initializeNewAccount([owner.address]);
            const sign = (userOperation, chainId) => account.signUserOperation(userOperation, [owner.privateKey], chainId);
            return { account, sign };
        },
    },
    {
        name: 'Safe, passkey (P-256)',
        async setUp() {
            const navigator = { credentials: new WebAuthnCredentials() };
            const credential = navigator.credentials.create({
                publicKey: {
                    rp: { name: 'Candide', id: 'candide.dev' },
                    user: { id: hexToBytes(keccak256(toBytes(randomSeed()))), name: 'gas', displayName: 'Gas' },
                    challenge: numberToBytes(Date.now()),
                    pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
                },
            });
            const publicKey = extractPublicKey(credential.response);
            const account = SafeMultiChainSigAccountV2.initializeNewAccount([publicKey]);
            const sign = (userOperation, chainId) =>
                account.signUserOperationWithSigners(
                    userOperation,
                    [
                        fromSafeWebauthn({
                            publicKey,
                            isInit: userOperation.nonce === 0n,
                            accountClass: SafeMultiChainSigAccountV2,
                            getAssertion: async (challenge) =>
                                webauthnSignatureFromAssertion(
                                    navigator.credentials.get({
                                        publicKey: {
                                            challenge,
                                            rpId: 'candide.dev',
                                            allowCredentials: [{ type: 'public-key', id: new Uint8Array(credential.rawId) }],
                                            userVerification: UserVerificationRequirement.required,
                                        },
                                    }).response,
                                ),
                        }),
                    ],
                    chainId,
                );
            return { account, sign, overrides: { expectedSigners: [publicKey] } };
        },
    },
    ...[
        { name: 'Safe, leanSPHINCS', newSigner: () => ExperimentalLeanSphincsSigner.fromSeed(randomSeed()) },
        { name: 'Safe, Falcon', newSigner: () => falconSigner(randomSeed()) },
        { name: 'Safe, WebAuthn ML-DSA', newSigner: () => webAuthnMlDsaSigner(randomSeed()), publicKeyContract: true },
    ].map(({ name, newSigner, publicKeyContract }) => ({
        name,
        async setUp(node, measureTransaction) {
            const signer = newSigner();
            const before = [];
            if (publicKeyContract) {
                // a transaction of its own, before the first user operation
                const hash = await ensureMlDsaPublicKeyContract(node, signer.publicKey, { returnTransactionHash: true });
                before.push({ operation: 'public key contract (a transaction, once per key)', ...(await measureTransaction(hash)) });
            }
            const account = ExperimentalSafeLeanSphincsAccount.initializeNewAccount([signer.publicKey]);
            const sign = (userOperation, chainId) => account.signUserOperation(userOperation, [signer], chainId);
            // an account that is not new is told the key that signs
            return { account, sign, before, overrides: { expectedSigners: [signer.publicKey] } };
        },
    })),
    {
        name: 'Simple account (EIP-7702), ECDSA owner',
        baseline: 'simple',
        async setUp() {
            const owner = Wallet.createRandom();
            const account = new Simple7702AccountV09(owner.address);
            const sign = (userOperation, chainId) => {
                if (userOperation.eip7702Auth != null) {
                    userOperation.eip7702Auth = createAndSignEip7702DelegationAuthorization(
                        BigInt(userOperation.eip7702Auth.chainId),
                        userOperation.eip7702Auth.address,
                        BigInt(userOperation.eip7702Auth.nonce),
                        owner.privateKey,
                    );
                }
                return account.signUserOperation(userOperation, owner.privateKey, chainId);
            };
            // the first user operation carries the authorization that delegates the owner's account
            return { account, sign, firstOverrides: (chainId) => ({ eip7702Auth: { chainId } }) };
        },
    },
    {
        name: 'Simple account, leanSPHINCS',
        async setUp() {
            const signer = ExperimentalLeanSphincsSigner.fromSeed(randomSeed());
            const account = ExperimentalSimpleLeanSphincsAccount.initializeNewAccount(signer.publicKey);
            return { account, sign: (userOperation, chainId) => account.signUserOperation(userOperation, signer, chainId) };
        },
    },
    {
        name: 'Simple account, Falcon',
        async setUp() {
            const signer = falconSigner(randomSeed());
            const account = ExperimentalSimpleFalconAccount.initializeNewAccount(signer.publicKey);
            return { account, sign: (userOperation, chainId) => account.signUserOperation(userOperation, signer, chainId) };
        },
    },
];

// ---------------------------------------------------------------- the report

const number = (value) => (value == null ? 'n/a' : value.toLocaleString('en-US'));
const times = (value, base) => (value == null || base == null ? '' : `${(Number(value) / Number(base)).toFixed(1)}x`);

/** The rows as a Markdown table: each operation next to the same one of the ECDSA account of its kind. */
function table(rows) {
    const baselines = {};
    for (const row of rows) {
        if (row.baseline != null) baselines[`${row.baseline}:${row.operation}`] = row.transactionGas;
    }
    const lines = [
        '| Account | Operation | Signature (bytes) | Calldata of the bundle (bytes) | preVerificationGas | Gas of the bundle | vs ECDSA | Gas charged to the account |',
        '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ];
    let kind = null;
    for (const row of rows) {
        kind = row.baseline ?? kind;
        const base = row.signatureBytes == null ? null : baselines[`${kind}:${row.operation}`];
        lines.push(
            `| ${row.account} | ${row.operation} | ${number(row.signatureBytes)} | ${number(row.calldataBytes)} | ${number(row.preVerificationGas)} | ${number(row.transactionGas)} | ${times(row.transactionGas, base)} | ${number(row.chargedGas)} |`,
        );
    }
    return lines.join('\n');
}

function updateDocument(rows, entry) {
    const text = fs.readFileSync(DOCUMENT, 'utf8');
    const [start, end] = [text.indexOf(START), text.indexOf(END)];
    if (start < 0 || end < start) throw new Error(`${DOCUMENT} has no ${START} ... ${END}`);
    const note = `Measured on a fork of ${entry.chainName} (chain id ${entry.chainId}), with the Voltaire bundler.`;
    fs.writeFileSync(DOCUMENT, `${text.slice(0, start)}${START}\n${note}\n\n${table(rows)}\n${text.slice(end)}`);
}

// ---------------------------------------------------------------- the measurements

describe('gas of the post-quantum accounts', () => {
    test.each(matrix)('measures user operations of each account: $chainName (chainId $chainId)', async (entry) => {
        const node = nodeUrl(entry);
        const bundler = bundlerUrl(entry);
        const chainId = BigInt(entry.chainId);
        await ensurePostQuantumContracts(node);

        const measureTransaction = async (hash) => {
            const [receipt, transaction] = await Promise.all([
                sendJsonRpcRequest(node, 'eth_getTransactionReceipt', [hash]),
                sendJsonRpcRequest(node, 'eth_getTransactionByHash', [hash]),
            ]);
            return { receipt, calldataBytes: byteLength(transaction.input), transactionGas: BigInt(receipt.gasUsed) };
        };

        const recipient = Wallet.createRandom().address;
        const transfer = { to: recipient, value: 1_000_000_000_000_000n, data: '0x' };
        const rows = [];

        for (const { name, baseline, setUp } of ACCOUNTS) {
            const { account, sign, before = [], overrides = {}, firstOverrides } = await setUp(node, measureTransaction);
            for (const { operation, calldataBytes, transactionGas } of before) {
                rows.push({ account: name, operation, calldataBytes, transactionGas });
            }
            await sendJsonRpcRequest(node, 'anvil_setBalance', [account.accountAddress, toHex(ONE_ETH)]);

            for (const operation of ['creates the account, and transfers ETH', 'transfers ETH']) {
                const first = operation.startsWith('creates');
                const userOperation = await account.createUserOperation([transfer], node, bundler, {
                    ...(first ? {} : overrides),
                    ...(first && firstOverrides != null ? firstOverrides(chainId) : {}),
                });
                expect(userOperation.nonce).toBe(first ? 0n : 1n);
                userOperation.signature = await sign(userOperation, chainId);

                const included = await (await account.sendUserOperation(userOperation, bundler)).included();
                expect(included.success).toBe(true);
                const { receipt, calldataBytes, transactionGas } = await measureTransaction(included.receipt.transactionHash);
                // the gas of the bundle is that of this user operation if it is alone in it
                const alone = receipt.logs.filter((log) => log.topics[0] === USER_OPERATION_EVENT).length === 1;
                rows.push({
                    account: name,
                    baseline,
                    operation,
                    signatureBytes: byteLength(userOperation.signature),
                    calldataBytes: alone ? calldataBytes : null,
                    preVerificationGas: userOperation.preVerificationGas,
                    transactionGas: alone ? transactionGas : null,
                    chargedGas: BigInt(included.actualGasUsed),
                });
            }
        }

        console.log(`Gas of user operations on ${entry.chainName}:\n\n${table(rows)}`);
        if (process.env.UPDATE_PQ_GAS === '1' && entry.chainName === 'ethereum') {
            updateDocument(rows, entry);
        }

        // what the figures have to say, whatever they are: a post-quantum signature is larger than an ECDSA one,
        // and the schemes cost in the order of what their verifiers take
        const gasOf = (account) => rows.find((row) => row.account === account && row.operation === 'transfers ETH').chargedGas;
        expect(gasOf('Safe, leanSPHINCS')).toBeGreaterThan(gasOf('Safe, ECDSA owner'));
        expect(gasOf('Safe, Falcon')).toBeGreaterThan(gasOf('Safe, leanSPHINCS'));
        expect(gasOf('Safe, WebAuthn ML-DSA')).toBeGreaterThan(gasOf('Safe, Falcon'));
        expect(gasOf('Simple account, Falcon')).toBeGreaterThan(gasOf('Simple account, leanSPHINCS'));
        expect(gasOf('Simple account, leanSPHINCS')).toBeLessThan(gasOf('Safe, leanSPHINCS'));
    });

    if (unrunnable.length > 0) {
        test.skip.each(unrunnable)('$name (chainId $chainId) — chain unavailable at setup', () => {});
    }
});
